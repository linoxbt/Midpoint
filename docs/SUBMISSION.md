# Submission checklist

Long Tail hackathon, Trading & Financial Markets track (CoinGecko API ×
Superteam). Submit on Superteam Earn before **15 Dec 2026, 23:59 UTC**; aim
for 20:00 UTC.

## Done

- [x] Program, price signer, screens, verification page, Blinks, Pump Test
- [x] Program live on devnet; signed price for a devnet deal
- [x] README: setup, `.env.example`, how the CoinGecko API is used, how Solana
      is used, deployed addresses, security model, screenshots, test results
- [x] "Powered by Coingecko API" on every screen with its data
- [x] gitleaks: no leaks in the full history
- [x] Mainnet deploy script, admin script, database migration runner

## Left

| Item | Who | Notes |
| --- | --- | --- |
| Devnet settlement | Claude, once the buyer has devnet USDC | `3GArTPr8jM7gkm3vhx6j4wrLG9PCQZGG7UDPsfN7QMEy`, 2 USDC from faucet.circle.com |
| CoinGecko Analyst key | You | Set only as `COINGECKO_API_KEY` on the host. Never in the repo or chat. |
| Paid RPC (Helius) | You | Server `RPC_URL` for mainnet. |
| Postgres, Upstash, Vercel project | You approve, Claude sets up | See README, "Deploying the app". |
| Mainnet deploy | You fund and approve, Claude runs | About 1.9 SOL to the mainnet deployer; choose `TOKEN2022`. |
| One live mainnet settlement | You | $5–20 of a real long-tail token and the matching USDC. |
| Re-record the Pump Test data through CoinGecko | Claude, once the key is set | `pnpm --filter @midpoint/scripts record-replay` |
| Demo video, 3:00 or less | You | Follow `docs/demo-script.md`. |
| Make the repository public | You | Run `pnpm secrets:scan` once more first. |
| Back up keys | You | `~/midpoint-keys`, `~/midpoint-keys-mainnet`, `target/deploy/midpoint-keypair.json`: outside the repo, somewhere safe. |
| Submission form | You | Project name, repo URL, live URL, video, team X handles. |

## Final checks before submitting

- [ ] The live URL loads, and `/new` shows a live price check (no SIMULATED badge on mainnet).
- [ ] The README's Deployed addresses table has the mainnet program, config, app URL and the settlement transaction.
- [ ] `pnpm secrets:scan` reports no leaks, and no `.env*` file other than `.env.example` is tracked.
- [ ] The video is public or unlisted and plays without signing in.
