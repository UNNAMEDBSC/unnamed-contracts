// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title BEP736 — BNB Chain Hooke (BEP-736) post-quantum precompiles
/// @notice Thin wrapper over the two Hooke verification precompiles:
///
///           ML-DSA-65           at 0x71
///             input  = publicKey (1952) || message (32) || signature (3309)
///                      = 5293 bytes
///           SLH-DSA-SHA2-128s   at 0x72
///             input  = publicKey (32)   || message (32) || signature (7856)
///                      = 7920 bytes
///
///         The input has NO function selector and NO padding: the fields are
///         concatenated verbatim. The 32-byte message is passed through
///         exactly as given — this library does no extra hashing and adds no
///         prefix, so callers decide what the digest is (e.g. keccak256 of a
///         payload, or an ERC-4337 userOpHash) and signers must sign those
///         exact 32 bytes as the message.
///         The precompile returns a 32-byte integer: 1 = signature valid,
///         0 = signature invalid. Verification failure does NOT revert.
///
/// @dev Availability semantics (the reason for the three-valued `Outcome`):
///      on a chain where Hooke is not (yet) activated, 0x71 / 0x72 are empty
///      accounts — a staticcall to them SUCCEEDS with empty returndata. That
///      must never be read as "valid" (it is not) nor conflated with an
///      authoritative "invalid", because callers may have a Solidity
///      fallback (ML-DSA-65 does; SLH-DSA does not). Hence:
///
///        Valid       — returndata is exactly the 32-byte integer 1.
///        Invalid     — returndata is exactly the 32-byte integer 0, OR the
///                      public key / signature lengths are wrong for the
///                      parameter set. This is an authoritative "no":
///                      callers must NOT fall back on it (a fallback would
///                      only re-derive the same "no" at great gas cost, and
///                      treating a precompile "no" as "maybe" would weaken
///                      the check if the two implementations ever diverged).
///        Unavailable — the staticcall failed, or returndata was empty or
///                      malformed (not exactly 32 bytes, or a value other
///                      than 0/1). The precompile gave no verdict; callers
///                      MAY fall back to another verifier of the same
///                      scheme over the same 32-byte message, or fail closed.
///
///      QFortress parameter-set ids used across the project:
///        0 = ML-DSA-44 (legacy, no Hooke precompile — not handled here)
///        1 = ML-DSA-65 (0x71)
///        2 = reserved by the vendored ML-DSA library for ML-DSA-87;
///            deliberately unused by QFortress, never valid here
///        3 = SLH-DSA-SHA2-128s (0x72)
///
///      UNAUDITED, testnet only. Using these precompiles does NOT make the
///      underlying chain quantum-resistant; it only verifies signatures.
library BEP736 {
    /// @notice Three-valued verification outcome; see the library doc above.
    /// @dev `Unavailable` is deliberately the zero value so a default /
    ///      uninitialised outcome can never read as a verdict.
    enum Outcome {
        Unavailable,
        Invalid,
        Valid
    }

    // ── QFortress parameter-set ids handled by this library ─────────────
    uint8 internal constant PARAM_SET_ML_DSA_65 = 1;
    uint8 internal constant PARAM_SET_SLH_DSA_SHA2_128S = 3;
    // 0 = ML-DSA-44 (legacy Solidity path, elsewhere); 2 = vendored
    // ML-DSA-87, unused by QFortress. Neither is accepted here.

    // ── Hooke precompile addresses ──────────────────────────────────────
    address internal constant ML_DSA_65_PRECOMPILE = address(0x71);
    address internal constant SLH_DSA_SHA2_128S_PRECOMPILE = address(0x72);

    // ── Field lengths (bytes) ───────────────────────────────────────────
    uint256 internal constant DIGEST_BYTES = 32; // the signed message

    uint256 internal constant ML_DSA_65_PK_BYTES = 1952;
    uint256 internal constant ML_DSA_65_SIG_BYTES = 3309;
    uint256 internal constant ML_DSA_65_INPUT_BYTES = 5293; // 1952+32+3309

    uint256 internal constant SLH_DSA_PK_BYTES = 32;
    uint256 internal constant SLH_DSA_SIG_BYTES = 7856;
    uint256 internal constant SLH_DSA_INPUT_BYTES = 7920; // 32+32+7856

    /// @notice Public-key length for a Hooke parameter set; 0 if the set has
    ///         no Hooke precompile (0, 2, or anything else).
    function publicKeyBytes(uint8 paramSet) internal pure returns (uint256) {
        if (paramSet == PARAM_SET_ML_DSA_65) return ML_DSA_65_PK_BYTES;
        if (paramSet == PARAM_SET_SLH_DSA_SHA2_128S) return SLH_DSA_PK_BYTES;
        return 0;
    }

    /// @notice Signature length for a Hooke parameter set; 0 if unsupported.
    function signatureBytes(uint8 paramSet) internal pure returns (uint256) {
        if (paramSet == PARAM_SET_ML_DSA_65) return ML_DSA_65_SIG_BYTES;
        if (paramSet == PARAM_SET_SLH_DSA_SHA2_128S) return SLH_DSA_SIG_BYTES;
        return 0;
    }

    /// @notice Verify an ML-DSA-65 signature over a 32-byte digest via 0x71.
    /// @dev Strict length checks first: wrong lengths are `Invalid` without
    ///      calling the precompile. On `Unavailable` the caller may fall
    ///      back to the vendored Solidity ML-DSA verifier over the same
    ///      32 digest bytes.
    function verifyMlDsa65(bytes memory publicKey, bytes32 digest, bytes memory signature)
        internal
        view
        returns (Outcome)
    {
        if (publicKey.length != ML_DSA_65_PK_BYTES || signature.length != ML_DSA_65_SIG_BYTES) {
            return Outcome.Invalid;
        }
        bytes memory input = abi.encodePacked(publicKey, digest, signature);
        return _callPrecompile(ML_DSA_65_PRECOMPILE, input);
    }

    /// @notice Verify an SLH-DSA-SHA2-128s signature over a 32-byte digest
    ///         via 0x72.
    /// @dev Strict length checks first: wrong lengths are `Invalid` without
    ///      calling the precompile. There is NO Solidity fallback for
    ///      SLH-DSA in QFortress: on `Unavailable` callers must fail closed.
    function verifySlhDsa(bytes memory publicKey, bytes32 digest, bytes memory signature)
        internal
        view
        returns (Outcome)
    {
        if (publicKey.length != SLH_DSA_PK_BYTES || signature.length != SLH_DSA_SIG_BYTES) {
            return Outcome.Invalid;
        }
        bytes memory input = abi.encodePacked(publicKey, digest, signature);
        return _callPrecompile(SLH_DSA_SHA2_128S_PRECOMPILE, input);
    }

    /// @notice Dispatch to the Hooke precompile for `paramSet` (1 or 3).
    /// @dev Any other parameter set (including 0 = ML-DSA-44 and the
    ///      reserved 2) returns `Invalid` — never `Unavailable` — so a
    ///      caller that falls back on `Unavailable` cannot be tricked into
    ///      a fallback path by an unsupported set id.
    function verifyDigest(uint8 paramSet, bytes memory publicKey, bytes32 digest, bytes memory signature)
        internal
        view
        returns (Outcome)
    {
        if (paramSet == PARAM_SET_ML_DSA_65) return verifyMlDsa65(publicKey, digest, signature);
        if (paramSet == PARAM_SET_SLH_DSA_SHA2_128S) return verifySlhDsa(publicKey, digest, signature);
        return Outcome.Invalid;
    }

    /// @dev staticcall the precompile with the raw concatenated input and
    ///      classify the result. Only an exact 32-byte returndata holding
    ///      the integer 1 is `Valid`; exactly 0 is `Invalid`; a failed call
    ///      or any other returndata shape (empty — e.g. Hooke not activated
    ///      and the address is an empty account — truncated, over-long, or
    ///      a value other than 0/1) is `Unavailable`.
    function _callPrecompile(address precompile, bytes memory input) private view returns (Outcome) {
        bool success;
        uint256 returnSize;
        uint256 result;
        assembly ("memory-safe") {
            // Output area is the 32-byte scratch word at 0x00.
            success := staticcall(gas(), precompile, add(input, 0x20), mload(input), 0x00, 0x20)
            returnSize := returndatasize()
            result := mload(0x00)
        }
        if (!success || returnSize != 32) return Outcome.Unavailable;
        if (result == 1) return Outcome.Valid;
        if (result == 0) return Outcome.Invalid;
        return Outcome.Unavailable;
    }
}
