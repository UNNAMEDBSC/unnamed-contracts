// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BEP736} from "./BEP736.sol";

interface ILaunchpadCurvePQ {
    function createToken(bytes calldata extraData) external returns (address token);
}

/// @title PQLaunchAuthorizer — ML-DSA-65 launch authorization for the
///        UNNAMED privacy launchpad (own curve route).
/// @notice The creator signs the exact launch parameters with an
///         ML-DSA-65 (FIPS 204) key. This contract verifies the
///         signature through the Hooke precompile at 0x71 (BEP-736),
///         then forwards the untouched extraData to LaunchpadCurve.
///         The launch is recorded as provenance: token -> PQ key hash
///         + signed digest, so anyone can verify "this CA was launched
///         under these exact parameters by the holder of this PQ key"
///         without trusting the website.
///
///         Scope, stated plainly: the PQ signature authorizes the
///         launch only. It does not make the token, holders' wallets,
///         LP, or the Groth16 privacy pool quantum-resistant. Privacy
///         still hides positions; amounts/times stay public.
///
///         Fail-closed: where Hooke is not activated (BSC mainnet
///         before the upgrade), 0x71 is an empty account and BEP736
///         returns Unavailable — createTokenPQ reverts. The same
///         bytecode starts working the block Hooke activates, with
///         no redeploy. The plain createToken path on the curve is
///         untouched; PQ launch is an opt-in badge route, not a gate
///         on launching.
///
///         Replay: digest binds chainId, this contract, the curve,
///         keccak256(extraData) (every launch parameter: name, symbol,
///         salt, creator, tax, allocations, dividend asset, avatar/
///         metadata URIs, graduation tier), a per-key sequential
///         nonce, and an expiry. Changing one byte of any parameter
///         invalidates the signature. Anyone may submit a signed
///         permit (relayer-friendly); funds/creator binding come from
///         inside extraData, not msg.sender.
///
///         UNAUDITED. Testnet first.
contract PQLaunchAuthorizer {
    ILaunchpadCurvePQ public immutable curve;
    address public owner;
    bool public paused;

    struct Provenance {
        bytes32 keyHash; // keccak256(ML-DSA-65 public key)
        bytes32 digest; // exact 32 bytes that were signed
        address creator; // creator bound inside extraData
        uint64 launchedAt;
    }

    mapping(address => Provenance) public provenanceOf;
    mapping(bytes32 => uint256) public nextNonce; // per keyHash
    /// Owner-registered official PQ keys (e.g. UNNAMED's own launches).
    /// Badge only; registration never gates other creators.
    mapping(bytes32 => bool) public officialKey;

    uint256 private _lock = 1;

    event PQLaunched(
        address indexed token,
        bytes32 indexed keyHash,
        address indexed creator,
        bytes32 digest,
        uint256 nonce
    );
    event OfficialKeySet(bytes32 indexed keyHash, bool official);
    event PausedSet(bool paused);
    event OwnerTransferred(address indexed newOwner);

    error Paused();
    error Expired();
    error ExpiryTooFar();
    error BadNonce(uint256 expected);
    error PQUnavailable();
    error PQInvalidSignature();
    error AlreadyRecorded();
    error NotOwner();
    error Reentrant();

    bytes32 internal constant DOMAIN = keccak256("UNNAMED.PQLaunch.v1");
    uint256 internal constant MAX_EXPIRY_WINDOW = 7 days;

    constructor(address curve_, address owner_) {
        require(curve_ != address(0) && owner_ != address(0), "zero");
        curve = ILaunchpadCurvePQ(curve_);
        owner = owner_;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @notice Digest a creator signs (raw 32 bytes, no prefix).
    function launchDigest(
        bytes calldata extraData,
        bytes32 keyHash,
        uint256 nonce,
        uint256 expiry
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                DOMAIN,
                block.chainid,
                address(this),
                address(curve),
                keccak256(extraData),
                keyHash,
                nonce,
                expiry
            )
        );
    }

    /// @notice Verify ML-DSA-65 authorization, then launch on the curve.
    /// @param extraData LaunchpadCurve launch params, byte-for-byte as signed.
    /// @param publicKey ML-DSA-65 public key (1952 bytes).
    /// @param signature ML-DSA-65 signature over launchDigest (3309 bytes).
    function createTokenPQ(
        bytes calldata extraData,
        bytes calldata publicKey,
        bytes calldata signature,
        uint256 nonce,
        uint256 expiry
    ) external returns (address token) {
        if (paused) revert Paused();
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        if (expiry < block.timestamp) revert Expired();
        if (expiry > block.timestamp + MAX_EXPIRY_WINDOW) revert ExpiryTooFar();

        bytes32 keyHash = keccak256(publicKey);
        uint256 expected = nextNonce[keyHash];
        if (nonce != expected) revert BadNonce(expected);

        bytes32 digest = launchDigest(extraData, keyHash, nonce, expiry);
        BEP736.Outcome outcome = BEP736.verifyMlDsa65(publicKey, digest, signature);
        if (outcome == BEP736.Outcome.Unavailable) revert PQUnavailable();
        if (outcome != BEP736.Outcome.Valid) revert PQInvalidSignature();

        // Effects before interaction: nonce consumed even if the curve
        // launch reverts? No — a revert rolls this back too, so a
        // failed launch keeps the permit usable. That is intended.
        nextNonce[keyHash] = expected + 1;

        token = curve.createToken(extraData);
        if (provenanceOf[token].keyHash != bytes32(0)) revert AlreadyRecorded();
        provenanceOf[token] = Provenance({
            keyHash: keyHash,
            digest: digest,
            creator: _creatorOf(extraData),
            launchedAt: uint64(block.timestamp)
        });
        emit PQLaunched(token, keyHash, provenanceOf[token].creator, digest, nonce);
        _lock = 1;
    }

    /// @notice Verify-page read: was this token PQ-launched, by which
    ///         key, and is that key owner-registered official?
    function verifyToken(address token)
        external
        view
        returns (bool pqLaunched, bytes32 keyHash, address creator, bool official, uint64 launchedAt)
    {
        Provenance memory p = provenanceOf[token];
        pqLaunched = p.keyHash != bytes32(0);
        return (pqLaunched, p.keyHash, p.creator, pqLaunched && officialKey[p.keyHash], p.launchedAt);
    }

    /// @dev extraData is LaunchpadCurve's plain tuple; creator is last.
    function _creatorOf(bytes calldata extraData) internal pure returns (address creator) {
        (,,,,,,,,,,,,,,,,,, creator) = abi.decode(
            extraData,
            (string, string, bytes32, uint256, uint256, address, uint256, string, string,
                uint16, uint16, uint16, uint16, uint16, uint16, address, uint256, address, address)
        );
    }

    function setOfficialKey(bytes32 keyHash, bool official) external onlyOwner {
        officialKey[keyHash] = official;
        emit OfficialKeySet(keyHash, official);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function transferOwner(address newOwner) external onlyOwner {
        require(newOwner != address(0), "zero");
        owner = newOwner;
        emit OwnerTransferred(newOwner);
    }
}
