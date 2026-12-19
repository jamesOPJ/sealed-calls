# Sealed Calls

**Pay for a trading call only if it is right.**

Callers post encrypted trading calls on BNB Chain. Buyers pay to read them. At expiry the contract checks each call against Chainlink **without decrypting it**, using Zama FHE. Wrong call: every buyer gets their money back and the caller's bond is burned. The call itself is never made public, before or after.

Live demo (BSC testnet): https://sealed-calls.kubrai.xyz

| Contract (BSC testnet) | Address |
|---|---|
| SealedCalls | [`0x9E81A4f199f8504e00BEc613cdeCdA1bE9692D9E`](https://testnet.bscscan.com/address/0x9E81A4f199f8504e00BEc613cdeCdA1bE9692D9E) |
| TestUSDC (faucet: 100 a day) | [`0x4c1FA559a7C5855Dbc07c0e2f955d0Ec69902a01`](https://testnet.bscscan.com/address/0x4c1FA559a7C5855Dbc07c0e2f955d0Ec69902a01) |

Source code of both contracts is verified on [Sourcify](https://sourcify.dev/server/repo-ui/97/0x9E81A4f199f8504e00BEc613cdeCdA1bE9692D9E), so anyone can check that the deployed bytecode is this code.

## The problem

Paid trading calls are sold in Telegram and Discord groups. The track records are screenshots, losing calls get deleted, and buyers pay up front whether the call works or not. The obvious fix, posting every call publicly so the record can be checked, destroys the product: a call everyone can read is worth nothing to the people who paid for it.

So a caller has to keep the call secret and prove the record at the same time. That needs a contract that can judge a call it cannot read.

## How it works

1. **Post.** The caller picks an asset (BNB, BTC or ETH against USD), a direction and a minimum move, an expiry and a price. Direction and move are encrypted in the browser with Zama's FHE library, with one input proof. The contract raises a move under 1% to 1% inside the encryption (`FHE.max`), so trivial calls cannot pad a record, and takes a bond of max(price, 1 tUSDC).
2. **Buy.** A buyer pays the price into escrow. In the same transaction the contract grants the buyer's address access to the two ciphertexts (`FHE.allow`). The buyer signs a permit and decrypts the call in the browser.
3. **Settle.** After expiry anyone can settle. They pass two Chainlink round ids, and the contract checks that they are exactly the first round after posting (entry) and the first round after expiry (exit). It computes the move in basis points in the clear and the result on the ciphertext:
   `right = select(up, moveBps <= upMove, moveBps <= downMove)`.
   Only this one bit is made publicly decryptable.
4. **Pay out.** The decrypted bit comes back with the Zama KMS signatures; `finalize` verifies them with `FHE.checkSignatures`.
   - Right: the caller gets the fees minus 10% plus the bond.
   - Wrong: every buyer can be refunded in full (anyone can trigger it), and the bond goes to the burn address. Nobody profits from a wrong call: not the buyers (that would make it a bet), not the platform (that would reward it for wrong calls).
   - No Chainlink round within 2 hours of posting or of expiry: the call is void, everyone is refunded and it does not count.

A keeper (`scripts/keeper.mjs`) does steps 3 and 4 and the refunds automatically; it only calls public functions, so anyone can run one.

### Rules that keep the record honest

| Rule | Stops |
|---|---|
| Every call counts, sold or not; the contract keeps the score (`recordOf`) | Showing only the winners |
| A bond on every call, burned when wrong | Spamming calls to find lucky streaks |
| Move under 1% raised to 1% under encryption | Padding the record with near-certain calls |
| One running call per caller per asset | Posting up and down at once and showing the winner |
| Entry price is the first Chainlink round *after* posting | Posting after the market moved but before the oracle did |
| The settlement rounds are checked on-chain to be the first after posting and expiry | Picking a convenient round |
| The site ranks callers by the 95% lower bound of the hit rate | Three lucky calls looking like a track record |

### Why FHE and not commit-reveal

- With commit-reveal the caller must reveal at expiry. The call becomes public and anyone can copy the record for free. Here settlement runs on the ciphertext and the call stays sealed.
- A caller cannot refuse to reveal a losing call, because there is no reveal step.
- Delivery is enforced: paying grants decryption rights in the same transaction. Nothing is sent off-chain, so there is nothing to dispute.

### What is public, what is not

| Data | Who can read it |
|---|---|
| Direction and minimum move | The caller and each address that paid. Nobody else, also after settlement. |
| Right or wrong | Everyone, after settlement |
| Caller, asset, price, bond, expiry, buyer addresses, the two Chainlink prices | Everyone |

## Tested

- **Contract tests**: 11 tests on Hardhat with the FHEVM mock (`npx hardhat test`), covering: only the caller and paying buyers can decrypt; the 1% floor; right, wrong and down calls; payouts, refunds and the burn; rejection of a settlement round that is not the first after expiry; rejection of a forged result; void on a stale or missing price; one running call per asset; bad parameters; an input proof bound to the caller.
- **The tests catch what they claim**: each of six guards was removed in turn (buyer access grant, round check, KMS signature check, the 1% floor, the one-call rule, the stale-price check), and each time exactly the matching test failed.
- **On BSC testnet**, through Zama's relayer and KMS:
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

# keeper: settles, finalizes and refunds (any funded testnet key)
KEEPER_KEY_FILE=path/to/keeper.env node scripts/keeper.mjs   # file contains PRIVATE_KEY=0x...

# web demo
cd web && npm install && npx vite build && node server.mjs   # http://127.0.0.1:5058
```

The web page needs a browser wallet on BSC testnet with a little tBNB for gas ([faucet](https://www.bnbchain.org/en/testnet-faucet)); test USDC comes from the button on the page. Without a wallet the page is read-only.

## Limits

- Testnet only. Test USDC has no value, and Chainlink's BSC testnet prices are not market prices.
- A buyer can pass a decrypted call on. The contract stops free riding on-chain, not screenshots.
- Right or wrong is public, so together with the two public prices it hints at the direction of a settled call.
- A call is judged on the price at expiry, not on whether the target was touched before.
- Encrypting a call takes 10 to 40 seconds in the browser, decrypting about 5 seconds, settlement two transactions after the next Chainlink round.
- A caller can open several addresses; each one has its own public record, and each call on each of them costs a bond.

## Files

| File | Role |
|---|---|
| `contracts/SealedCalls.sol` | The market: post, buy, settle, finalize, refund, void |
| `contracts/TestUSDC.sol` | Test token with a daily faucet |
| `test/SealedCalls.ts`, `contracts/test/MockAggregator.sol` | Tests with a Chainlink stand-in |
| `ignition/` | Deployment module and the BSC testnet deployment record |
| `scripts/keeper.mjs` | Settlement keeper |
| `scripts/live-post.mjs`, `scripts/live-decrypt.mjs` | Command-line post, buy and decrypt on testnet |
| `web/` | Demo site (Vite, viem, `@fhevm/sdk`) and its browser test |

Built for the BNB Privacy Hackathon (Zama track), on Zama's [fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (its README: [docs/TEMPLATE_README.md](docs/TEMPLATE_README.md)).
