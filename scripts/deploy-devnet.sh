#!/usr/bin/env bash
# Builds the devnet program, deploys it with the deployer key as upgrade
# authority, publishes the IDL and initializes (or migrates and verifies) the
# config. Re-runnable: a second run upgrades the program and re-verifies the
# config against the chain.
#
#   KEYS=~/midpoint-keys [ATTESTER_PUBKEY=<base58>] scripts/deploy-devnet.sh
#
# Needs in $KEYS: deployer.json (funded, ~6 devnet SOL) and admin.json. No
# attester key: ATTESTER_PUBKEY names the attester when the config is first
# created; on later runs the attester is read from the chain (and, if
# ATTESTER_PUBKEY is set, checked against the active or scheduled one).
# The program keypair is target/deploy/midpoint-keypair.json (never committed).
#
# The RPC is devnet's public endpoint unless DEVNET_RPC_URL is set; either way
# its genesis hash must be devnet's. RPC_URL (the app's setting) is ignored.
set -euo pipefail

KEYS="${KEYS:-$HOME/midpoint-keys}"
RPC="${DEVNET_RPC_URL:-https://api.devnet.solana.com}"
DEVNET_GENESIS="EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

die() { echo "deploy-devnet: $*" >&2; exit 1; }

for k in deployer admin; do
  [[ -f "$KEYS/$k.json" ]] || die "missing $KEYS/$k.json"
done

genesis="$(solana genesis-hash --url "$RPC")"
[[ "$genesis" == "$DEVNET_GENESIS" ]] || die "RPC genesis hash $genesis is not devnet's"

PROGRAM_ID="$(solana-keygen pubkey target/deploy/midpoint-keypair.json)"
DEPLOYER="$(solana-keygen pubkey "$KEYS/deployer.json")"
ADMIN="$(solana-keygen pubkey "$KEYS/admin.json")"
echo "program  $PROGRAM_ID"
echo "deployer $DEPLOYER ($(solana balance -u "$RPC" "$DEPLOYER"))"
echo "admin    $ADMIN"

# Whatever happens next, put back the localnet build the test suites load.
trap 'anchor build -- --features localnet >/dev/null 2>&1 || echo "warning: run anchor build -- --features localnet to restore the localnet build" >&2' EXIT
anchor build -- --features devnet
mkdir -p target/devnet
cp target/deploy/midpoint.so target/devnet/midpoint.so
SO_BYTES="$(stat -c %s target/devnet/midpoint.so)"

# --use-rpc: send the upload through RPC, not straight to validator TPUs, whose
# websocket setup fails behind TLS-intercepting proxies.
solana program deploy target/devnet/midpoint.so \
  --use-rpc \
  --url "$RPC" \
  --keypair "$KEYS/deployer.json" \
  --upgrade-authority "$KEYS/deployer.json" \
  --program-id target/deploy/midpoint-keypair.json

# The bytes on chain must be the bytes just built.
solana program dump --url "$RPC" "$PROGRAM_ID" target/devnet/onchain.so >/dev/null
local_sha="$(sha256sum target/devnet/midpoint.so | cut -d' ' -f1)"
chain_sha="$(head -c "$SO_BYTES" target/devnet/onchain.so | sha256sum | cut -d' ' -f1)"
[[ "$local_sha" == "$chain_sha" ]] || die "deployed program does not match the local build"
echo "deployed bytes match the local build (sha256 $local_sha)"

# IDL: init once, upgrade on later runs.
if anchor idl fetch --provider.cluster "$RPC" "$PROGRAM_ID" >/dev/null 2>&1; then
  anchor idl upgrade -f target/idl/midpoint.json --provider.cluster "$RPC" --provider.wallet "$KEYS/deployer.json" "$PROGRAM_ID"
else
  anchor idl init -f target/idl/midpoint.json --provider.cluster "$RPC" --provider.wallet "$KEYS/deployer.json" "$PROGRAM_ID"
fi

# Creates the config if needed, migrates an old-size one, completes the admin
# handover with admin.json, and verifies everything against the chain.
attester_args=()
[[ -n "${ATTESTER_PUBKEY:-}" ]] && attester_args=(--attester "$ATTESTER_PUBKEY")
pnpm --filter @midpoint/scripts init-config \
  --cluster devnet --rpc "$RPC" \
  --program-id "$PROGRAM_ID" \
  --authority "$KEYS/deployer.json" \
  --admin "$ADMIN" \
  --admin-keypair "$KEYS/admin.json" \
  "${attester_args[@]}"
