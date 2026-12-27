#!/usr/bin/env bash
# Multi-asset circuit setup: compile spend_split_multi (10 public signals)
# + withdraw_multi (6) and run a SINGLE-PARTY TEST Groth16 setup reusing
# the phase0 pot15 ptau. UNSAFE for real funds; testnet only. The setup
# contributor knows the toxic waste and could forge proofs.
set -euo pipefail
cd "$(dirname "$0")/.."
PTAU="${PTAU:-../phase0/build/pot15_final.ptau}"
mkdir -p circuits/build
for pair in "spend_split_multi spend_multi VerifierSpendMulti" "withdraw_multi withdraw_multi VerifierWithdrawMulti"; do
  set -- $pair; name=$1; prefix=$2; verifier=$3
  echo "=== compile $name ==="
  ./bin/circom "circuits/$name.circom" --prime bls12381 --r1cs --wasm --sym \
    -l node_modules -o circuits/build
  node node_modules/snarkjs/build/cli.cjs r1cs info "circuits/build/$name.r1cs" | grep -E "Constraints|Public Inputs|Private Inputs" || true
  echo "=== groth16 setup $name (single-party TEST setup, unsafe) ==="
  node node_modules/snarkjs/build/cli.cjs groth16 setup \
    "circuits/build/$name.r1cs" "$PTAU" "circuits/build/${prefix}_0000.zkey"
  node node_modules/snarkjs/build/cli.cjs zkey contribute \
    "circuits/build/${prefix}_0000.zkey" "circuits/build/${prefix}_groth16_final.zkey" \
    --name="flap-app-test-single-party" -e="flap-app test entropy $(date +%s) $name"
  rm -f "circuits/build/${prefix}_0000.zkey"
  node node_modules/snarkjs/build/cli.cjs zkey export verificationkey \
    "circuits/build/${prefix}_groth16_final.zkey" "circuits/build/${prefix}_verification_key.json"
  cp "circuits/build/${name}_js/$name.wasm" "circuits/build/$name.wasm"
  node node_modules/snarkjs/build/cli.cjs zkey export solidityverifier \
    "circuits/build/${prefix}_groth16_final.zkey" "contracts/$verifier.sol"
  sed -i "s/contract Groth16Verifier/contract $verifier/" "contracts/$verifier.sol"
done
echo done
ls -lh circuits/build/*.wasm circuits/build/*.zkey
