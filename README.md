# Sealed Calls

**Follow trading calls. Pay only when they are right.**

Callers post encrypted trading calls on BNB Chain. Buyers pay a small BNB price to read them. While a call runs, the contract checks Chainlink prices against it **without decrypting it**, using Zama FHE. If the price never reaches the target, every buyer gets their BNB back and the caller's bond is burned. The call stays sealed for exactly as long as it is worth paying for: when it settles, the contract publishes it, so anyone can check the verdict and judge the caller's record.

Live demo (BSC testnet): https://sealed-calls.kubrai.xyz

| Contract (BSC testnet) | Address |
|---|---|
| SealedCalls | [`0x9E3A57e019Fbe942973BA47EE469a795e20f6aD5`](https://testnet.bscscan.com/address/0x9E3A57e019Fbe942973BA47EE469a795e20f6aD5) |

The source is verified on [Sourcify](https://sourcify.dev/server/repo-ui/97/0x9E3A57e019Fbe942973BA47EE469a795e20f6aD5) (exact match), so anyone can check that the deployed bytecode is this code. Earlier versions, kept for their on-chain history: [`0x9E81…2D9E`](https://testnet.bscscan.com/address/0x9E81A4f199f8504e00BEc613cdeCdA1bE9692D9E) (test USDC, judged at expiry only) and [`0x06C3…339B`](https://testnet.bscscan.com/address/0x06C31a98DA530d251AD3C1325179754EEB46339B) (BNB and touch, calls never published).

## The problem

Paid trading calls are sold in Telegram and Discord groups. The track records are screenshots, losing calls get deleted, and buyers pay up front whether the call works or not. The obvious fix, posting every call publicly so the record can be checked, destroys the product: a call everyone can read is worth nothing to the people who paid for it.

So a caller has to keep the call secret and prove the record at the same time. That needs a contract that can judge a call it cannot read.

## How it works

1. **Post.** The caller picks an asset (BNB, BTC or ETH against USD), a direction and a minimum move, an end time and a price in BNB. Direction and move are encrypted in the browser with Zama's FHE library, with one input proof. The contract raises a move under 1% to 1% inside the encryption (`FHE.max`), so trivial calls cannot pad a record, and takes a bond in BNB: max(price, 0.002 tBNB). Callers can set a unique display name (`setName`) that buyers see next to their record.
2. **Buy.** A buyer pays the price in BNB. In the same transaction the contract grants the buyer's address access to the two ciphertexts (`FHE.allow`). The buyer signs a free permit and decrypts the call in the browser.
3. **Touch.** While the call runs, anyone can submit a Chainlink round from its window (after the start round, up to the end) that is a new high or a new low since the start (`touch`). The contract computes on the ciphertext whether that price reached the target, `select(up, moveBps <= upMove, moveBps <= downMove)`, and ORs the encrypted result into the call. Nobody learns it yet. The keeper submits every new high and every new low, so submissions say nothing about the direction.
4. **Settle.** One hour after the end (so late rounds from the window can still be submitted), anyone can settle with the first Chainlink round after posting (start) and the first round after the end. The contract checks both are exactly those rounds, computes `right = touched OR reached at the first round after the end`, and makes that bit and the call itself (direction and move) publicly decryptable.
5. **Pay out and publish.** The decrypted result and call come back with the Zama KMS signatures; `finalize` verifies all three values with one `FHE.checkSignatures` and stores the call in the clear (`revealed`, `revealedUp`, `revealedMoveBps`). A proof for the result alone is refused, so a call cannot settle without being published.
   - Right: the caller gets the bond back plus what buyers paid, minus 10%.
   - Wrong: every buyer can be refunded in full (anyone can trigger it), and the bond goes to the burn address. Nobody profits from a wrong call: not the buyers (that would make it a bet), not the platform (that would reward it for wrong calls).
   - No Chainlink round within 2 hours of posting or of the end: the call is void, everyone is refunded and it does not count. Its content is published too (`reveal`).
   - Payments are pushed with a gas cap. A contract that rejects BNB (or burns gas) cannot block settlement or anyone else's refund: its payment waits in `owed` for `withdraw()`.

Only the extremes matter: an up call reaches its target exactly when the highest price in the window does. Any round above the current high is accepted until the grace hour ends, so the true high can always be submitted, even late, and nobody can erase a touch that already happened.

A keeper (`scripts/keeper.mjs`) does steps 3 to 5 and the refunds automatically; it only calls public functions, so anyone can run one.

### Rules that keep the record honest

| Rule | Stops |
|---|---|
| Every call counts, sold or not; the contract keeps the score (`recordOf`) | Showing only the winners |
| A bond on every call, burned when wrong | Spamming calls to find lucky streaks |
| Move under 1% raised to 1% under encryption | Padding the record with near-certain calls |
| One running call per caller per asset | Posting up and down at once and showing the winner |
| Start price is the first Chainlink round *after* posting | Posting after the market moved but before the oracle did |
| Touches only accept real rounds from the call's own window, and only new highs or lows | "Proving" a touch with a price from before the call, or spamming touches |
| The settlement rounds are checked on-chain to be the first after posting and after the end | Picking a convenient round |
| The site ranks callers by the 95% lower bound of the hit rate | Three lucky calls looking like a track record |

### Why FHE and not commit-reveal

- With commit-reveal, the caller has to come back and reveal. A caller with a losing call simply does not, and buyers have to be sent the call off-chain while it runs. Here the caller never has to do anything after posting: the contract judges the ciphertext and publishes the call itself.
- While the call runs, it is readable only by the wallets that paid, enforced by the access list on the ciphertext, not by anyone's promise. Paying and getting access happen in one transaction; there is nothing to dispute.
- The verdict is checked on encrypted data during the call, and can be checked by anyone on the published data afterwards.

### What is public, what is not

| Data | Who can read it |
|---|---|
| Direction and minimum move | While the call runs: the caller and each address that paid. Once it settles: everyone. |
| Right or wrong | Everyone, after settlement |
| Caller, name, asset, price, bond, end time, buyer addresses, the start, high, low and end prices | Everyone |

## Tested

- **Contract tests**: 22 tests on Hardhat with the FHEVM mock (`npx hardhat test`), covering: only the caller and paying buyers can decrypt; the 1% floor; exact bond and price amounts; right, wrong and down calls; touch counts (a target reached before the end counts even if the price fell back; a later touch cannot erase it); touches only from the window and only new extremes; payouts, refunds and the burn; a hostile caller or buyer contract cannot block settlement or refunds and settling stays under 500k gas; rejection of a settlement round that is not the first after the end; rejection of a forged result or of a result proof that leaves the call out; the call published at settlement, and a void call published once; void on a stale or missing start or end price; unique names; one running call per asset; bad parameters; an input proof bound to the caller.
- **The tests catch what they claim**: on the deployed contract's source, 28 guards were removed one at a time (among them: the buyer access grant, the first-round checks, the KMS signature checks, publishing at settlement and for void calls, the 1% floor, the one-call rule, the stale start and end price checks, the exact amounts, the gas cap and held payments, single refunds, name uniqueness, the touch window, the grace period, keeping an earlier touch), and each time a matching test failed.
- **On BSC testnet**, previous contract (`0x06C3…`), from the web page in headless Chrome with a test wallet (`web/e2e/browser-e2e.cjs`): set names ([`0x8bb2…3041`](https://testnet.bscscan.com/tx/0x8bb2ca16752ff0e606dd7aac2e2e0965d9196e847c50c7584ae6ff622ebe3041), [`0x4d0d…c79f`](https://testnet.bscscan.com/tx/0x4d0d038eb72259c72f567fc4ce79ef5c2690dab4d880aab4eda32414c44ac79f)); encrypt in the browser (14.7 to 18.1 s) and post three calls ([`0xdfd9…01d2`](https://testnet.bscscan.com/tx/0xdfd99fe33eba8de71e8afc72ef04b2e3c8c84c43a675d829cdd8f93e4f5701d2), [`0x6950…5e74`](https://testnet.bscscan.com/tx/0x69507fcc568d738b40d3338dec6a07b5537ded5160022b865d7083d1ab8c5e74), [`0x2cef…e07d`](https://testnet.bscscan.com/tx/0x2ceffecbcb2c4b325d52ec7f68f9341f7f3cf4e09043d70b4312a07fccefe07d)); another wallet pays and decrypts ([`0xe0a6…7b90`](https://testnet.bscscan.com/tx/0xe0a61cb9276312c3532f522695b3e03ad4eaa4ea43cb5e3ec3cf094de7117b90), [`0xbc23…9030`](https://testnet.bscscan.com/tx/0xbc23ad3b2110af7bcf18fc8a3c0c0755162ad7be7b74c13e515b16d12cb49030)).
- **On BSC testnet**, earlier version (settled at expiry, test USDC), through Zama's relayer and KMS:
  - post an encrypted call: [`0xd688…9dac`](https://testnet.bscscan.com/tx/0xd68848577f44addcca2c134cc61dcf9e6f2c0954ab835cedd9fc05706c9c9dac); a buyer pays: [`0xee8f…677b`](https://testnet.bscscan.com/tx/0xee8f1aec52fbd7e91dbe2361cc099ceee0baf9e1076d7f13fe2e33afae01677b) and decrypts it; a fresh address is refused: `User 0x… is not authorized to decrypt handle …`
  - the same call settled by the keeper: Chainlink BNB/USD went from 440.60 to 442.41 (+0.41%), the call needed +1.50%, so the encrypted comparison returned *wrong* ([settle `0x330b…079e`](https://testnet.bscscan.com/tx/0x330bb6372096eeecdda90619934bc91bce1dbe9c7ebb67eecf6c8788c812079e), [finalize with KMS signatures `0x2335…f036`](https://testnet.bscscan.com/tx/0x2335e31d531f443668a6c7be5f7c83e74a24f07f1fdff02f6d72f2ae078af036)); the buyer got the 2 tUSDC back ([refund `0x36f8…6a2f`](https://testnet.bscscan.com/tx/0x36f8a96866f755689be2190f755699241459e9a4e5a7981c67a06997c6346a2f)), the 2 tUSDC bond went to the burn address, and the caller's record became 0 right, 1 wrong. Gas: settle 293k, finalize 422k.
  - from the web page in a real browser: encrypt (20.6 s) and post [`0xb5c0…396a`](https://testnet.bscscan.com/tx/0xb5c0e6cadcb907691997fbbfc39925f1b6677583b4413e5f64f8b2ee1243396a), buy with another wallet [`0xbe6d…f1f0`](https://testnet.bscscan.com/tx/0xbe6dd1dfa12c8d5ec1c396d00009123839c57799516bd38eea2ceef862d1f1f0), decrypt (`web/e2e/browser-e2e.cjs`)

## Run it

Needs Node.js 22.

```bash
npm install
npx hardhat test                       # contract tests on the FHEVM mock

# deploy to BSC testnet
npx hardhat keystore set BSC_TESTNET_RPC_URL       # or export them as environment variables
npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY
npx hardhat ignition deploy --network bscTestnet ignition/modules/SealedCalls.ts

# keeper: touches, settles, finalizes and refunds (any funded testnet key)
KEEPER_KEY_FILE=path/to/keeper.env START_BLOCK=<deploy block> node scripts/keeper.mjs   # file contains PRIVATE_KEY=0x...

# web demo (needs the compiled artifacts from `npx hardhat build`)
cd web && npm install && npx vite build
MARKET_ADDRESS=0x9E3A57e019Fbe942973BA47EE469a795e20f6aD5 START_BLOCK=149326640 node server.mjs   # http://127.0.0.1:5058
```

The web page needs a browser wallet on BSC testnet with a little tBNB ([faucet](https://www.bnbchain.org/en/testnet-faucet)). Without a wallet the page is read-only.

## Limits

- Testnet only. Test BNB has no value, and Chainlink's BSC testnet prices are not market prices. Zama runs on BNB Chain testnet only for now.
- A buyer can pass a decrypted call on. The contract stops free riding on-chain, not screenshots.
- A caller who submits touches from their own address reveals the direction; leave it to the keeper, which submits both sides.
- Touches see Chainlink updates, not every trade: a spike between two updates does not count.
- If Chainlink changes phase exactly at the first round after posting or after the end, the check that it is the *first* round is skipped (the previous round lives in another phase). Very rare.
- Encrypting a call takes 10 to 40 seconds in the browser, decrypting about 5 seconds; the result comes about an hour after the end.
- A caller can open several addresses; each one has its own public record, and each call on each of them costs a bond.

## Files

| File | Role |
|---|---|
| `contracts/SealedCalls.sol` | The market: names, post, buy, touch, settle, finalize, refund, void, withdraw |
| `test/SealedCalls.ts`, `contracts/test/MockAggregator.sol`, `contracts/test/Recipients.sol` | Tests with a Chainlink stand-in and a hostile recipient |
| `ignition/` | Deployment module and the BSC testnet deployment record |
| `scripts/keeper.mjs` | Settlement keeper |
| `scripts/live-post.mjs`, `scripts/live-decrypt.mjs` | Command-line post, buy and decrypt on testnet |
| `web/` | Demo site (Vite, viem, `@fhevm/sdk`) and its browser test. The server keeps an in-memory index (calls, buyers, refunds and names from events, caller records, Chainlink rounds) and serves paged, sorted queries, so the page loads 24 calls at a time however many exist; `DEMO_FAKE=600` fills it with synthetic calls to check paging and ranking |

Built for the BNB Privacy Hackathon (Zama track), on Zama's [fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (its README: [docs/TEMPLATE_README.md](docs/TEMPLATE_README.md)).
