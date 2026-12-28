// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Poseidon2.sol";

// UNNAMED shielded transfer pool v2 (ZEC-style), separate from the
// ShieldRouter trading pool: its own Merkle tree, BNB notes only.
// v2 adds a MANDATORY 0.1% (10 bps) protocol fee on shielded
// transfers, enforced inside the transfer circuit:
//   gross = outAmount + protocolFee, protocolFee = floor(gross/1000)
// paid to the hardcoded PROTOCOL_FEE_RECIPIENT. The relayer fee is
// separate (sender-chosen, paid
// to the tx submitter). Deposits and withdrawals are free (user pays
// gas). Change is never charged.
//   deposit  - public: depositor address + amount on-chain, note
//              commitment enters the tree (like Zcash shielding)
//   transfer - private: spends one note, creates a recipient note +
//              change note; amount, sender and recipient hidden,
//              only nullifier + commitments + relayer fee +
//              protocol fee + time are public. Anyone may submit
//              (relayer fee goes to submitter), so the sender's
//              address need not appear at all. Underpaying the
//              protocol fee makes the proof invalid.
//   withdraw - public: recipient address + amount on-chain (like
//              deshielding); recipient is bound into the proof.
// Recipient note secrets (amount, blinding, fresh origin secret) are
// delivered off-chain or via the optional encrypted `memo` bytes,
// which the contract only emits, never interprets.
// Note format matches withdraw_multi, so the existing withdraw
// verifier is reused unchanged. Single-party TEST Groth16 setup for
// the transfer circuit (setup contributor could forge proofs);
// UNAUDITED. Owner can only pause deposits; transfers and withdrawals
// can never be paused and the owner cannot touch note funds.
// Invariant: address(this).balance >= bnbNoteOutstanding
//   (surplus only from unsolicited force-sends, which are stuck).

interface IVerifierTransferV2 {
    function verifyProof(uint256[4] calldata pA, uint256[8] calldata pB, uint256[4] calldata pC, uint256[6] calldata pubSignals)
        external
        view
        returns (bool);
}

interface IVerifierWithdrawMultiT {
    function verifyProof(uint256[4] calldata pA, uint256[8] calldata pB, uint256[4] calldata pC, uint256[6] calldata pubSignals)
        external
        view
        returns (bool);
}

contract ShieldTransferV2 {
    uint256 public constant DEPTH = 20;
    uint256 public constant FIELD_R =
        52435875175126190479447740508185965837690552500527637822603658699938581184513;
    uint256 public constant ROOT_HISTORY_SIZE = 64;
    // 0.1% protocol fee on shielded transfers. Enforced by the
    // transfer_v2 circuit (protocolFee == floor(gross / 1000));
    // this constant is documentation for integrators.
    uint256 public constant PROTOCOL_FEE_BPS = 10;
    // Protocol fee recipient, hardcoded (not owner-changeable).
    address public constant PROTOCOL_FEE_RECIPIENT = 0x55340a4187456BAE03Eb1BF5e851845e04BBFDa6;

    IVerifierTransferV2 public immutable verifierTransfer;
    IVerifierWithdrawMultiT public immutable verifierWithdraw;
    address public immutable owner;

    uint256 public nextIndex;
    uint256[DEPTH] public filledSubtrees;
    uint256[DEPTH + 1] public zeros;
    uint256 public currentRoot;
    uint256[ROOT_HISTORY_SIZE] public rootHistory;
    uint256 public rootHistoryIndex;
    mapping(uint256 => bool) public knownRoot;
    mapping(uint256 => bool) public nullifierUsed;

    uint256 public bnbNoteOutstanding;
    uint256 public totalTransfers;
    uint256 public totalRelayerFees;
    uint256 public totalProtocolFees;
    bool public depositsPaused;

    uint256 private _guard;

    event Deposit(uint256 indexed index, uint256 commitment, uint256 amount, address indexed depositor);
    event NoteMinted(uint256 indexed index, uint256 commitment);
    event ShieldedTransfer(uint256 outIndex, uint256 changeIndex, uint256 relayerFee, uint256 protocolFee, bytes memo);
    event Withdraw(address indexed recipient, uint256 amountW);
    event DepositsPaused(bool paused);

    error NotOwner();
    error ZeroAmount();
    error FieldOverflow();
    error UnknownRoot();
    error NullifierUsed();
    error InvalidProof();
    error AssetMismatch();
    error InsufficientOutstanding();
    error RecipientMismatch();
    error TransferFailed();
    error Reentrant();
    error TreeFull();
    error DepositsArePaused();

    constructor(address verifierTransfer_, address verifierWithdraw_, address owner_) {
        require(verifierTransfer_ != address(0) && verifierWithdraw_ != address(0) && owner_ != address(0), "addr");
        verifierTransfer = IVerifierTransferV2(verifierTransfer_);
        verifierWithdraw = IVerifierWithdrawMultiT(verifierWithdraw_);
        owner = owner_;
        // Empty-tree hashes, same tree construction as ShieldRouter.
        zeros[0] = 0;
        zeros[1] = 21790712064407260877231947764154017015079614793883121831723701239006939232505;
        zeros[2] = 13450275975260466980577158856609179272614957267698382936888521569678941782854;
        zeros[3] = 48075962198971244799597647415122443399491109348127625488064983450990357392473;
        zeros[4] = 6949225631461168833303377613450783450342654979907834055095982528264642910416;
        zeros[5] = 5539232936499215809323587947505508180500499034600052207720654466518288403007;
        zeros[6] = 29226595780636775206005716008075202821694662330744191286072396087600662833036;
        zeros[7] = 44061048636320140811256109072890866284113610783899152639504910393764828781269;
        zeros[8] = 37821198691781086442640173152067444629493488400935022296701248906152011201919;
        zeros[9] = 34415563653607182562951574289614380516393620419466192962733865231528603108232;
        zeros[10] = 12535708828846295389891929530005515332201977419519978788857769946219752127908;
        zeros[11] = 11963022222916190746921035047079047319677721324928990458712232992826726910981;
        zeros[12] = 44141694524129665553292109083467065793937674563193589644137653553216413211363;
        zeros[13] = 13035646806277284887100975555330271348864115658494831087926753458272506181274;
        zeros[14] = 44382044953437275098990686626058803499816548743772143062045017855866748503390;
        zeros[15] = 49971423934575844085493469361327175772406710471887350753443720706897858000921;
        zeros[16] = 18910980073655774435299593811582502197791725554327010108620744509519349694067;
        zeros[17] = 50349517935339004001979175411978345463568853833076494678054723355653842178982;
        zeros[18] = 40896876960795621515505302818700193046791899358713657601499701178207392487736;
        zeros[19] = 28883148946284389698400222678041190876794928672872725571484071768500107177801;
        zeros[20] = 4988953460311486804362982269428183585025395289454504412677688698005141537292;
        for (uint256 i = 0; i < DEPTH; i++) filledSubtrees[i] = zeros[i];
        currentRoot = zeros[DEPTH];
        _pushRoot(currentRoot);
    }

    modifier nonReentrant() {
        if (_guard != 0) revert Reentrant();
        _guard = 1;
        _;
        _guard = 0;
    }

    function isKnownRoot(uint256 root) external view returns (bool) {
        return knownRoot[root];
    }

    function setDepositsPaused(bool paused) external {
        if (msg.sender != owner) revert NotOwner();
        depositsPaused = paused;
        emit DepositsPaused(paused);
    }

    // ------------------------------------------------------------------
    // Deposit (public amount + depositor)
    // ------------------------------------------------------------------

    function deposit(uint256 ownerId, uint256 blinding)
        external
        payable
        nonReentrant
        returns (uint256 commitment)
    {
        if (depositsPaused) revert DepositsArePaused();
        if (msg.value == 0) revert ZeroAmount();
        if (ownerId >= FIELD_R || blinding >= FIELD_R) revert FieldOverflow();
        bnbNoteOutstanding += msg.value;
        commitment = Poseidon2.noteCommitment(0, msg.value, ownerId, blinding, Poseidon2.originTag(msg.sender));
        uint256 idx = _insert(commitment);
        emit Deposit(idx, commitment, msg.value, msg.sender);
    }

    // ------------------------------------------------------------------
    // Shielded transfer (amount / sender / recipient hidden)
    // publicSignals: [root, nullifierHash, outCommitment,
    //                 changeCommitment, relayerFee, protocolFee]
    // changeCommitment == 0 means no change note. relayerFee is paid
    // to the submitter; protocolFee (0.1% of gross, circuit-enforced)
    // is paid to PROTOCOL_FEE_RECIPIENT (hardcoded). Both come out
    // of the spent note.
    // ------------------------------------------------------------------

    function transfer(uint256[16] calldata proof, uint256[6] calldata publicSignals, bytes calldata memo)
        external
        nonReentrant
    {
        if (!knownRoot[publicSignals[0]]) revert UnknownRoot();
        if (nullifierUsed[publicSignals[1]]) revert NullifierUsed();
        if (publicSignals[2] == 0 || publicSignals[2] >= FIELD_R) revert FieldOverflow();
        if (publicSignals[3] >= FIELD_R) revert FieldOverflow();
        uint256 relayerFee = publicSignals[4];
        uint256 protocolFee = publicSignals[5];
        if (relayerFee + protocolFee > bnbNoteOutstanding) revert InsufficientOutstanding();
        if (!_verifyTransfer(proof, publicSignals)) revert InvalidProof();

        nullifierUsed[publicSignals[1]] = true;
        uint256 outIdx = _insert(publicSignals[2]);
        emit NoteMinted(outIdx, publicSignals[2]);
        uint256 changeIdx = type(uint256).max;
        if (publicSignals[3] != 0) {
            changeIdx = _insert(publicSignals[3]);
            emit NoteMinted(changeIdx, publicSignals[3]);
        }
        totalTransfers += 1;
        bnbNoteOutstanding -= relayerFee + protocolFee;
        totalRelayerFees += relayerFee;
        totalProtocolFees += protocolFee;
        if (protocolFee != 0) {
            (bool okP,) = PROTOCOL_FEE_RECIPIENT.call{value: protocolFee}("");
            if (!okP) revert TransferFailed();
        }
        if (relayerFee != 0) {
            (bool okR,) = msg.sender.call{value: relayerFee}("");
            if (!okR) revert TransferFailed();
        }
        emit ShieldedTransfer(outIdx, changeIdx, relayerFee, protocolFee, memo);
    }

    // ------------------------------------------------------------------
    // Withdraw (public recipient + amount; recipient bound in proof)
    // publicSignals: [root, nullifierHash, recipient, amountW,
    //                 changeCommitment, assetId] with assetId == 0
    // ------------------------------------------------------------------

    function withdraw(
        uint256[16] calldata proof,
        uint256[6] calldata publicSignals,
        address recipient,
        uint256 amountW
    ) external nonReentrant {
        if (publicSignals[2] != uint256(uint160(recipient)) || publicSignals[3] != amountW) {
            revert RecipientMismatch();
        }
        if (amountW == 0) revert ZeroAmount();
        if (publicSignals[5] != 0) revert AssetMismatch();
        if (!knownRoot[publicSignals[0]]) revert UnknownRoot();
        if (nullifierUsed[publicSignals[1]]) revert NullifierUsed();
        if (publicSignals[4] >= FIELD_R) revert FieldOverflow();
        if (!_verifyWithdraw(proof, publicSignals)) revert InvalidProof();

        nullifierUsed[publicSignals[1]] = true;
        if (publicSignals[4] != 0) {
            uint256 idx = _insert(publicSignals[4]);
            emit NoteMinted(idx, publicSignals[4]);
        }
        if (bnbNoteOutstanding < amountW) revert InsufficientOutstanding();
        bnbNoteOutstanding -= amountW;
        emit Withdraw(recipient, amountW);
        (bool ok,) = recipient.call{value: amountW}("");
        if (!ok) revert TransferFailed();
    }

    // ------------------------------------------------------------------
    // Merkle tree + proof verification (same construction as ShieldRouter)
    // ------------------------------------------------------------------

    function _pushRoot(uint256 root) internal {
        uint256 old = rootHistory[rootHistoryIndex];
        if (old != 0 && old != root) knownRoot[old] = false;
        rootHistory[rootHistoryIndex] = root;
        rootHistoryIndex = (rootHistoryIndex + 1) % ROOT_HISTORY_SIZE;
        knownRoot[root] = true;
        currentRoot = root;
    }

    function _insert(uint256 leaf) internal returns (uint256 index) {
        index = nextIndex;
        if (index >= (1 << DEPTH)) revert TreeFull();
        uint256 cur = leaf;
        uint256 idx = index;
        for (uint256 i = 0; i < DEPTH; i++) {
            if (idx % 2 == 0) {
                filledSubtrees[i] = cur;
                cur = Poseidon2.merkleHash(cur, zeros[i]);
            } else {
                cur = Poseidon2.merkleHash(filledSubtrees[i], cur);
            }
            idx /= 2;
        }
        nextIndex = index + 1;
        _pushRoot(cur);
    }

    /// @dev Proof + public signals must be the first arguments of the
    /// calling function so they sit contiguously in calldata.
    function _verifyCalldata(address verifier, bytes4 selector, uint256 wordCount) internal view returns (bool ok) {
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            calldatacopy(add(ptr, 4), 4, mul(wordCount, 32))
            let success := staticcall(gas(), verifier, ptr, add(4, mul(wordCount, 32)), ptr, 32)
            ok := and(success, eq(mload(ptr), 1))
            mstore(0x40, add(ptr, add(64, mul(wordCount, 32))))
        }
    }

    function _verifyTransfer(uint256[16] calldata, uint256[6] calldata) internal view returns (bool) {
        return _verifyCalldata(address(verifierTransfer), IVerifierTransferV2.verifyProof.selector, 22);
    }

    function _verifyWithdraw(uint256[16] calldata, uint256[6] calldata) internal view returns (bool) {
        return _verifyCalldata(address(verifierWithdraw), IVerifierWithdrawMultiT.verifyProof.selector, 22);
    }
}
