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
- [x] Live devnet demo: pages <https://midpoint-otc.netlify.app>, API on Railway (moved from Render on 15 Dec 2026 after that account was suspended)

- [x] Repository public: <https://github.com/linoxbt/midpoint>
- [x] Full audit (`docs/AUDIT.md`) and fixes, merged, tested and deployed to devnet

## Left

| Item                     | Who                             | Notes                                                                                                                                                                                                                                                                   |
| ------------------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Demo video, 3:00 or less | You                             | Follow `docs/demo-script.md`, recorded on the live devnet site. Upload unlisted to YouTube or Loom.                                                                                                                                                                     |
| Submission form          | You                             | Superteam Earn listing, Submit button: repo URL, live URL, video, X post link, team X handles.                                                                                                                                                                          |
| Back up keys             | You                             | `~/midpoint-keys` and `target/deploy/midpoint-keypair.json` from the build container: outside the repo, somewhere safe.                                                                                                                                                 |
| Mainnet (optional)       | You fund and approve the deploy | Devnet counts for the track (listing FAQ: "Mainnet or devnet? Either. Paper trading is fine as well."). Mainnet needs about 1.9 SOL (mostly refundable rent), a paid RPC, `COINGECKO_API_KEY` on the host, and $5–20 of a real long-tail token for one live settlement. |

## Final checks before submitting

- [ ] Open the live URL a minute early (the free plan sleeps after 15 idle minutes).
- [ ] `/app/price-check` shows a price check with the SIMULATED TEST DATA badge (devnet).
- [ ] `pnpm secrets:scan` reports no leaks, and no `.env*` file other than `.env.example` is tracked.
- [ ] The video is public or unlisted and plays without signing in.
