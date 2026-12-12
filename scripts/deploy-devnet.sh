#!/usr/bin/env bash
# Builds the devnet program, deploys it with the deployer key as upgrade
# authority, publishes the IDL and initializes the config. Re-runnable: a second run upgrades
# the program and re-verifies the config.
#
#   KEYS=~/midpoint-keys scripts/deploy-devnet.sh
#
# Needs in $KEYS: deployer.json (funded, ~6 devnet SOL), admin.json, attester.json.
# The program keypair is target/deploy/midpoint-keypair.json (never committed).
set -euo pipefail

KEYS="${KEYS:-$HOME/midpoint-keys}"
RPC="${RPC_URL:-https://api.devnet.solana.com}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

for k in deployer admin attester; do
  [[ -f "$KEYS/$k.json" ]] || { echo "missing $KEYS/$k.json" >&2; exit 1; }
done
PROGRAM_ID="$(solana-keygen pubkey target/deploy/midpoint-keypair.json)"
DEPLOYER="$(solana-keygen pubkey "$KEYS/deployer.json")"
echo "program  $PROGRAM_ID"
echo "deployer $DEPLOYER ($(solana balance -u "$RPC" "$DEPLOYER"))"

# Whatever happens next, put back the default (localnet) build the test
# suites load.
trap 'anchor build >/dev/null 2>&1 || echo "warning: run anchor build to restore the localnet build" >&2' EXIT
anchor build -- --no-default-features --features devnet
mkdir -p target/devnet
cp target/deploy/midpoint.so target/devnet/midpoint.so

# --use-rpc: send the upload through RPC, not straight to validator TPUs, whose
# websocket setup fails behind TLS-intercepting proxies.
solana program deploy target/devnet/midpoint.so \
  --use-rpc \
  --url "$RPC" \
  --keypair "$KEYS/deployer.json" \
  --upgrade-authority "$KEYS/deployer.json" \
  --program-id target/deploy/midpoint-keypair.json

# IDL: init once, upgrade on later runs.
if anchor idl fetch --provider.cluster "$RPC" "$PROGRAM_ID" >/dev/null 2>&1; then
  anchor idl upgrade -f target/idl/midpoint.json --provider.cluster "$RPC" --provider.wallet "$KEYS/deployer.json" "$PROGRAM_ID"
else
  anchor idl init -f target/idl/midpoint.json --provider.cluster "$RPC" --provider.wallet "$KEYS/deployer.json" "$PROGRAM_ID"
fi

pnpm --filter @midpoint/scripts init-config \
  --cluster devnet --rpc "$RPC" \
  --program-id "$PROGRAM_ID" \
  --authority "$KEYS/deployer.json" \
  --attester "$(solana-keygen pubkey "$KEYS/attester.json")" \
  --admin "$(solana-keygen pubkey "$KEYS/admin.json")"
