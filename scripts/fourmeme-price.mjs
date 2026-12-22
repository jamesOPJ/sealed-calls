// Reading a Four.meme token's price on BNB Chain mainnet. Shared by the price relay (which writes it on-chain) and
// the website (which only shows it). Prices are in the token's quote currency (BNB for most tokens, USDT for some),
// one whole token, as an 18-decimal integer.
// Two kinds of Four.meme token: classic ones (launched through TokenManager2, known to Four.meme's Helper3) and
// OpenFour ones (launched through OpenFour Core; Helper3 does not know them). Both are read from Four.meme's own
// contracts: Helper3 for classic tokens, OpenFour Tools for OpenFour tokens on their curve, and the PancakeSwap V2 pair
// that Four.meme moves the liquidity to once a token has left its curve.
import { parseAbi } from "viem"

export const HELPER3 = "0xF251F83e40a78868FcfA3FA4599Dad6494E46034"
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c"
const PANCAKE_V2_FACTORY = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73"
export const ZERO = "0x0000000000000000000000000000000000000000"
const DEAD = "0x000000000000000000000000000000000000dEaD"
/** A Four.meme token that will not get a price: its liquidity is not where it can be read safely. */
export class Unpriced extends Error {}
export const helperAbi = parseAbi([
  "function getTokenInfo(address token) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)"
])
export const erc20 = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"])
const v2Factory = parseAbi(["function getPair(address, address) view returns (address)"])
const v3Pool = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint32, bool)", "function liquidity() view returns (uint128)", "function token0() view returns (address)"])
const v2Pair = parseAbi(["function getReserves() view returns (uint112, uint112, uint32)", "function token0() view returns (address)"])

/** Four.meme's helper returns version 0 for tokens it did not launch (including OpenFour tokens). */
export const isFourMeme = (info) => info[0] > 0n

// OpenFour: the registry names the current Core and Tools contracts (docs: github.com/four-meme-community/openfour-docs).
export const OPENFOUR_REGISTRY = "0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94"
const registryAbi = parseAbi(["function openFourCore() view returns (address)", "function openFourTool() view returns (address)"])
export const openFourCoreAbi = parseAbi([
  "function tokens(address) view returns (uint32 version, address creator, uint256 presetId, address token, string name, string symbol, uint256 maxSupply, uint256 saleAmount, uint256 raiseAmount, address quoteAsset, address vault, address curveModule, address tradeModule, address migrateModule, address tokenModule, address customData, uint256 createBlock, bool exists, bool paused, bool antiSniperEnabled)"
])
const moduleAbi = parseAbi(["function descriptor() view returns (bytes8 tagId, string tag, string version)"])
const vaultAbi = parseAbi(["function phase() view returns (uint8)"])
const toolsAbi = parseAbi([
  "function getCurveLiquiditySnapshot(address) view returns ((bool available, uint256 initialQuoteLiquidity, uint256 initialTokenLiquidity, uint256 currentQuoteLiquidity, uint256 currentTokenLiquidity, uint256 remainingForSale, uint256 totalRaised, uint256 lastPrice))"
])

// Early Four.meme tokens whose liquidity is not in a burned PancakeSwap V2 pair. Each is priced from one PancakeSwap V3
// pool against WBNB, named here by hand: its main market, checked on 2026-12-22. Because the address is fixed, no other
// pool can take its place. The liquidity is not locked, so the pool counts only while there is enough at its price.
const NAMED_POOLS = {
  "0x86bb94ddd16efc8bc58e6b056e8df71d9e666429": "0x16969FA79651Bae11736F2f6576a86fE2726b42B", // TST, 1% fee
  "0x5c85d6c6825ab4032337f11ee92a72df936b46f6": "0x90A54475D512B8f3852351611c38faD30a513491", // mubarak, 0.25% fee
  "0x6d5ad1592ed9d6d1df9b93c793ab759573ed6714": "0xA5067360b13Fc7A2685Dc82dcD1bF2B4B8D7868B" // Broccoli, 1% fee
}
// Least liquidity in range, as the BNB side of a V2 pair of the same depth: moving the price 2% then costs about 0.5 BNB.
const NAMED_POOL_MIN = 50n * 10n ** 18n
// Vault phases: Created 0, Trading 1, MigratePending 2, Migrated 3, Terminal 4, SoldOut 5.
export const OPENFOUR_PHASE = { CREATED: 0, TRADING: 1, MIGRATE_PENDING: 2, MIGRATED: 3, TERMINAL: 4, SOLD_OUT: 5 }

let openFourAddresses = null // { core, tools, at }
async function openFour(mainnet) {
  if (!openFourAddresses || Date.now() - openFourAddresses.at > 3_600_000) {
    const [core, tools] = await Promise.all(["openFourCore", "openFourTool"].map((functionName) => mainnet.readContract({ address: OPENFOUR_REGISTRY, abi: registryAbi, functionName })))
    openFourAddresses = { core, tools, at: Date.now() }
  }
  return openFourAddresses
}

/**
 * What kind of token this is on mainnet: { kind: "classic", info } for a Four.meme TokenManager2 token,
 * { kind: "openfour", cfg, phase } for an OpenFour token, or { kind: null } for anything else. Null is an answer from
 * Four.meme's contracts; a failed read throws, so a node's error is never taken for "not a Four.meme token".
 */
export async function launchKind(mainnet, token, blockNumber) {
  const info = await mainnet.readContract({ address: HELPER3, abi: helperAbi, functionName: "getTokenInfo", args: [token], blockNumber })
  if (isFourMeme(info)) return { kind: "classic", info }
  const { core } = await openFour(mainnet)
  const cfg = await mainnet.readContract({ address: core, abi: openFourCoreAbi, functionName: "tokens", args: [token], blockNumber })
  if (!cfg[17]) return { kind: null }
  const phase = Number(await mainnet.readContract({ address: cfg[10], abi: vaultAbi, functionName: "phase", blockNumber }))
  return { kind: "openfour", cfg, phase }
}

/**
 * @param mainnet viem public client on BNB Chain mainnet
 */
export function priceReader(mainnet) {
  const decimals = new Map()
  async function decimalsOf(token) {
    if (!decimals.has(token)) decimals.set(token, Number(await mainnet.readContract({ address: token, abi: erc20, functionName: "decimals" })))
    return decimals.get(token)
  }

  // The price once a token has left its curve: the PancakeSwap V2 pair Four.meme moved its liquidity to. There is one V2
  // pair per token and quote, and its two sides always face each other at its price. Other pools (V3, V4) are not looked
  // at: their liquidity can be parked where it is never traded, which makes a pool with a made-up price look deep.
  // Four.meme burns the liquidity it adds, about sqrt(quote raised x tokens left for the pool). A pair with less than a
  // tenth of that burned is not the one Four.meme filled (some early tokens went elsewhere), and may be next to empty.
  // Burned liquidity never comes back, so nobody can push a good pair below the bar.
  async function pairPrice(token, quote, migrated, blockNumber) {
    const pair = await mainnet.readContract({ address: PANCAKE_V2_FACTORY, abi: v2Factory, functionName: "getPair", args: [token, quote], blockNumber })
    if (pair === ZERO) throw new Unpriced("Four.meme's PancakeSwap V2 pair does not exist")
    const burned = (await Promise.all([ZERO, DEAD].map((a) => mainnet.readContract({ address: pair, abi: erc20, functionName: "balanceOf", args: [a], blockNumber })))).reduce((x, y) => x + y)
    if (burned === 0n || burned * burned * 100n < migrated.raised * migrated.tokens) throw new Unpriced("its PancakeSwap V2 pair does not hold Four.meme's burned liquidity")
    const [[r0, r1], t0, td, qd] = await Promise.all([
      mainnet.readContract({ address: pair, abi: v2Pair, functionName: "getReserves", blockNumber }),
      mainnet.readContract({ address: pair, abi: v2Pair, functionName: "token0", blockNumber }),
      decimalsOf(token),
      decimalsOf(quote)
    ])
    const [rt, rq] = t0.toLowerCase() === token.toLowerCase() ? [r0, r1] : [r1, r0]
    if (rt === 0n || rq === 0n) throw new Error("its PancakeSwap V2 pair is empty")
    return (rq * 10n ** BigInt(18 + td - qd)) / rt
  }

  // Both sides have 18 decimals (Four.meme tokens and WBNB), so the ratio of raw units is the price.
  async function namedPoolPrice(token, pool, blockNumber) {
    const [slot0, liquidity, t0] = await Promise.all(["slot0", "liquidity", "token0"].map((functionName) => mainnet.readContract({ address: pool, abi: v3Pool, functionName, blockNumber })))
    const sqrt = slot0[0] // sqrt(token1 per token0) x 2^96
    if (sqrt === 0n) throw new Unpriced("its PancakeSwap pool is empty")
    const tokenIs0 = t0.toLowerCase() === token.toLowerCase()
    const bnbSide = tokenIs0 ? (liquidity * sqrt) / 2n ** 96n : (liquidity * 2n ** 96n) / sqrt
    if (bnbSide < NAMED_POOL_MIN) throw new Unpriced("its PancakeSwap pool has too little liquidity")
    return tokenIs0 ? (sqrt * sqrt * 10n ** 18n) / 2n ** 192n : (2n ** 192n * 10n ** 18n) / (sqrt * sqrt)
  }

  return async function mainnetPrice(token, blockNumber) {
    const launch = await launchKind(mainnet, token, blockNumber)
    if (launch.kind === "openfour") {
      const { cfg, phase } = launch
      if (cfg[18]) throw new Error("OpenFour token is paused")
      if (phase === OPENFOUR_PHASE.TRADING || phase === OPENFOUR_PHASE.SOLD_OUT) {
        // On its OpenFour curve: Tools' snapshot price, quote per whole token with 18 decimals.
        const { tools } = await openFour(mainnet)
        const snap = await mainnet.readContract({ address: tools, abi: toolsAbi, functionName: "getCurveLiquiditySnapshot", args: [token], blockNumber })
        if (!snap.available || snap.lastPrice === 0n) throw new Error("OpenFour curve has no price")
        // Already quote per whole token with 18 decimals (checked: equals currentQuoteLiquidity / currentTokenLiquidity).
        return snap.lastPrice
      }
      if (phase === OPENFOUR_PHASE.MIGRATED) {
        // The migrate module names where the liquidity went (tags: openfour-docs, integration guide, section 11). For any
        // other place than PancakeSwap V2, a V2 pair would be somebody else's.
        const [, tag] = await mainnet.readContract({ address: cfg[13], abi: moduleAbi, functionName: "descriptor", blockNumber })
        if (!/^module\.migrate\.(\w+_)?pcs_v2$/.test(tag)) throw new Unpriced(`it moved to ${tag}, not to PancakeSwap V2`)
        return pairPrice(token, cfg[9] === ZERO ? WBNB : cfg[9], { raised: cfg[8], tokens: cfg[6] - cfg[7] }, blockNumber)
      }
      throw new Error(`OpenFour token not tradable (phase ${phase})`)
    }
    if (launch.kind !== "classic") throw new Error("not a Four.meme token")
    const info = launch.info
    const quote = info[2] === ZERO ? WBNB : info[2]
    if (!info[11]) {
      // Still on the bonding curve: lastPrice is quote per token, scaled to the quote's decimals.
      const qd = info[2] === ZERO ? 18 : await decimalsOf(quote)
      if (info[3] === 0n) throw new Error("no price on the curve yet")
      return (info[3] * 10n ** 18n) / 10n ** BigInt(qd)
    }
    const named = NAMED_POOLS[token.toLowerCase()]
    if (named) return namedPoolPrice(token, named, blockNumber)
    return pairPrice(token, quote, { raised: info[10], tokens: info[8] / 4n }, blockNumber) // 80% sold, 20% to the pool
  }
}
