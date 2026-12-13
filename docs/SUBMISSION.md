# Submission checklist

Long Tail hackathon, Trading & Financial Markets track (CoinGecko API ×
Superteam). Submit on Superteam Earn before **15 Dec 2026, 23:59 UTC**; aim
for 20:00 UTC.

## Done

- [x] Program, price signer, screens, verification page, Blinks, Pump Test
- [x] Program live on devnet: signed price, settlement, and the full browser flow (create, take, Blink take, verify, cancel)
- [x] README: setup, `.env.example`, how the CoinGecko API is used, how Solana
      is used, deployed addresses, security model, screenshots, test results
- [x] "Powered by Coingecko API" on every screen with its data
- [x] gitleaks: no leaks in the full history
- [x] Mainnet deploy script, admin script, database migration runner
- [x] Pump Test data recorded from CoinGecko's Pro API
- [x] Live devnet demo on Render, <https://midpoint-fsd3.onrender.com>: the full browser flow passes against it

## Left

| Item | Who | Notes |
| --- | --- | --- |
| CoinGecko key on the mainnet host | You | Live mode needs `COINGECKO_API_KEY` on the host. Never in the repo or chat. (The devnet demo uses recorded data and needs none.) |
| Paid RPC (Helius) | You | Server `RPC_URL` for mainnet. |
| Mainnet deploy | You fund and approve, Claude runs | About 1.9 SOL to the mainnet deployer; choose `TOKEN2022`. |
| One live mainnet settlement | You | $5–20 of a real long-tail token and the matching USDC. |
| Demo video, 3:00 or less | You | Follow `docs/demo-script.md`. |
| Make the repository public | You | Run `pnpm secrets:scan` once more first. |
| Back up keys | You | `~/midpoint-keys`, `~/midpoint-keys-mainnet`, `target/deploy/midpoint-keypair.json`: outside the repo, somewhere safe. |
| Submission form | You | Project name, repo URL, live URL, video, team X handles. |

## Final checks before submitting

- [ ] The live URL loads, and `/app/price-check` shows a live price check (no SIMULATED badge on mainnet).
- [ ] The README's Deployed addresses table has the mainnet program, config, app URL and the settlement transaction.
- [ ] `pnpm secrets:scan` reports no leaks, and no `.env*` file other than `.env.example` is tracked.
- [ ] The video is public or unlisted and plays without signing in.
