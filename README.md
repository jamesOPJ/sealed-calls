# Sealed Calls

**Follow memecoin calls. Pay only when they are right.**

Paid crypto call groups charge $50 to over $1,000 a month, and losing calls disappear. You pay first, the highlights shared on social media are "overwhelmingly profitable", and "losing alpha drops are usually ignored or deleted" ([Protos, 2024](https://protos.com/crypto-traders-down-bad-thanks-to-alpha-groups-that-cost-1000/)).

Sealed Calls puts the call itself on BNB Chain, encrypted. A caller posts "up at least 25% by tonight" on a [Four.meme](https://four.meme) token; only buyers can read it, for a small BNB price. When it ends, the contract judges the call against the token's price **without decrypting it** (Zama FHE). If it is wrong, every buyer gets their BNB back (anyone can trigger the refund; the keeper sends it within minutes). Then the call is published, so anyone can check the verdict and the caller's whole record.

Until now a call was either public (checkable, but people who did not pay trade on it first) or private (sellable, but the record is screenshots). Encrypted on-chain, it can be both: private while it is for sale, checkable for ever after.

For callers, it is a way to prove an edge without giving the calls away: anyone can check every call they ever posted, wins and losses, judged by the contract.

Video (2:15): https://youtu.be/p6pwJ6-w1ng

Live demo: https://sealed-calls.kubrai.xyz (calls on BNB Chain testnet; token prices from BNB Chain mainnet). Every call has a page that shows who can read it and every transaction it went through, for example [a settled call](https://sealed-calls.kubrai.xyz/c/0). No wallet needed to try it: the site can make a test wallet in your browser and send it 0.006 test BNB, enough to unlock a call and post one.

| Contract (BNB Chain testnet)                    | Address                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| SealedCalls                                     | [`0xc5a26D0AC645c71174d0dCbF1195ff8d9c2f0a2a`](https://testnet.bscscan.com/address/0xc5a26D0AC645c71174d0dCbF1195ff8d9c2f0a2a) |
| PriceBook (relayed Four.meme prices, any token) | [`0x2069800F1AE20E4cba1f06cb7b6d168067fA76b8`](https://testnet.bscscan.com/address/0x2069800F1AE20E4cba1f06cb7b6d168067fA76b8) |

Both are verified on Sourcify ([SealedCalls](https://sourcify.dev/server/repo-ui/97/0xc5a26D0AC645c71174d0dCbF1195ff8d9c2f0a2a), [PriceBook](https://sourcify.dev/server/repo-ui/97/0x2069800F1AE20E4cba1f06cb7b6d168067fA76b8)). The price relay is `0x4c8E…D865` and the fees go to `0xCF9E…66dc`. Neither is the deployer, but all three are the author's wallets: see _What you trust_.

**Team.** One developer: jamesOPJ (GitHub [jamesOPJ](https://github.com/jamesOPJ), X [@OpjJames](https://x.com/OpjJames)).

## What it means for Four.meme and BNB Chain

- **For Four.meme:** every unlocked up call ends at a trade link: an in-page buy on Four.meme's own contracts for BNB-priced classic tokens still on their curve, or a link to four.meme or PancakeSwap for the rest. Calls bring buyers to the token while it is still on its curve.
- **For buyers:** a research layer for tokens that are minutes old and on no exchange, with a record nobody can edit and a refund when the caller is wrong.
- **For BNB Chain:** the calls, payments, refunds and records are BNB Chain transactions, and the market is paid in BNB.
- **Any Four.meme token:** both classic tokens (TokenManager2) and tokens launched through [OpenFour](https://github.com/four-meme-community/openfour-docs). Paste an address and call it; there is nothing to list first.
- **Launchpads already pay for caller transparency:** Pump.fun's first acquisition, in July 2025, was Kolscan, a leaderboard of callers' wallets ([The Block](https://www.theblock.co/post/362119/pump-fun-makes-first-acquisition-purchases-solana-based-copy-trading-wallet-tracker-kolscan)). Sealed Calls gives Four.meme a record of the calls themselves, judged by a contract. A token page could list a token's calls and their callers' records from the public endpoint `/api/calls?token=<address>&status=all`.

## Prior work: before Sealed Calls

| Earlier approach                                                                                                                                                      | What it does                                                                                               | What is different here                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paid Telegram call groups                                                                                                                                             | Pay a subscription, read calls in a chat                                                                   | The record is on-chain and complete; a wrong call is refunded; one call at a time, not a subscription                                                                                             |
| Telegram call trackers such as SpyDefi                                                                                                                                | Score callers from the calls they post in public groups                                                    | They score what callers post in public; paid calls stay out of their reach. Here the paid call itself is judged, by a contract, and the buyer is refunded when it is wrong                        |
| [GMGN](https://gmgn.ai) and copy trading                                                                                                                              | Follow a wallet's trades as they happen                                                                    | Followers see trades only after they hit the chain, and the trader's wallet is public; here the caller sells a prediction before it plays out and keeps their wallet out of it                    |
| Numerai's Erasure Quant / Erasure Bay (2019–2020)                                                                                                                     | Sellers stake and commit predictions; buyers can burn ("grief") the seller's stake at a cost               | Erasure needs the seller to reveal and buyers to judge; here the contract judges the encrypted call itself and publishes it, and a wrong call refunds the buyer instead of a fight over the stake |
| [Ocean Predictoor](https://oasis.net/blog/oasis-ocean-predictoor-data-farming) (2023, Oasis Sapphire)                                                                 | Predictors stake on up/down for major pairs; subscribers pay for the aggregate                             | Aggregated, major pairs, stakes shared between predictors; here one named caller, one call, any memecoin, and the buyer is refunded                                                               |
| [Kolscan](https://www.theblock.co/post/362119/pump-fun-makes-first-acquisition-purchases-solana-based-copy-trading-wallet-tracker-kolscan) (bought by Pump.fun, 2025) | Ranks callers by their wallets' trades and PnL                                                             | Ranks wallets, not calls, and only after the trades; here each call is sold before it plays out and judged by the contract                                                                        |
| [Zerk](https://zerk-six.vercel.app/) (Zama Developer Program)                                                                                                         | An encrypted Yes/No prediction market: positions are hidden while the market runs                          | Hides the size and side of a bet; here the thing for sale is the prediction itself, which buyers read before it plays out, and no buyer bets on it                                                |
| Time-lock encryption (drand tlock; timed commitments, IACR ePrint 2023/977)                                                                                           | A sealed message opens by itself at a set time, so a seller cannot withhold a loss                         | Opens for everyone at once and judges nothing; here only buyers read the call while it runs, and the contract judges it and refunds them when it is wrong                                         |
| [Insider Streams](https://chain.link/hack-26/projects/insider-streams) (Chainlink hackathon 2026)                                                                     | Auctions private prediction-market information; the auction state and a seller reputation score are public | Here the call itself stays encrypted on-chain, the payment is what grants access, and the contract judges the call, refunds buyers when it is wrong and publishes it                              |

What is new is the combination: the contract judges a call nobody can read and then publishes it, so a caller cannot hide a loss even by going quiet, while buyers read it before it plays out and are refunded when it is wrong. Earlier designs needed the seller to reveal (Erasure), opened for everyone at once (time-locks), kept the information where the operator could read it (Insider Streams), or ranked wallets instead of calls (Kolscan).

## How it works

1. **Post.** The caller picks a Four.meme token, up or down, a minimum move and an end time (1 hour to 30 days), and a price in BNB. Direction and move are encrypted in the browser with Zama's FHE library, with one input proof. A move under 1% is raised to 1% inside the encryption (`FHE.max`). The caller locks a bond in BNB, max(price, 0.002), and pays a 0.0005 BNB posting fee. Callers can set a unique display name.
2. **Unlock.** A buyer pays the price. In the same transaction the contract adds that address to the access list of the two ciphertexts (`FHE.allow`). The buyer signs a free permit, decrypts the call in the browser, and gets a button to trade the token (see _Trading_).
3. **End.** The call is judged on two prices: the first relayed price after it was posted (start) and the first after it ended (end). Anyone can settle; the contract checks that the two rounds are exactly those, computes `right = select(up, moveBps <= upMove, moveBps <= downMove)` on the ciphertext, and makes the result and the call itself publicly decryptable.
4. **Publish and pay.** The decrypted result and call come back with the Zama KMS signatures; `finalize` verifies all three values with one `FHE.checkSignatures` and stores the call in the clear. A proof for the result alone is refused, so no call settles without being published.
   - Right: the caller gets the bond back plus what buyers paid, minus 10%.
   - Wrong: every buyer is refunded in full (anyone can trigger it). If anyone bought it, the bond goes to the burn address; if nobody did, nobody was misled and the bond goes back to the caller. Either way it counts as wrong.
   - Nobody gains from the verdict itself: buyers only get their own BNB back (so it is not a bet), and the platform's 0.0005 BNB posting fee is the same whether the call is right or wrong. The fee makes every call in a record cost something; it is returned on a void, so calls on tokens that never get a price cost only gas; they do not count, and the keeper serves calls with buyers first. A caller can still trade against their own buyers: see _Misuse risks_.
   - No price within 2 hours of posting or of the end: the call is void, everyone is refunded, it does not count, and it is published too.
   - Payments are pushed with a gas cap. A contract that rejects BNB cannot block settlement or anyone else's refund: its payment waits in `owed` for `withdraw()`.

A keeper (`scripts/keeper.mjs`) settles, finalizes and refunds; it only calls public functions, so anyone can run one. A stuck transaction is sent again with a higher fee, and a decryption that does not come back within 90 seconds is tried again later without holding up refunds. It checks its list of buyers against the contract's count before it considers a call finished. A buyer does not depend on it: a call that was wrong or void shows its buyer a _Get my refund now_ button until the refund has been sent.

**Sharing.** Every call has its own link (`/c/<id>`), offered right after posting and on every card. The link preview in Telegram, X or LINE shows the token, the caller's record, the price and the end time, with the direction and target marked sealed; after settlement it shows the published call and the result.

## Architecture

| Part                                | Runs on                             | What it does                                                                                                             | Trusted for                                                                                         |
| ----------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Browser (`web/src`)                 | the user's machine                  | encrypts a call with Zama's SDK, signs decryption permits, decrypts for the caller and buyers, opens trades on Four.meme | nothing beyond the user's own wallet                                                                |
| `SealedCalls`                       | BNB Chain testnet                   | bonds and fees, access grants on the ciphertexts, the encrypted comparison, KMS-verified publishing, payouts and refunds | nothing beyond its code (verified on Sourcify)                                                      |
| Zama protocol (coprocessor and KMS) | Zama's network                      | computes on the ciphertexts, decrypts for addresses on the access list, signs public decryptions                         | the FHE scheme and the key holders' threshold                                                       |
| `PriceBook` and `scripts/relay.mjs` | testnet contract, author's server   | copies a Four.meme token's mainnet price twice per call, with its mainnet block                                          | the prices (see below)                                                                              |
| `scripts/keeper.mjs`                | author's server; anyone can run one | settles, finalizes, refunds through public functions                                                                     | nothing                                                                                             |
| `web/server.mjs`                    | author's server                     | a read-only index of calls, access grants and receipts, and link previews                                                | display only; no payments, bonds or refunds pass through it (it sends test BNB to new test wallets) |

The flow: post (encrypted) → relay pushes the start price → buyers unlock and decrypt → the call ends → relay pushes the end price → `settle` compares under FHE and marks the result and the call public → `finalize` checks the KMS signatures and stores them → the caller is paid, or every buyer is refunded.

## Check it yourself

Every call page (`/c/<id>`) has a panel, built from the chain:

- **Who can read it:** every address on Zama's access list for its two ciphertexts, read from the ACL's `Allowed` events, with the transaction that added it: the contract, the caller, each buyer, and anyone a reader added (see _What still leaks_). Decryption delegations for this market are listed too.
- **Ask the access list:** type any address and the page asks the ACL on BNB Chain whether it may decrypt the call. No wallet needed.
- **Decrypt a settled call yourself:** the page asks Zama's key holders for the public decryption in your browser and compares it with the call the contract stored.
- **Receipts:** post, start price (with its mainnet block), each unlock, end price (with its mainnet block), settle, publish, refunds, and the arithmetic of the verdict.

## Where prices come from (the one trusted part)

Four.meme runs on BNB Chain mainnet. Zama's protocol on BNB Chain runs on testnet only for now, so the contract cannot read mainnet directly. A price relay (`scripts/relay.mjs`) copies a token's mainnet price into one `PriceBook` contract on testnet, keyed by the token's mainnet address:

- **Source.** Four.meme's own contracts. Classic tokens: Four.meme's helper (`getTokenInfo`), the bonding-curve price. OpenFour tokens: OpenFour Tools (`getCurveLiquiditySnapshot`) while on their curve. Once a token has left its curve: the PancakeSwap V2 pair Four.meme moved its liquidity to. That pair counts only if it still holds the liquidity Four.meme burned when it filled it, so a near-empty pair cannot set a price. Other pools are ignored even when they are deeper: V3 liquidity can be parked where it never trades, so anyone could make a pool with a made-up price look deep. Three early tokens whose main market is a V3 pool (TST, mubarak, Broccoli) are read from that one pool, whose address is fixed in `scripts/fourmeme-price.mjs`, and only while it holds enough liquidity at its price. Prices are in the token's quote currency: BNB for most tokens, USDT for some.
- **Checkable.** Every round stores the mainnet block it was read at (`sourceBlockOf`). Anyone can re-read that block and compare.
- **Two prices per call.** A call is judged on the first price after it was posted and the first after it ended, so the relay pushes exactly then: normally within one loop (about 15 seconds) of a post and of an end. Tokens due in the same loop go in one transaction (up to 40), read at one mainnet block. A token that cannot be read is tried again at least once a minute, behind the others. A price is only taken from a mainnet block whose time is after that post or end. One gap is left: a call posted (or ending) in the seconds while a price for another call on the same token is on its way is judged on that price, which was read just before. This timing is the relay program's rule; the contract only checks that the two rounds are the first after the post and after the end, within 2 hours.
- **Any token, nothing to add first.** A caller can call any token address. The relay prices it only if it is a Four.meme token on mainnet; a token it never prices has no rounds, and its calls are voided and refunded after 2 hours. Tokens without a running call cost nothing.

What you trust: that the relay copies honestly, pushes when its rule says, and keeps running. A dishonest relay could push a wrong price or wait up to 2 hours for a better moment. If it stops, calls void after 2 hours and everyone is refunded. It cannot read any call or touch any money.

## Rules that keep the record honest

On-chain (enforced by the contract):

| Rule                                                                                | Stops                                                                       |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Every call counts, sold or not; the contract keeps the score (`recordOf`)           | Showing only the winners                                                    |
| A posting fee on every call that is judged; the bond of a sold wrong call is burned | Spamming calls to find lucky streaks; selling calls you do not stand behind |
| One running call per caller per token                                               | Posting up and down at once and showing the winner                          |
| The start price is the first relayed price _after_ posting                          | Posting after the market moved                                              |
| The settlement rounds are checked to be the first after posting and after the end   | Picking a convenient price                                                  |

On the website (computed from on-chain data by the demo server, anyone can recompute it):

| Rule                                                                                                                                                                                                                                                                                                                                                                      | Stops                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| The ranking takes out luck: when a token moved as far as the target (from the real start and end prices), a coin picks the right direction half the time, so callers rank by how many more calls they got right than that, after 3 settled calls. A caller's page splits the record into "direction right, when the token moved that far" and "targets the token reached" | Padding a record with easy targets; a rank from one lucky call |

## Privacy model and threat model: what stays private, who can see it, how to check

| Data                                                                        | Who can read it                                                                                                                                                    | How anyone can check the rules                                                                                                                                                           |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direction and minimum move                                                  | While the call runs: the addresses on the ciphertexts' access list in Zama's ACL, that is the caller, each buyer, and anyone they add. After settlement: everyone. | The call page lists the access list from the ACL's events and asks the ACL live; after settlement the contract stores the call, decrypted with KMS signatures, and `getCall` returns it. |
| Right or wrong                                                              | Everyone, after settlement                                                                                                                                         | Recompute it from the published call and the two published prices.                                                                                                                       |
| Caller, token, price, bond, end time, buyer addresses, start and end prices | Everyone                                                                                                                                                           | Events and `getCall`; prices name their mainnet block.                                                                                                                                   |

The home page replays two settled calls (#4 and #5, demo wallets) and lets a visitor switch between viewers, with the transaction behind every step:

![Replay on the home page: two sealed calls as everyone else sees them, and the same two calls as the buyer sees them](docs/see-it-as.png)

| Step     | Everyone else                       | Buyer                          | Caller                         | This site's server             |
| -------- | ----------------------------------- | ------------------------------ | ------------------------------ | ------------------------------ |
| Posted   | sealed                              | sealed (not paid yet)          | reads their own call           | sealed                         |
| Unlocked | sealed; sees that a buyer paid      | reads the call                 | reads their own call           | sealed                         |
| Ended    | reads the call and the verdict      | reads the call and the verdict | reads the call and the verdict | reads the call and the verdict |
| Paid     | the same, plus the payout or refund | the same                       | the same                       | the same                       |

### What still leaks

- **Readers can share.** Zama's ACL lets any address that may decrypt a ciphertext add other addresses (`ACL.allow`), and a buyer can always pass on a screenshot. The contract makes reading cost a payment; it does not stop a buyer from sharing. On-chain additions are visible on the call page.
- **Buyer addresses are public.** If a buyer trades the token on mainnet from the same address right after unlocking, anyone watching can infer the call's direction. The trade window says so; the page keeps a call readable after a wallet switch so the buyer can trade from another wallet.
- **A reader can publish a call early.** Whoever may decrypt the ciphertexts can also mark them publicly decryptable in Zama's ACL (`allowForDecryption`), at any time. The contract cannot prevent it. The site notices, stops offering that call for sale and lets anyone read it free; the call is still judged, paid and refunded as usual.
- **Network addresses.** The browser talks to public BNB Chain and Ethereum nodes and to Zama's relayer, which see the visitor's IP address. The site itself keeps an IP address (IPv6: the /56) only for a test-wallet request, for a day, to limit how many each network can make.
- **Who calls on what is public:** the token and the caller of every call.
- **The relay is trusted for prices** (above).

### Misuse risks

- **Callers selling to their buyers.** A caller can hold a token, post an up call, and sell while buyers follow it and buy. The contract refunds what a buyer paid to read a wrong call, not their trading losses. A caller's address is the same key on mainnet, so anyone can look up what it holds and when it traded; treat a call as information about the caller, not advice. We do not record holdings on-chain when a call is posted: that would reveal its direction while it is for sale.
- **Linking a caller's wallets.** Because the testnet address is the mainnet address, a caller's calls and mainnet trades can be linked. A caller who does not want that should call from a fresh address (and start a new record).
- **Moving the end price.** A call is judged on one mainnet price, read about 15 seconds after its public end time. On a thin token, a caller or a buyer can buy or sell at that moment to push the price across the target. On a bonding curve, buying and selling back costs little more than Four.meme's trading fee each way, so this is cheap on small tokens. We treat it as trading, not as something the contract can tell apart, and say so here; buyers should weigh a token's liquidity. Judging on an average over several mainnet blocks is in _Next milestone_.
- **Look-alike names.** The contract keeps names unique byte by byte, so an invisible character makes a "different" name. The site leaves invisible characters out and shows the address next to the later of two names that look the same. Similar letters from other alphabets are not caught: check the address.
- **Several addresses per caller.** Anyone can open new addresses to restart a record; each call still costs the posting fee and every call in a record counts, so a long record is expensive to fake.
- **Buying your own call** from another wallet shows a buyer but earns nothing: if it is right, 10% of the price goes to the platform; if it is wrong, the bond is burned.
- **Buying at the last minute to burn a bond.** Buying stays open until the call ends. Someone who sees that a call is about to be wrong and has no buyers can buy it in the last minutes: they get the price back, and the caller's bond is burned instead of returned. It costs them only gas and earns them nothing. Closing sales shortly before the end is in _Next milestone_.
- **A stuck call.** If Zama's key holders never return the public decryption, a call stays in "Settling" and its refunds and bond stay locked; there is no timeout yet (see _Next milestone_).

## Why FHE and not commit-reveal

- With commit-reveal the caller must come back to reveal, and a caller with a losing call simply does not. Here the contract judges the ciphertext and publishes the call itself; the caller never has to do anything after posting.
- The verdict is computed before anything is opened. In one transaction the contract compares the ciphertext with the prices and only then marks the call and the result for decryption, so nobody (the caller, a buyer, the keeper, the site) can look first and decide whether to go on. The call does become public in that same step; what judging on the ciphertext buys is that settlement needs no secret kept by us and nobody to come back.
- Paying and getting access happen in one transaction, on the ciphertext's access list; nothing is sent off-chain and nobody has to hand the buyer a key.
- The 1% floor is applied to a number nobody can see.

## What if someone forks it

The code is MIT, so anyone can. What a fork does not get is the record: a caller's history lives in one contract and starts from zero on any other, so the longer the record, the less reason to leave. That advantage is small today, because the only callers so far are demo accounts.

## Trading (BNB Chain mainnet, real BNB)

After unlocking an up call on a classic Four.meme token still on its bonding curve and priced in BNB, the trade window estimates the buy with Four.meme's `tryBuy` and buys through Four.meme's own `buyTokenAMAP`, with at most 5% slippage, after switching the wallet to BNB Chain mainnet. OpenFour tokens, graduated tokens and tokens priced in other currencies open on four.meme or PancakeSwap. Down calls: Four.meme has no short selling, so the window points holders to four.meme. To trade from a different wallet than the one that unlocked, switch accounts in the wallet: the tab keeps the call it read. The site never trades by itself.

## Simulated and mocked parts

- Calls, bonds, fees, payments and refunds run on BNB Chain **testnet** with test BNB. Only the trade button uses real BNB, on mainnet.
- Token prices are **real mainnet prices**, copied by the relay (not read on-chain by the contract).
- The contract tests run on Zama's **FHEVM mock**; the live demo runs on Zama's real testnet protocol and key holders.
- `DEMO_FAKE` fills the demo server with synthetic calls to test paging and ranking at scale; it is never set on the public site.
- Test wallets: a visitor without a browser wallet can make one in the page (viem, key kept in the browser's storage, testnet only). The site sends it 0.006 test BNB once, from a wallet that only holds test BNB, on a request signed by the new wallet (`/api/faucet` in `web/server.mjs`; 3 per network, 12 an hour and 30 a day). The site tags these wallets _trial_.
- Demo accounts: `demo-caller` (`scripts/demo-caller.mjs` keeps one call open, posting a 24-hour call with a random direction and target when none is running), `moonwatch`, `月線哥` and the test buyer `0xda1D…d831` are the author's own wallets. The site tags them _demo_.

## Tests

- **Contract tests**: 20 tests on Hardhat with the FHEVM mock (`npm test`), with the production optimizer settings; about 99% of contract lines covered (`npm run test:coverage`). They cover: only the relayer pushes prices, each round keeps its mainnet block; any token can be called, and one the relay never prices is voided and refunded; only the caller and paying buyers are granted access; the 1% floor; exact bond, posting fee and price; right, wrong and down calls (a sold wrong call burns the bond, an unsold one returns it, the fee is kept either way); judged only at the end (a price that passed the target and fell back is wrong); the settlement rounds must be the first after posting and after the end; forged results and result-only proofs refused; the call published at settlement; stale or missing prices void the call, and a void call is published once; a call settles, is published and pays out only once; a hostile caller or buyer contract cannot block settlement or refunds and settling stays under 500k gas; unique names; one running call per token; bad parameters; an input proof bound to the caller.
- **The tests catch what they claim**: `npm run mutate` (`scripts/mutation-check.mjs`) removes each of 51 guards from the contracts in turn, on a copy, and checks that a test fails each time: 51 of 51.
- **On BNB Chain testnet**, from the web page in headless Chrome with test wallets (`web/e2e/browser-e2e.cjs`): a caller pasted the address of a Four.meme token nobody had called before and posted an encrypted call on it ([`0xebca…b7c6`](https://testnet.bscscan.com/tx/0xebcae3c71de9e593b8a735405e98ff7021b60a80f6864224f5d0246d1479b7c6)); the relay pushed its start price 13 seconds later ([mainnet block 140228600](https://testnet.bscscan.com/tx/0x6f74de453e2a99309debcfb2534ec74b04d9457b4adbe1913734871273aee086)); another wallet paid and decrypted it ([`0xa81e…7e78`](https://testnet.bscscan.com/tx/0xa81ea7ffc146b53f029cd9348a47d5b1870a7619afdf0704d6d1810b57a67e78)). After the end the keeper settled it on the encrypted call ([settle](https://testnet.bscscan.com/tx/0x456cdee6cdfa68ebe76b24c3345fd67fda240a00c0f436dd758b45aac10cf30e)) and published it with the KMS signatures ([finalize](https://testnet.bscscan.com/tx/0xd7f83c3ed63085e0d65ca4328a77c70f00e7b9d7923bca7e8133ff1cfa88b8b6)): up at least 5%, the token rose 36%, right. This ran on the previous deployment `0x551E…3514`, which shares the price book; the current one adds the posting fee and the unsold-bond rule. On the current deployment, an unsold wrong call returned its bond and paid the fee: [call #0](https://sealed-calls.kubrai.xyz/c/0).
- **Full cycles on the current deployment** (each call page lists every receipt): two callers posted opposite calls on the same token, "up at least 1%" and "down at least 1%", and another wallet bought both. The token rose about 5%. [Call #4](https://sealed-calls.kubrai.xyz/c/4) (up) was right: [post](https://testnet.bscscan.com/tx/0x10258f7efe0c2cd94ca36169d4afaa41ab8674538cc262fcd12fcf48bfe470eb), [unlock](https://testnet.bscscan.com/tx/0xdcb4c7f0ebaa8eba645552b8b98e8cb79eb4cfb4378ccb99d5dbdf13876ed2fa), [settle](https://testnet.bscscan.com/tx/0xa85eb7034c88e0b41678a55b4610f5ad2eee33b5c98d42985bcf265e3e4e2fe9), [publish and pay the caller](https://testnet.bscscan.com/tx/0x036feaf349b4a25b0c5572f432e4ec5cbd8b77ea583d4111aa0ae4f8e1d4289c). [Call #5](https://sealed-calls.kubrai.xyz/c/5) (down) was wrong: [publish and burn the bond](https://testnet.bscscan.com/tx/0x1ea846a47c2d2a326d9bd106eee30152a497b335299e7f6b6fb537aa00d36564), [buyer refunded](https://testnet.bscscan.com/tx/0xe4de5b987ceb0f4c8116b897a6920a6e314d2f85f1ae5180a478956dafe298c0). [Call #6](https://sealed-calls.kubrai.xyz/c/6), on the OpenFour token LARVA (priced from OpenFour Tools), called up at least 2%; nobody traded it for the hour, so the start and end prices were equal and it was wrong: [settle](https://testnet.bscscan.com/tx/0x5b7f1cf3092c0aca8de79fee85b1a00e85bbbdb7c7ea847653aaa1f021837121), [publish](https://testnet.bscscan.com/tx/0x5d3b99200dc2f0ba66e8e7f81be1afe58821e08189a5b3bd3507ae566ab7177c), [buyer refunded](https://testnet.bscscan.com/tx/0x26d8a9f10582a66a9f82c7eb33f0d899b00ee66a7a3283f721c26ab51694c63e).
- **Prices checked against mainnet**: the relayed prices equal Four.meme's `lastPrice` at the recorded mainnet block (checked for 币安股票 and 太羊); the burned liquidity of six tokens that left their curve was 99% of what Four.meme's own numbers predict, and 0% for TST, mubarak and Broccoli, which are therefore read from a fixed pool; an OpenFour token's price (LARVA) equals its curve's quote/token liquidity ratio.
- **Trade button**: the Four.meme buy was simulated on mainnet with `eth_call` (0.01 BNB → about 754,000 BLIQ, 1% Four.meme fee); no real buy was sent by us.
- **Earlier versions on testnet** (kept for their on-chain history): [`0x9E81…2D9E`](https://testnet.bscscan.com/address/0x9E81A4f199f8504e00BEc613cdeCdA1bE9692D9E) (major coins, test USDC), [`0x06C3…339B`](https://testnet.bscscan.com/address/0x06C31a98DA530d251AD3C1325179754EEB46339B) and [`0x9E3A…6aD5`](https://testnet.bscscan.com/address/0x9E3A57e019Fbe942973BA47EE469a795e20f6aD5) (major coins in BNB), [`0x7aAb…b836`](https://testnet.bscscan.com/address/0x7aAb8EaF64c6ecD182D4C63b885d4dCa21D1b836) (Four.meme tokens with one feed contract per token, added on request), [`0x551E…3514`](https://testnet.bscscan.com/address/0x551E8b273f50984Ca4dbD56FCd404214a3423514) (same price book, bond burned on every wrong call). Each ran the full cycle on-chain, for example on `0x9E81…`: [settle](https://testnet.bscscan.com/tx/0x330bb6372096eeecdda90619934bc91bce1dbe9c7ebb67eecf6c8788c812079e), [finalize with KMS signatures](https://testnet.bscscan.com/tx/0x2335e31d531f443668a6c7be5f7c83e74a24f07f1fdff02f6d72f2ae078af036), [refund](https://testnet.bscscan.com/tx/0x36f8a96866f755689be2190f755699241459e9a4e5a7981c67a06997c6346a2f).

## Path to mainnet

- **When Zama's protocol runs on BNB Chain mainnet**, the market moves to the chain Four.meme is on and reads prices there: Four.meme's helper and OpenFour Tools are view functions another contract can call. The relay and the PriceBook go away, and with them the one trusted part.
- **Before that**, the relay can be made less trusted without changing the market: several independent relayers with the median taken, or rounds signed by more than one party.
- **Already permissionless:** anyone can settle, finalize, refund and void, so no operator has to stay online for buyers to get their money back (as long as the relay and Zama's key holders do).
- **Before real money:** the items in _Next milestone_, an external audit of `SealedCalls.sol`, and a cap on prices until then.

## Next milestone

1. A timeout out of "Settling": if Zama's public decryption has not arrived after a few days, anyone can void the call and everyone is refunded.
2. Judge on an average of several mainnet blocks around the end, so one block cannot decide a call.
3. Stop selling a call shortly before its end, so nobody can burn a bond by buying a call that is already lost.
4. Two or more relayers, median price.
5. A launch mechanism for OpenFour Hub: a token's creator can post sealed calls at launch that unlock on purchase, so early buyers pay for the creator's own plan and get refunded if it misses.

## Run it

Needs Node.js 22 (22.23.4 or newer to run without a warning).

```bash
npm install
npm test                    # contract tests on the FHEVM mock
npm run mutate              # remove each guard in turn; every one must make a test fail

# deploy to BNB Chain testnet: the PriceBook once (relayer address in ignition/parameters.pricebook.json),
# then the market (PriceBook address in ignition/parameters.fee.json)
npx hardhat keystore set BSC_TESTNET_RPC_URL       # or export them as environment variables
npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY
npm run deploy:pricebook
npm run deploy:market

# price relay (the relayer key) and keeper (any funded testnet key); each file contains <NAME>=0x...
RELAYER_KEY_FILE=relay.env RELAYER_KEY_NAME=PRIVATE_KEY START_BLOCK=<deploy block> node scripts/relay.mjs
KEEPER_KEY_FILE=keeper.env START_BLOCK=<deploy block> node scripts/keeper.mjs

# web demo (needs the compiled artifacts from `npx hardhat build`)
cd web && npm install && npx vite build
MARKET_ADDRESS=0xc5a26D0AC645c71174d0dCbF1195ff8d9c2f0a2a PRICEBOOK_ADDRESS=0x2069800F1AE20E4cba1f06cb7b6d168067fA76b8 \
  START_BLOCK=149363070 node server.mjs   # http://127.0.0.1:5058
```

The page needs a browser wallet with a little test BNB to post or unlock ([faucet](https://www.bnbchain.org/en/testnet-faucet)), or a test wallet made in the page: set `FAUCET_KEY_FILE` (a file with a testnet key, read by name `FAUCET_KEY_NAME`) and the site funds each one from it. Without either it is read-only, and every call page's check panel still works.

## Known limitations

- Calls and payments are on testnet with test BNB; only the trade button uses real BNB, on mainnet.
- Prices are relayed (trusted relay, checkable against mainnet), twice per call: after the post and after the end.
- A call is judged on the price at the end only, not on whether the target was reached before.
- Encrypting a call takes 10 to 40 seconds in the browser; reading one about 8 seconds; a result comes a few minutes after the end.
- A call stuck in "Settling" has no timeout yet (see _Misuse risks_).
- Some early tokens left their curve without burned PancakeSwap V2 liquidity. Apart from the three with a fixed pool (TST, mubarak, Broccoli), they are not priced, and the site says so before you post. The liquidity of those three pools is not locked: if its owners take it out, calls on that token are void and refunded.
- An OpenFour token that has left its curve is priced only if Four.meme moved it to PancakeSwap V2. For one that moved elsewhere (PancakeSwap Infinity, Lista, Likwid), calls are void and refunded.

## Files

| File                                                   | Role                                                                                                                                                                                                                                                      |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts/SealedCalls.sol`                            | The market: names, post, buy, settle, finalize, refund, reveal, void, withdraw                                                                                                                                                                            |
| `contracts/feeds/PriceBook.sol`                        | Relayed price rounds per token, each with its mainnet block                                                                                                                                                                                               |
| `test/SealedCalls.ts`, `contracts/test/Recipients.sol` | Tests, with a hostile recipient                                                                                                                                                                                                                           |
| `scripts/relay.mjs`, `scripts/fourmeme-price.mjs`      | Price relay from mainnet (Four.meme helper, OpenFour Tools, PancakeSwap V2)                                                                                                                                                                               |
| `scripts/keeper.mjs`                                   | Settles, finalizes, refunds                                                                                                                                                                                                                               |
| `scripts/state.mjs`                                    | State files that survive a crash (whole file or none)                                                                                                                                                                                                     |
| `scripts/mutation-check.mjs`                           | Removes each guard in turn and checks a test fails                                                                                                                                                                                                        |
| `ignition/`                                            | Deployment modules (PriceBook, SealedCalls) and the BNB Chain testnet deployment record                                                                                                                                                                   |
| `web/server.mjs`                                       | Demo server: in-memory index of calls, access grants and receipts; paged, sorted queries; link pages                                                                                                                                                      |
| `web/og.mjs`                                           | Link previews for shared calls (`/c/<id>`): page meta and a 1200x630 image; an open call's preview shows only what is public                                                                                                                              |
| `web/src/`                                             | Demo site (Vite, viem, `@fhevm/sdk`); `web/e2e/` its browser tests (`browser-e2e.cjs` with an injected wallet, `trial-e2e.cjs` with none: test wallet, unlock, reload). `DEMO_FAKE=600` fills the server with synthetic calls to check paging and ranking |

## License

MIT (see `LICENSE` and `NOTICE`). Built for the BNB Privacy Hackathon (Zama and Four.meme tracks), starting from Zama's [fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (BSD-3-Clause-Clear, kept in `docs/TEMPLATE_LICENSE`; its README is in `docs/TEMPLATE_README.md`).
