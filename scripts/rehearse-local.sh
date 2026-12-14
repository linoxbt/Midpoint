#!/usr/bin/env bash
# Devnet rehearsal on this machine: a solana-test-validator running the devnet
# build of the program, with a stand-in USDC mint at the devnet USDC address.
# Everything the app does on devnet works the same, except that the genesis
# hash differs (scripts accept that only for a localhost RPC) and anyone can
# airdrop SOL. Nothing here touches a real cluster.
#
#   KEYS=~/midpoint-keys scripts/rehearse-local.sh [ledger-dir]
#
# Needs: the devnet build (target/devnet/midpoint.so, from deploy-devnet.sh's
# build step), deployer.json, admin.json and attester.json in $KEYS.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KEYS="${KEYS:?set KEYS to the directory holding deployer.json, admin.json and attester.json}"
LEDGER="${1:-$(mktemp -d)/ledger}"
RPC="http://127.0.0.1:8899"
SO="$ROOT/target/devnet/midpoint.so"
PROGRAM_ID="$(solana address -k "$ROOT/target/deploy/midpoint-keypair.json")"
DEPLOYER="$(solana address -k "$KEYS/deployer.json")"
USDC="4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"

[ -f "$SO" ] || { echo "missing $SO: build with anchor build -- --features devnet and copy target/deploy/midpoint.so there first" >&2; exit 1; }

# The stand-in USDC mint: 6 decimals, mint authority = deployer, no freeze authority.
USDC_JSON="$(mktemp -d)/usdc.json"
node -e '
const { PublicKey } = require(require.resolve("@solana/web3.js", { paths: [process.argv[3]] }));
const data = Buffer.alloc(82);
data.writeUInt32LE(1, 0);
new PublicKey(process.argv[1]).toBuffer().copy(data, 4);
data.writeBigUInt64LE(0n, 36);
data[44] = 6;
data[45] = 1;
require("fs").writeFileSync(process.argv[2], JSON.stringify({
  pubkey: "'"$USDC"'",
  account: { lamports: 1461600, data: [data.toString("base64"), "base64"], owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false, rentEpoch: 0, space: 82 },
}));
' "$DEPLOYER" "$USDC_JSON" "$ROOT/scripts"

echo "starting validator (ledger $LEDGER)"
solana-test-validator --reset --quiet --ledger "$LEDGER" \
  --upgradeable-program "$PROGRAM_ID" "$SO" "$DEPLOYER" \
  --account "$USDC" "$USDC_JSON" &
VALIDATOR=$!
trap 'kill $VALIDATOR 2>/dev/null || true' INT TERM

for _ in $(seq 1 60); do
  solana -u "$RPC" cluster-version >/dev/null 2>&1 && break
  sleep 1
done
solana -u "$RPC" airdrop 10 "$DEPLOYER" >/dev/null

pnpm --dir "$ROOT" --filter @midpoint/scripts init-config -- --local-validator --rpc "$RPC" --program-id "$PROGRAM_ID" \
  --authority "$KEYS/deployer.json" \
  --admin "$(solana address -k "$KEYS/admin.json")" \
  --admin-keypair "$KEYS/admin.json" \
  --attester "$(solana address -k "$KEYS/attester.json")"

echo "validator ready at $RPC (pid $VALIDATOR), program $PROGRAM_ID"
wait "$VALIDATOR"
