#!/usr/bin/env bash
# Transfers the program's upgrade authority to another address, typically a
# Squads multisig vault, so that no single hot key can replace the program.
#
#   scripts/set-upgrade-authority.sh \
#     --cluster mainnet-beta --rpc https://... \
#     --program-id <PROGRAM_ID> \
#     --authority ~/midpoint-keys-mainnet/deployer.json \
#     --new-authority <MULTISIG_VAULT_ADDRESS> \
#     [--dry-run] [--yes]
#
# --cluster     devnet or mainnet-beta. The RPC's genesis hash must match it.
# --rpc         RPC URL (default: the cluster's public endpoint).
# --authority   Keypair file of the current upgrade authority (signs and pays).
# --new-authority
#               Address that becomes the upgrade authority. It cannot sign
#               here (a multisig vault is a PDA), so the CLI's new-authority
#               signer check is skipped: double-check the address. For a
#               Squads multisig, use the vault address, not the multisig
#               account address.
# --dry-run     Check everything and print the command, send nothing.
# --yes         Skip the typed confirmation (for scripted use only).
#
# The transfer is irreversible from this key: afterwards only the new
# authority can upgrade the program or move the authority again.
set -euo pipefail

die() { echo "set-upgrade-authority: $*" >&2; exit 1; }

CLUSTER=""
RPC=""
PROGRAM_ID=""
AUTHORITY=""
NEW_AUTHORITY=""
DRY_RUN=0
ASSUME_YES=0

while (($# > 0)); do
  case "$1" in
    --cluster) CLUSTER="${2:-}"; shift 2 ;;
    --rpc) RPC="${2:-}"; shift 2 ;;
    --program-id) PROGRAM_ID="${2:-}"; shift 2 ;;
    --authority) AUTHORITY="${2:-}"; shift 2 ;;
    --new-authority) NEW_AUTHORITY="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    -h | --help) sed -n '2,25p' "$0"; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

case "$CLUSTER" in
  mainnet-beta)
    EXPECTED_GENESIS="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
    RPC="${RPC:-https://api.mainnet-beta.solana.com}"
    ;;
  devnet)
    EXPECTED_GENESIS="EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
    RPC="${RPC:-https://api.devnet.solana.com}"
    ;;
  *) die "set --cluster mainnet-beta or --cluster devnet" ;;
esac

is_address() { [[ "$1" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]]; }

[[ -n "$PROGRAM_ID" ]] || die "missing --program-id"
is_address "$PROGRAM_ID" || die "--program-id is not a base58 address: $PROGRAM_ID"
[[ -n "$NEW_AUTHORITY" ]] || die "missing --new-authority"
is_address "$NEW_AUTHORITY" || die "--new-authority is not a base58 address: $NEW_AUTHORITY"
[[ "$NEW_AUTHORITY" != "11111111111111111111111111111111" ]] || die "--new-authority is the system program"
[[ -n "$AUTHORITY" ]] || die "missing --authority (keypair file of the current upgrade authority)"
[[ -f "$AUTHORITY" ]] || die "no such keypair file: $AUTHORITY"

genesis="$(solana genesis-hash --url "$RPC")"
[[ "$genesis" == "$EXPECTED_GENESIS" ]] || die "RPC genesis hash $genesis is not $CLUSTER's"

# The program's current upgrade authority, from the chain ("none" if immutable).
current_authority() {
  local shown
  shown="$(solana program show "$PROGRAM_ID" --url "$RPC" --keypair "$AUTHORITY" --output json-compact)" || return 1
  python3 -c 'import json, sys; print(json.loads(sys.argv[1]).get("authority") or "none")' "$shown"
}

SIGNER="$(solana-keygen pubkey "$AUTHORITY")"
CURRENT="$(current_authority)" || die "cannot read program $PROGRAM_ID on $CLUSTER"
echo "cluster        $CLUSTER"
echo "program        $PROGRAM_ID"
echo "authority now  $CURRENT"
echo "signer         $SIGNER"
echo "new authority  $NEW_AUTHORITY"

[[ "$CURRENT" != "none" ]] || die "the program is immutable: it has no upgrade authority"
if [[ "$CURRENT" == "$NEW_AUTHORITY" ]]; then
  echo "the upgrade authority is already $NEW_AUTHORITY; nothing to do"
  exit 0
fi
[[ "$CURRENT" == "$SIGNER" ]] || die "--authority is $SIGNER, but the program's upgrade authority is $CURRENT"
[[ "$NEW_AUTHORITY" != "$PROGRAM_ID" ]] || die "--new-authority is the program itself"

# A multisig vault usually holds some SOL, so an account that does not exist
# is worth a second look (it is not an error: an unfunded vault has none).
if ! solana account "$NEW_AUTHORITY" --url "$RPC" >/dev/null 2>&1; then
  echo "warning: $NEW_AUTHORITY has no account on $CLUSTER; make sure it is the multisig vault address" >&2
fi

cmd=(solana program set-upgrade-authority "$PROGRAM_ID"
  --new-upgrade-authority "$NEW_AUTHORITY"
  --skip-new-upgrade-authority-signer-check
  --upgrade-authority "$AUTHORITY"
  --keypair "$AUTHORITY"
  --url "$RPC")

if ((DRY_RUN)); then
  echo "dry run; would run:"
  printf '  %q' "${cmd[@]}"
  echo
  exit 0
fi

if ((!ASSUME_YES)); then
  [[ -r /dev/tty ]] || die "no terminal to confirm on; pass --yes for scripted use"
  echo
  echo "This hands the upgrade authority of $PROGRAM_ID to $NEW_AUTHORITY."
  echo "Only that address can upgrade the program afterwards. Type the first 8"
  echo "characters of the new authority to continue:"
  read -r answer </dev/tty
  [[ "$answer" == "${NEW_AUTHORITY:0:8}" ]] || die "confirmation did not match; nothing sent"
fi

"${cmd[@]}"

after="$(current_authority)"
[[ "$after" == "$NEW_AUTHORITY" ]] || die "the chain reports upgrade authority $after, expected $NEW_AUTHORITY"
echo "upgrade authority of $PROGRAM_ID is now $NEW_AUTHORITY"
