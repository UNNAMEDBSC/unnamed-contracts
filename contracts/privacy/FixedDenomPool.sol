// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./Poseidon2.sol";

// UNNAMED fixed-denomination privacy pool (Tornado-style), a NEW
// standalone contract: its own Merkle tree, separate from the
// ShieldRouter trading pool and from the ShieldTransferV2 shielded
// transfer pool. Neither of those is touched by this contract.
//
//   deposit  - public: depositor address + denomination on-chain.
//              Only exactly 0.01 / 0.05 / 0.1 / 0.5 / 1 BNB is
//              accepted; a note
//              commitment for that denomination enters the tree.
//   withdraw - spends one whole note (one-time nullifier, spent
//              notes are void, no change note) to ANY recipient
//              address chosen by the note owner. Recipient,
//              denomination and both fees are public signals bound
//              into the proof, so the submitter (relayer) cannot
//              redirect the payout or raise its fee. Anyone may
//              submit and pays the gas; the relayer fee goes to the
//              submitter.
//   fees     - protocol fee is a mandatory 0.1% of the denomination
//              (floor(denomination / 1000)), enforced both in the
//              fixed_withdraw circuit and here, paid to the
//              hardcoded PROTOCOL_FEE_RECIPIENT. The relayer fee is
//              separate, chosen by the withdrawer. Recipient
//              receives denomination - protocolFee - relayerFee.
// The link between a deposit and a withdrawal is hidden inside the
// anonymity set of same-denomination deposits; deposit/withdrawal
// addresses, denominations, fees and times are public. A small
// anonymity set means weak privacy - no amount or timing hiding is
// promised beyond the fixed denominations themselves.
//
// Note format matches withdraw_multi / ShieldTransferV2 deposits
// (assetId 0 = BNB, origin = originTag(depositor)).
// Single-party TEST Groth16 setup for the fixed_withdraw circuit
// (the setup contributor knows the toxic waste and could forge
// proofs); UNAUDITED.
// Owner can ONLY pause deposits. Withdrawals can never be paused
// and the owner cannot touch pool funds.
// Invariant: address(this).balance >= outstandingTotal
//   (surplus only from unsolicited force-sends, which are stuck).

interface IVerifierFixedWithdraw {
    function verifyProof(uint256[4] calldata pA, uint256[8] calldata pB, uint256[4] calldata pC, uint256[6] calldata pubSignals)
        external
        view
        returns (bool);
}

contract FixedDenomPool {
    uint256 public constant DEPTH = 20;
    uint256 public constant FIELD_R =
        52435875175126190479447740508185965837690552500527637822603658699938581184513;
    uint256 public constant ROOT_HISTORY_SIZE = 64;

    uint256 public constant DENOM_0_01 = 0.01 ether;
    uint256 public constant DENOM_0_05 = 0.05 ether;
    uint256 public constant DENOM_0_1 = 0.1 ether;
    uint256 public constant DENOM_0_5 = 0.5 ether;
    uint256 public constant DENOM_1 = 1 ether;
    // 0.1% protocol fee on withdrawal. Enforced by the fixed_withdraw
    // circuit (protocolFee == floor(denomination / 1000)) and
    // re-checked here.
    uint256 public constant PROTOCOL_FEE_BPS = 10;
    // Protocol fee recipient, hardcoded (not owner-changeable).
    address public constant PROTOCOL_FEE_RECIPIENT = 0x55340a4187456BAE03Eb1BF5e851845e04BBFDa6;

    IVerifierFixedWithdraw public immutable verifier;
    address public immutable owner;

    uint256 public nextIndex;
    uint256[DEPTH] public filledSubtrees;
    uint256[DEPTH + 1] public zeros;
    uint256 public currentRoot;
    uint256[ROOT_HISTORY_SIZE] public rootHistory;
    uint256 public rootHistoryIndex;
    mapping(uint256 => bool) public knownRoot;
    mapping(uint256 => bool) public nullifierUsed;

    uint256 public outstandingTotal;
    mapping(uint256 => uint256) public outstandingByDenomination;
    mapping(uint256 => uint256) public depositsByDenomination;
    mapping(uint256 => uint256) public withdrawalsByDenomination;
    uint256 public totalDeposits;
    uint256 public totalWithdrawals;
    uint256 public totalProtocolFees;
    uint256 public totalRelayerFees;
    bool public depositsPaused;

    uint256 private _guard;

    event Deposit(uint256 indexed index, uint256 commitment, uint256 denomination, address indexed depositor);
    event Withdraw(address indexed recipient, uint256 denomination, uint256 relayerFee, uint256 protocolFee);
    event DepositsPaused(bool paused);

    error NotOwner();
    error InvalidDenomination();
    error FieldOverflow();
    error UnknownRoot();
    error NullifierUsed();
    error InvalidProof();
    error InvalidProtocolFee();
    error RelayerFeeTooHigh();
    error RecipientMismatch();
    error ZeroRecipient();
    error InsufficientOutstanding();
    error TransferFailed();
    error Reentrant();
    error TreeFull();
    error DepositsArePaused();

    constructor(address verifier_, address owner_) {
        require(verifier_ != address(0) && owner_ != address(0), "addr");
        verifier = IVerifierFixedWithdraw(verifier_);
        owner = owner_;
        // Empty-tree hashes, same tree construction as ShieldRouter /
        // ShieldTransferV2.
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

    function isDenomination(uint256 amount) public pure returns (bool) {
        return amount == DENOM_0_01 || amount == DENOM_0_05 || amount == DENOM_0_1
            || amount == DENOM_0_5 || amount == DENOM_1;
    }

    function protocolFeeOf(uint256 denomination) public pure returns (uint256) {
        return denomination / 1000;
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
    // Deposit (public depositor + denomination; fixed amounts only)
    // ------------------------------------------------------------------

    function deposit(uint256 ownerId, uint256 blinding)
        external
        payable
        nonReentrant
        returns (uint256 commitment)
    {
        if (depositsPaused) revert DepositsArePaused();
        if (!isDenomination(msg.value)) revert InvalidDenomination();
        if (ownerId >= FIELD_R || blinding >= FIELD_R) revert FieldOverflow();
        outstandingTotal += msg.value;
        outstandingByDenomination[msg.value] += msg.value;
        depositsByDenomination[msg.value] += 1;
        totalDeposits += 1;
        commitment = Poseidon2.noteCommitment(0, msg.value, ownerId, blinding, Poseidon2.originTag(msg.sender));
        uint256 idx = _insert(commitment);
        emit Deposit(idx, commitment, msg.value, msg.sender);
    }

    // ------------------------------------------------------------------
    // Withdraw (public recipient + denomination + fees; all bound in
    // the proof). publicSignals: [root, nullifierHash, recipient,
    // denomination, relayerFee, protocolFee]. Pays:
    //   recipient               denomination - protocolFee - relayerFee
    //   PROTOCOL_FEE_RECIPIENT  protocolFee (hardcoded address)
    //   msg.sender (relayer)    relayerFee
    // Withdrawals are never paused.
    // ------------------------------------------------------------------

    function withdraw(uint256[16] calldata proof, uint256[6] calldata publicSignals, address recipient)
        external
        nonReentrant
    {
        if (recipient == address(0)) revert ZeroRecipient();
        if (publicSignals[2] != uint256(uint160(recipient))) revert RecipientMismatch();
        uint256 denomination = publicSignals[3];
        if (!isDenomination(denomination)) revert InvalidDenomination();
        uint256 relayerFee = publicSignals[4];
        uint256 protocolFee = publicSignals[5];
        if (protocolFee != denomination / 1000) revert InvalidProtocolFee();
        if (relayerFee + protocolFee >= denomination) revert RelayerFeeTooHigh();
        if (!knownRoot[publicSignals[0]]) revert UnknownRoot();
        if (nullifierUsed[publicSignals[1]]) revert NullifierUsed();
        if (outstandingByDenomination[denomination] < denomination) revert InsufficientOutstanding();
        if (!_verify(proof, publicSignals)) revert InvalidProof();

        nullifierUsed[publicSignals[1]] = true;
        outstandingTotal -= denomination;
        outstandingByDenomination[denomination] -= denomination;
        withdrawalsByDenomination[denomination] += 1;
        totalWithdrawals += 1;
        totalProtocolFees += protocolFee;
        totalRelayerFees += relayerFee;
        emit Withdraw(recipient, denomination, relayerFee, protocolFee);

        (bool okR,) = recipient.call{value: denomination - protocolFee - relayerFee}("");
        if (!okR) revert TransferFailed();
        (bool okP,) = PROTOCOL_FEE_RECIPIENT.call{value: protocolFee}("");
        if (!okP) revert TransferFailed();
        if (relayerFee != 0) {
            (bool okRel,) = msg.sender.call{value: relayerFee}("");
            if (!okRel) revert TransferFailed();
        }
    }

    // ------------------------------------------------------------------
    // Merkle tree + proof verification (same construction as
    // ShieldTransferV2)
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
    function _verify(uint256[16] calldata, uint256[6] calldata) internal view returns (bool ok) {
        bytes4 selector = IVerifierFixedWithdraw.verifyProof.selector;
        address verifierAddr = address(verifier);
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            calldatacopy(add(ptr, 4), 4, mul(22, 32))
            let success := staticcall(gas(), verifierAddr, ptr, add(4, mul(22, 32)), ptr, 32)
            ok := and(success, eq(mload(ptr), 1))
            mstore(0x40, add(ptr, add(64, mul(22, 32))))
        }
    }
}
