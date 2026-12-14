# Demo video script (2:30, under the 3:00 limit)

Record on the live devnet site (https://midpoint-fsd3.onrender.com) at
1920×1080; on devnet the price comes from recorded data and carries the
SIMULATED TEST DATA badge, so say so once. Two browser
profiles: **Seller** and **Buyer**, each with its own wallet. Keep the
CoinGecko credit visible whenever a price is on screen.

## Before recording

- Record on the live devnet site. Devnet tokens have no market, so every
  price check there uses the recorded BONK market and shows the SIMULATED TEST
  DATA badge: say so once, on camera.
- Seller wallet (devnet): a test token from
  `pnpm --filter @midpoint/scripts devnet-e2e` and 0.05 devnet SOL.
- Buyer wallet (devnet): a few devnet USDC from <https://faucet.circle.com> and
  0.05 devnet SOL.
- A buy request for a small amount of the test token, placed from the Buyer
  profile at `/app/buy` before recording (no named seller).
- Tabs open: Jupiter (same token, same size as the deal, for the price impact),
  `/app/sell` in the Seller profile, Solana Explorer, `/replay`.
- Close notifications; zoom the browser to 110% so text reads in the video.

## Shots

| Time | Screen | Do | Say |
| --- | --- | --- | --- |
| 0:00 | Jupiter | Quote a $40,000 sale of the token. Point at the price impact. | "Selling $40,000 of a thin token on a DEX loses about a fifth to price impact. If you already have a buyer, you shouldn't pay that." |
| 0:15 | `/` | One second on the home page. | "Midpoint settles that trade at a manipulation-checked reference price, in one transaction." |
| 0:25 | `/app/sell` (Seller) | Paste the mint. Wait for the price check. Point at the four guards and the pools. | "CoinGecko's onchain data: the token's pools, thirty 1-minute candles each. Four checks: enough liquidity, no pool spiking, pools agree, safe token rules." |
| 0:40 | `/app/sell` | Enter the amount, a 3% discount and a minimum USDC. Paste the buyer's wallet. Escrow; approve in the wallet. | "The tokens go into escrow with my discount and my minimum. I name the buyer, so nobody else can take it." |
| 0:55 | Share panel | Copy the deal link. Show the Blink link. | "I send the buyer a link, or post it as a Blink." |
| 1:00 | `/d/[deal]` (Buyer) | Open the link. Set a maximum. Point at the savings meter. Take; approve. | "The buyer sets the most they'll pay. The app gets a price signed for this exact deal, valid sixty seconds. One transaction: the program checks the signature, both limits, and swaps." |
| 1:25 | Explorer | Open the transaction. Show the Ed25519 instruction, then `take`, then the two transfers. | "The signature check, then take. USDC to the seller, tokens to the buyer, or nothing happens." |
| 1:35 | Deal page, verification | Scroll to "Verify it yourself". Show the seven checks, including the re-run of the guards on the logged CoinGecko responses. | "Anyone can re-check it: the signature, the signer, the payment math, and the exact CoinGecko responses the price came from, by their hashes." |
| 1:45 | `/app/requests` (Seller) | Open a buy request placed beforehand from the Buyer profile; on its page press "Sell into this request". | "It works the other way too. A buyer escrows USDC in a request, and a holder fills it at the same signed price. Unused USDC goes back to the buyer." |
| 1:55 | `/replay` | Play the Pump Test. Stop at 08:03 (would sign), then 08:13 (refused, 173% above the estimate). | "Here's a real spike from 11 December. The same code would have signed at 08:03. Ten minutes later the pool closed 173% above its estimate, and it refuses." |
| 2:15 | Deal page, settled | Show the savings against the Jupiter quote. | "The seller saved the price impact. The signer only signs a price; the program enforces both limits and moves the funds. Built on CoinGecko's API and Solana." |
| 2:28 | End card | Repo URL, live URL, "Powered by Coingecko API". | — |

## After recording

- Check the video is 3:00 or less, and that no wallet seed, key or `.env`
  value is on screen at any point.
- Put the settlement transaction link in the README's Deployed addresses table.
