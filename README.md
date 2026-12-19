# Sealed Calls

**Follow memecoin calls. Pay only when they are right.**

In a Telegram call group you pay first, the losing calls get deleted, and the screenshots only show winners. Sealed Calls puts the call itself on BNB Chain, encrypted. Buyers pay a small BNB price to read a call on a [Four.meme](https://four.meme) token. When the call ends, the contract compares it with the token's price **without decrypting it**, using Zama FHE. If the token is not at the target, every buyer gets their BNB back and, if anyone bought it, the caller's bond is burned. Then the call is published, so anyone can check the verdict and the caller's record.

Live demo: https://sealed-calls.kubrai.xyz (calls on BNB Chain testnet; token prices from BNB Chain mainnet)

| Contract (BNB Chain testnet) | Address |
|---|---|
| SealedCalls | [`0xc5a26D0AC645c71174d0dCbF1195ff8d9c2f0a2a`](https://testnet.bscscan.com/address/0xc5a26D0AC645c71174d0dCbF1195ff8d9c2f0a2a) |
| PriceBook (relayed Four.meme prices, any token) | [`0x2069800F1AE20E4cba1f06cb7b6d168067fA76b8`](https://testnet.bscscan.com/address/0x2069800F1AE20E4cba1f06cb7b6d168067fA76b8) |

Both are verified on Sourcify ([SealedCalls](https://sourcify.dev/server/repo-ui/97/0xc5a26D0AC645c71174d0dCbF1195ff8d9c2f0a2a), [PriceBook](https://sourcify.dev/server/repo-ui/97/0x2069800F1AE20E4cba1f06cb7b6d168067fA76b8)). The price relay is `0x4c8E…D865`, the 10% fee goes to `0xCF9E…66dc`; neither is the deployer.

## Why people pay for calls instead of copy trading

Copy trading follows a trader inside one exchange, on the tokens that exchange lists, and the trader has to show the platform every position. Memecoin calls live elsewhere: a Four.meme token can be minutes old, trade only on its bonding curve, and never reach a big exchange. So people buy calls, mostly in Telegram groups, where the record is screenshots and you pay first.

Sealed Calls keeps what makes calls work (the caller sells information and keeps their positions private; buyers trade where and how they want) and fixes what does not: the record cannot be edited, a wrong call costs the buyer nothing, and the call cannot be read by anyone who did not pay until it is over.

## How it works

1. **Post.** The caller picks a Four.meme token, up or down, a minimum move and an end time (1 hour to 30 days), and a price in BNB. Direction and move are encrypted in the browser with Zama's FHE library, with one input proof. A move under 1% is raised to 1% inside the encryption (`FHE.max`). The caller locks a bond in BNB, max(price, 0.002), and pays a 0.0005 BNB posting fee. Callers can set a unique display name.
2. **Unlock.** A buyer pays the price. In the same transaction the contract grants that address access to the two ciphertexts (`FHE.allow`). The buyer signs a free permit, decrypts the call in the browser, and gets a button to trade the token on Four.meme (see *Trading*).
3. **End.** The call is judged on two prices: the first relayed price after it was posted (start) and the first after it ended (end). Anyone can settle; the contract checks that the two rounds are exactly those, computes `right = select(up, moveBps <= upMove, moveBps <= downMove)` on the ciphertext, and makes the result and the call itself publicly decryptable.
4. **Publish and pay.** The decrypted result and call come back with the Zama KMS signatures; `finalize` verifies all three values with one `FHE.checkSignatures` and stores the call in the clear. A proof for the result alone is refused, so no call settles without being published.
   - Right: the caller gets the bond back plus what buyers paid, minus 10%.
   - Wrong: every buyer is refunded in full (anyone can trigger it). If anyone bought it, the bond goes to the burn address; if nobody did, nobody was misled and the bond goes back to the caller. Either way it counts as wrong. Nobody profits from a wrong call: not the buyers (that would make it a bet), not the platform.
   - The posting fee goes to the treasury once the call is judged, right or wrong, so building a record always costs something; it is returned on a void.
   - No price within 2 hours of posting or of the end: the call is void, everyone is refunded, it does not count, and it is published too.
   - Payments are pushed with a gas cap. A contract that rejects BNB cannot block settlement or anyone else's refund: its payment waits in `owed` for `withdraw()`.

A keeper (`scripts/keeper.mjs`) settles, finalizes and refunds; it only calls public functions, so anyone can run one.

**Sharing.** Every call has its own link (`/c/<id>`), offered right after posting and on every card. The link preview in Telegram, X or LINE shows the token, the caller's record, the price and the end time, with the direction and target marked sealed; after settlement it shows the published call and the result.

## Where prices come from (the one trusted part)

Four.meme runs on BNB Chain mainnet. Zama's protocol on BNB Chain runs on testnet only for now, so the contract cannot read mainnet directly. A price relay (`scripts/relay.mjs`) copies a token's mainnet price into one `PriceBook` contract on testnet, keyed by the token's mainnet address:

- **Source.** Four.meme's own helper contract (`getTokenInfo`): the bonding-curve price while the token is on the curve; once it has graduated, the deepest PancakeSwap pool against its quote currency (V2 pair or V3 pool). Prices are in the token's quote currency: BNB for most tokens, USDT for some.
- **Checkable.** Every round stores the mainnet block it was read at (`sourceBlockOf`). Anyone can re-read that block and compare.
- **Two prices per call, by a fixed rule.** A call is judged on the first price after it was posted and the first after it ended, so the relay pushes exactly then: within one loop (about 15 seconds) of a post and of an end. It has no other trigger, so it does not pick the moment that decides a call. All tokens due in a loop go in one transaction, read at one mainnet block.
- **Any token, nothing to add first.** A caller can call any token address. The relay prices it only if Four.meme's helper on mainnet knows it; a token it never prices has no rounds, and its calls are voided and refunded after 2 hours. Tokens without a running call cost nothing.

What you trust: that the relay copies honestly and keeps running. If it stops, calls void after 2 hours and everyone is refunded. It cannot read any call or touch any money.

## Rules that keep the record honest

| Rule | Stops |
|---|---|
| Every call counts, sold or not; the contract keeps the score (`recordOf`) | Showing only the winners |
| A posting fee on every call; the bond of a sold wrong call is burned | Spamming calls to find lucky streaks; selling calls you do not stand behind |
| The ranking takes out luck: when a token moved as far as the target (checked against the real start and end prices), a coin picks the right direction half the time, so callers rank by how many more calls they got right than that, after 3 settled calls. A caller's page splits the record into "direction right, when the token moved that far" and "targets the token reached" | Padding a record with easy targets; a rank from one lucky call |
| One running call per caller per token | Posting up and down at once and showing the winner |
| The start price is the first relayed price *after* posting | Posting after the market moved |
| The settlement rounds are checked on-chain to be the first after posting and after the end | Picking a convenient price |

Pumping or dumping a token to move it is trading like any other; the call is judged on the price, whoever moved it.

## Threat model: what stays private, who can see it, how to check

| Data | Who can read it | How anyone can check the rules |
|---|---|---|
| Direction and minimum move | While the call runs: the caller and each address that paid (the ciphertext's access list in Zama's ACL). After settlement: everyone. | The contract publishes it with KMS-verified decryption; `getCall` returns it in the clear. |
| Right or wrong | Everyone, after settlement | Recompute it from the published call and the two published prices. |
| Caller, token, price, bond, end time, buyer addresses, start and end prices | Everyone | Events and `getCall`; prices name their mainnet block. |

What still leaks, and what to do about it:

- **Buyer addresses are public.** If a buyer trades the token on mainnet from the same address right after unlocking, anyone watching can infer the call's direction. The trade window says so and suggests another wallet.
- **A buyer can pass a call on** (screenshots). The contract stops free riding on-chain, not off-chain.
- **The relay is trusted for prices** (above).
- **Who calls on what is public**: the token and the caller of every call.

## Why FHE and not commit-reveal

- With commit-reveal the caller must come back to reveal, and a caller with a losing call simply does not. Here the contract judges the ciphertext and publishes the call itself; the caller never has to do anything after posting.
- While the call runs it is readable only by the addresses that paid, enforced by the access list on the ciphertext. Paying and getting access happen in one transaction; nothing is sent off-chain.
- The 1% floor is applied to a number nobody can see.

## Trading (BNB Chain mainnet, real BNB)

After unlocking an up call on a token still on its bonding curve and priced in BNB, the trade window estimates the buy with Four.meme's `tryBuy` and buys through Four.meme's own `buyTokenAMAP`, with at most 5% slippage, after switching the wallet to BNB Chain mainnet. Graduated tokens and tokens priced in other currencies open on four.meme or PancakeSwap. Down calls: Four.meme has no short selling, so the window points holders to four.meme. The site never trades by itself.

## Tested

- **Contract tests**: 19 tests on Hardhat with the FHEVM mock (`npx hardhat test test/SealedCalls.ts`), with the production optimizer settings. They cover: only the relayer pushes prices, each round keeps its mainnet block; any token can be called, and one the relay never prices is voided and refunded; only the caller and paying buyers can decrypt; the 1% floor; exact bond, posting fee and price; right, wrong and down calls (a sold wrong call burns the bond, an unsold one returns it, the fee is kept either way); judged only at the end (a price that passed the target and fell back is wrong); the settlement rounds must be the first after posting and after the end; forged results and result-only proofs refused; the call published at settlement; stale or missing prices void the call, and a void call is published once; a hostile caller or buyer contract cannot block settlement or refunds and settling stays under 500k gas; unique names; one running call per token; bad parameters; an input proof bound to the caller.
- **The tests catch what they claim**: `npm run mutate` (`scripts/mutation-check.mjs`) removes each of 41 guards from the contracts in turn, on a copy, and checks that a test fails each time: 41 of 41.
- **On BNB Chain testnet**, from the web page in headless Chrome with test wallets (`web/e2e/browser-e2e.cjs`): a caller pasted the address of a Four.meme token nobody had called before and posted an encrypted call on it ([`0xebca…b7c6`](https://testnet.bscscan.com/tx/0xebcae3c71de9e593b8a735405e98ff7021b60a80f6864224f5d0246d1479b7c6)); the relay pushed its start price 5 seconds later ([mainnet block 140228600](https://testnet.bscscan.com/tx/0x6f74de453e2a99309debcfb2534ec74b04d9457b4adbe1913734871273aee086)); another wallet paid and decrypted it ([`0xa81e…7e78`](https://testnet.bscscan.com/tx/0xa81ea7ffc146b53f029cd9348a47d5b1870a7619afdf0704d6d1810b57a67e78)). After the end the keeper settled it on the encrypted call ([settle](https://testnet.bscscan.com/tx/0x456cdee6cdfa68ebe76b24c3345fd67fda240a00c0f436dd758b45aac10cf30e)) and published it with the KMS signatures ([finalize](https://testnet.bscscan.com/tx/0xd7f83c3ed63085e0d65ca4328a77c70f00e7b9d7923bca7e8133ff1cfa88b8b6)): up at least 5%, the token rose 36%, right. These ran on the previous deployment `0x551E…3514`, which shares the price book; the current one only adds the posting fee and the unsold-bond rule.
- **Prices checked against mainnet**: the relayed prices equal Four.meme's `lastPrice` at the recorded mainnet block (checked for 币安股票 and 太羊); a graduated token (TST, read from its PancakeSwap V3 pool) was within 0.4% of its V2 pair.
- **Trade button**: the Four.meme buy was simulated on mainnet with `eth_call` (0.01 BNB → about 754,000 BLIQ, 1% Four.meme fee); no real buy was sent by us.
- **Earlier versions on testnet** (kept for their on-chain history): [`0x9E81…2D9E`](https://testnet.bscscan.com/address/0x9E81A4f199f8504e00BEc613cdeCdA1bE9692D9E) (major coins, test USDC), [`0x06C3…339B`](https://testnet.bscscan.com/address/0x06C31a98DA530d251AD3C1325179754EEB46339B) and [`0x9E3A…6aD5`](https://testnet.bscscan.com/address/0x9E3A57e019Fbe942973BA47EE469a795e20f6aD5) (major coins in BNB), [`0x7aAb…b836`](https://testnet.bscscan.com/address/0x7aAb8EaF64c6ecD182D4C63b885d4dCa21D1b836) (Four.meme tokens with one feed contract per token, added on request), [`0x551E…3514`](https://testnet.bscscan.com/address/0x551E8b273f50984Ca4dbD56FCd404214a3423514) (same price book, bond burned on every wrong call). Each ran the full cycle on-chain, for example on `0x9E81…`: [settle](https://testnet.bscscan.com/tx/0x330bb6372096eeecdda90619934bc91bce1dbe9c7ebb67eecf6c8788c812079e), [finalize with KMS signatures](https://testnet.bscscan.com/tx/0x2335e31d531f443668a6c7be5f7c83e74a24f07f1fdff02f6d72f2ae078af036), [refund](https://testnet.bscscan.com/tx/0x36f8a96866f755689be2190f755699241459e9a4e5a7981c67a06997c6346a2f).

## Run it

Needs Node.js 22.

```bash
npm install
npx hardhat test test/SealedCalls.ts     # contract tests on the FHEVM mock
npm run mutate                           # remove each guard in turn; every one must make a test fail

# deploy to BNB Chain testnet: the PriceBook (with its relayer address) once, then the market with the PriceBook
# address in ignition/parameters.fee.json
npx hardhat keystore set BSC_TESTNET_RPC_URL       # or export them as environment variables
npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY
npx hardhat ignition deploy --network bscTestnet --build-profile production \
  --parameters ignition/parameters.fee.json ignition/modules/SealedCalls.ts

# price relay (the relayer key) and keeper (any funded testnet key); each file contains <NAME>=0x...
RELAYER_KEY_FILE=relay.env RELAYER_KEY_NAME=PRIVATE_KEY START_BLOCK=<deploy block> node scripts/relay.mjs
KEEPER_KEY_FILE=keeper.env START_BLOCK=<deploy block> node scripts/keeper.mjs

# web demo (needs the compiled artifacts from `npx hardhat build`)
cd web && npm install && npx vite build
MARKET_ADDRESS=0xc5a26D0AC645c71174d0dCbF1195ff8d9c2f0a2a PRICEBOOK_ADDRESS=0x2069800F1AE20E4cba1f06cb7b6d168067fA76b8 \
  START_BLOCK=149363070 node server.mjs   # http://127.0.0.1:5058
```

The page needs a browser wallet with a little test BNB to post or unlock ([faucet](https://www.bnbchain.org/en/testnet-faucet)); without one it is read-only.

## Limits

- Calls and payments are on testnet with test BNB; only the trade button uses real BNB, on mainnet.
- Prices are relayed (trusted relay, checkable against mainnet), twice per call: after the post and after the end.
- A call is judged on the price at the end only, not on whether the target was reached before.
- Encrypting a call takes 10 to 40 seconds in the browser; decrypting about 5 seconds; a result comes a few minutes after the end.
- A caller can open several addresses; each has its own public record and each call costs a posting fee.

## Files

| File | Role |
|---|---|
| `contracts/SealedCalls.sol` | The market: names, post, buy, settle, finalize, refund, reveal, void, withdraw |
| `contracts/feeds/PriceBook.sol` | Relayed price rounds per token, each with its mainnet block |
| `test/SealedCalls.ts`, `contracts/test/Recipients.sol` | Tests, with a hostile recipient |
| `scripts/relay.mjs`, `scripts/fourmeme-price.mjs` | Price relay from mainnet (Four.meme helper, PancakeSwap pools) |
| `scripts/keeper.mjs` | Settles, finalizes, refunds |
| `scripts/mutation-check.mjs` | Removes each guard in turn and checks a test fails |
| `ignition/` | Deployment module and the BNB Chain testnet deployment record |
| `web/og.mjs` | Link previews for shared calls (`/c/<id>`): page meta and a 1200x630 image; an open call's preview shows only what is public |
| `web/` | Demo site (Vite, viem, `@fhevm/sdk`) and its browser test. The server keeps an in-memory index and serves paged, sorted queries; `DEMO_FAKE=600` fills it with synthetic calls to check paging and ranking |

Built for the BNB Privacy Hackathon (Zama and Four.meme tracks), on Zama's [fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (its README: [docs/TEMPLATE_README.md](docs/TEMPLATE_README.md)).
