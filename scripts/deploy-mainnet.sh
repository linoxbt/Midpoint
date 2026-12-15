#!/usr/bin/env bash
# Builds the mainnet program, deploys it to mainnet-beta with the deployer key
# as upgrade authority, checks the deployed bytes match the local build,
# publishes the IDL and initializes the config with mainnet USDC.
#
#   CONFIRM=mainnet TOKEN2022=true MULTISIG_UPGRADE_AUTHORITY=<squads vault> \
#   KEYS=~/midpoint-keys-mainnet RPC_URL=https://mainnet.helius-rpc.com/?api-key=... \
#   scripts/deploy-mainnet.sh
#
# This spends real SOL. It refuses to run unless:
#   - CONFIRM=mainnet is set,
#   - TOKEN2022 is set to true or false (which build to deploy; the app's
#     TOKEN2022_ENABLED must match),
#   - the RPC's genesis hash is mainnet-beta's,
#   - the deployer holds enough SOL for the program rent, the temporary upload
#     buffer (refunded) and fees,
#   - MULTISIG_UPGRADE_AUTHORITY names the address (a Squads multisig vault)
#     that takes over the upgrade authority as the last step, or
#     ALLOW_SINGLE_KEY_UPGRADE=1 explicitly keeps the deployer key as the
#     upgrade authority (one hot key that can replace the program).
#
# Once the authority is a multisig, later upgrades go through the multisig
# (write a buffer, then propose the upgrade in Squads); this script refuses to
# upgrade a program whose authority is no longer the deployer.
#
# Needs in $KEYS: deployer.json, admin.json, attester.json. Use keys made for
# mainnet, not the devnet ones. Re-runnable: a second run upgrades the program
# and re-verifies the config.
set -euo pipefail

KEYS="${KEYS:-$HOME/midpoint-keys-mainnet}"
RPC="${RPC_URL:-https://api.mainnet-beta.solana.com}"
MAINNET_GENESIS="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

die() { echo "deploy-mainnet: $*" >&2; exit 1; }

[[ "${CONFIRM:-}" == "mainnet" ]] || die "set CONFIRM=mainnet to deploy to mainnet-beta (this spends real SOL)"
case "${TOKEN2022:-}" in
  true) FEATURES="mainnet,token2022" ;;
  false) FEATURES="mainnet" ;;
  *) die "set TOKEN2022=true (accept Token-2022 mints with metadata-only extensions) or TOKEN2022=false" ;;
esac
for k in deployer admin attester; do
  [[ -f "$KEYS/$k.json" ]] || die "missing $KEYS/$k.json"
done
if [[ -n "${MULTISIG_UPGRADE_AUTHORITY:-}" ]]; then
  [[ "$MULTISIG_UPGRADE_AUTHORITY" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] ||
    die "MULTISIG_UPGRADE_AUTHORITY is not a base58 address: $MULTISIG_UPGRADE_AUTHORITY"
elif [[ "${ALLOW_SINGLE_KEY_UPGRADE:-}" == "1" ]]; then
  echo "warning: ALLOW_SINGLE_KEY_UPGRADE=1: the deployer key stays the upgrade authority" >&2
else
  die "set MULTISIG_UPGRADE_AUTHORITY=<multisig vault address> (handed the upgrade authority after the deploy), or ALLOW_SINGLE_KEY_UPGRADE=1 to keep the single deployer key"
fi

genesis="$(solana genesis-hash --url "$RPC")"
[[ "$genesis" == "$MAINNET_GENESIS" ]] || die "RPC genesis hash $genesis is not mainnet-beta"

PROGRAM_ID="$(solana-keygen pubkey target/deploy/midpoint-keypair.json)"
DEPLOYER="$(solana-keygen pubkey "$KEYS/deployer.json")"
ATTESTER="$(solana-keygen pubkey "$KEYS/attester.json")"
ADMIN="$(solana-keygen pubkey "$KEYS/admin.json")"
[[ "$(sort -u <<<"$DEPLOYER"$'\n'"$ATTESTER"$'\n'"$ADMIN" | wc -l)" == 3 ]] || die "deployer, admin and attester must be three different keys"
[[ "${MULTISIG_UPGRADE_AUTHORITY:-}" != "$DEPLOYER" ]] || die "MULTISIG_UPGRADE_AUTHORITY is the deployer key itself"

# An existing program must still be upgradeable by the deployer: once the
# multisig holds the authority, upgrades go through the multisig.
if existing="$(solana program show "$PROGRAM_ID" --url "$RPC" --keypair "$KEYS/deployer.json" --output json-compact 2>/dev/null)"; then
  authority="$(python3 -c 'import json, sys; print(json.loads(sys.argv[1]).get("authority") or "none")' "$existing")"
  [[ "$authority" == "$DEPLOYER" ]] ||
    die "the program's upgrade authority is $authority, not the deployer; upgrade it through that authority (for a multisig: write a buffer and propose the upgrade there)"
fi
for devkey in "$HOME/midpoint-keys/attester.json" "$HOME/midpoint-keys/deployer.json"; do
  if [[ -f "$devkey" && "$(solana-keygen pubkey "$devkey")" == "$ATTESTER" ]]; then
    die "the attester key is the devnet one; generate a separate mainnet attester"
  fi
done

# Whatever happens next, put back the localnet build the test suites load.
trap 'anchor build -- --features localnet >/dev/null 2>&1 || echo "warning: run anchor build -- --features localnet to restore the localnet build" >&2' EXIT
anchor build -- --features "$FEATURES"
mkdir -p target/mainnet
cp target/deploy/midpoint.so target/mainnet/midpoint.so
SO_BYTES="$(stat -c %s target/mainnet/midpoint.so)"

lamports_for() { solana rent --url "$RPC" --lamports "$1" | awk '/Rent-exempt minimum/ {print $3}'; }
RENT="$(lamports_for "$SO_BYTES")"
# Program data rent + an upload buffer of the same size (refunded after the
# deploy) + 0.05 SOL for fees.
NEED=$((RENT * 2 + 50000000))
HAVE="$(solana balance --url "$RPC" --lamports "$DEPLOYER" | awk '{print $1}')"
echo "program   $PROGRAM_ID (features: $FEATURES, $SO_BYTES bytes)"
echo "deployer  $DEPLOYER"
echo "admin     $ADMIN"
echo "attester  $ATTESTER"
echo "rent      $(awk "BEGIN {printf \"%.4f\", $RENT / 1e9}") SOL; need about $(awk "BEGIN {printf \"%.4f\", $NEED / 1e9}") SOL, have $(awk "BEGIN {printf \"%.4f\", $HAVE / 1e9}") SOL"
(( HAVE >= NEED )) || die "fund the deployer with at least $(awk "BEGIN {printf \"%.4f\", ($NEED - $HAVE) / 1e9}") more SOL"

# --use-rpc: send the upload through RPC, not straight to validator TPUs, whose
# websocket setup fails behind TLS-intercepting proxies.
solana program deploy target/mainnet/midpoint.so \
  --use-rpc \
  --url "$RPC" \
  --keypair "$KEYS/deployer.json" \
  --upgrade-authority "$KEYS/deployer.json" \
  --program-id target/deploy/midpoint-keypair.json

# The bytes on chain must be the bytes just built. The dump is the program data
# account, padded to its allocated length; compare the built length's prefix.
solana program dump --url "$RPC" "$PROGRAM_ID" target/mainnet/onchain.so >/dev/null
local_sha="$(sha256sum target/mainnet/midpoint.so | cut -d' ' -f1)"
chain_sha="$(head -c "$SO_BYTES" target/mainnet/onchain.so | sha256sum | cut -d' ' -f1)"
[[ "$local_sha" == "$chain_sha" ]] || die "deployed program does not match the local build"
echo "deployed bytes match the local build (sha256 $local_sha)"

# IDL: init once, upgrade on later runs. The IDL does not depend on features.
if anchor idl fetch --provider.cluster "$RPC" "$PROGRAM_ID" >/dev/null 2>&1; then
  anchor idl upgrade -f target/idl/midpoint.json --provider.cluster "$RPC" --provider.wallet "$KEYS/deployer.json" "$PROGRAM_ID"
else
  anchor idl init -f target/idl/midpoint.json --provider.cluster "$RPC" --provider.wallet "$KEYS/deployer.json" "$PROGRAM_ID"
fi

pnpm --filter @midpoint/scripts init-config \
  --cluster mainnet-beta --rpc "$RPC" \
  --program-id "$PROGRAM_ID" \
  --authority "$KEYS/deployer.json" \
  --attester "$ATTESTER" \
  --admin "$ADMIN" \
  --admin-keypair "$KEYS/admin.json"

# Last step: hand the upgrade authority to the multisig, so no single hot key
# can replace the program from here on.
if [[ -n "${MULTISIG_UPGRADE_AUTHORITY:-}" ]]; then
  scripts/set-upgrade-authority.sh \
    --cluster mainnet-beta --rpc "$RPC" \
    --program-id "$PROGRAM_ID" \
    --authority "$KEYS/deployer.json" \
    --new-authority "$MULTISIG_UPGRADE_AUTHORITY"
else
  echo "warning: the upgrade authority is still the single deployer key $DEPLOYER (ALLOW_SINGLE_KEY_UPGRADE=1)" >&2
fi

echo
echo "Set on the production host: SOLANA_CLUSTER=mainnet-beta, NEXT_PUBLIC_SOLANA_CLUSTER=mainnet-beta,"
echo "NEXT_PUBLIC_PROGRAM_ID=$PROGRAM_ID, ATTESTER_MODE=live, TOKEN2022_ENABLED=$TOKEN2022,"
echo "and ATTESTER_SECRET_KEY for $ATTESTER."
