// Reading a Four.meme token's price on BNB Chain mainnet. Shared by the price relay (which writes it on-chain) and
// the website (which only shows it). Prices are in the token's quote currency (BNB for most tokens, USDT for some),
// one whole token, as an 18-decimal integer.
// Two kinds of Four.meme token: classic ones (launched through TokenManager2, known to Four.meme's Helper3) and
// OpenFour ones (launched through OpenFour Core; Helper3 does not know them). Both are read from Four.meme's own
// contracts: Helper3 for classic tokens, OpenFour Tools for OpenFour tokens on their curve, and the deepest
// PancakeSwap V2/V3 pool once a token has left its curve.
import { parseAbi } from "viem"

export const HELPER3 = "0xF251F83e40a78868FcfA3FA4599Dad6494E46034"
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c"
const PANCAKE_V2_FACTORY = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73"
const PANCAKE_V3_FACTORY = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865"
export const ZERO = "0x0000000000000000000000000000000000000000"
export const helperAbi = parseAbi([
  "function getTokenInfo(address token) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)"
])
export const erc20 = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"])
const v2Factory = parseAbi(["function getPair(address, address) view returns (address)"])
const v2Pair = parseAbi(["function getReserves() view returns (uint112, uint112, uint32)", "function token0() view returns (address)"])
const v3Factory = parseAbi(["function getPool(address, address, uint24) view returns (address)"])
const v3Pool = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint32, bool)", "function token0() view returns (address)"])

/** Four.meme's helper returns version 0 and no price for tokens it did not launch (including OpenFour tokens). */
export const isFourMeme = (info) => info[0] > 0n && info[3] > 0n

// OpenFour: the registry names the current Core and Tools contracts (docs: github.com/four-meme-community/openfour-docs).
export const OPENFOUR_REGISTRY = "0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94"
const registryAbi = parseAbi(["function openFourCore() view returns (address)", "function openFourTool() view returns (address)"])
export const openFourCoreAbi = parseAbi([
  "function tokens(address) view returns (uint32 version, address creator, uint256 presetId, address token, string name, string symbol, uint256 maxSupply, uint256 saleAmount, uint256 raiseAmount, address quoteAsset, address vault, address curveModule, address tradeModule, address migrateModule, address tokenModule, address customData, uint256 createBlock, bool exists, bool paused, bool antiSniperEnabled)"
])
const vaultAbi = parseAbi(["function phase() view returns (uint8)"])
const toolsAbi = parseAbi([
  "function getCurveLiquiditySnapshot(address) view returns ((bool available, uint256 initialQuoteLiquidity, uint256 initialTokenLiquidity, uint256 currentQuoteLiquidity, uint256 currentTokenLiquidity, uint256 remainingForSale, uint256 totalRaised, uint256 lastPrice))"
])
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
 * { kind: "openfour", cfg, phase } for an OpenFour token, or { kind: null } for anything else.
 */
export async function launchKind(mainnet, token, blockNumber) {
  const info = await mainnet.readContract({ address: HELPER3, abi: helperAbi, functionName: "getTokenInfo", args: [token], blockNumber })
  if (isFourMeme(info)) return { kind: "classic", info }
  const { core } = await openFour(mainnet)
  const cfg = await mainnet.readContract({ address: core, abi: openFourCoreAbi, functionName: "tokens", args: [token], blockNumber }).catch(() => null)
  if (!cfg || !cfg[17]) return { kind: null }
  const phase = Number(await mainnet.readContract({ address: cfg[10], abi: vaultAbi, functionName: "phase", blockNumber }))
  return { kind: "openfour", cfg, phase }
}

/**
 * @param mainnet viem public client on BNB Chain mainnet
 * @param pools   Map-like cache (get/set) of the chosen PancakeSwap pool per token, kept by the caller
 */
export function priceReader(mainnet, pools = new Map()) {
  const decimals = new Map()
  async function decimalsOf(token) {
    if (!decimals.has(token)) decimals.set(token, Number(await mainnet.readContract({ address: token, abi: erc20, functionName: "decimals" })))
    return decimals.get(token)
  }

  // The deepest PancakeSwap pool of the token against its quote, once it has left the bonding curve.
  async function deepestPool(token, quote, blockNumber) {
    const key = token.toLowerCase()
    if (pools.get(key)) return pools.get(key)
    const candidates = []
    const pair = await mainnet.readContract({ address: PANCAKE_V2_FACTORY, abi: v2Factory, functionName: "getPair", args: [token, quote], blockNumber })
    if (pair !== ZERO) candidates.push({ kind: "v2", address: pair })
    for (const fee of [100, 500, 2500, 10000]) {
      const pool = await mainnet.readContract({ address: PANCAKE_V3_FACTORY, abi: v3Factory, functionName: "getPool", args: [token, quote, fee], blockNumber })
      if (pool !== ZERO) candidates.push({ kind: "v3", address: pool })
    }
    let best = null
    for (const p of candidates) {
      const depth = await mainnet.readContract({ address: quote, abi: erc20, functionName: "balanceOf", args: [p.address], blockNumber })
      if (!best || depth > best.depth) best = { ...p, depth }
    }
    if (!best) return null
    pools.set(key, { kind: best.kind, address: best.address })
    return pools.get(key)
  }

  async function poolPrice(token, quote, blockNumber) {
    const pool = await deepestPool(token, quote, blockNumber)
    if (!pool) throw new Error("left its curve but no PancakeSwap V2/V3 pool found")
    const [td, qd] = [await decimalsOf(token), await decimalsOf(quote)]
    if (pool.kind === "v2") {
      const [r0, r1] = await mainnet.readContract({ address: pool.address, abi: v2Pair, functionName: "getReserves", blockNumber })
      const t0 = await mainnet.readContract({ address: pool.address, abi: v2Pair, functionName: "token0", blockNumber })
      const [rt, rq] = t0.toLowerCase() === token.toLowerCase() ? [r0, r1] : [r1, r0]
      return (rq * 10n ** BigInt(18 + td - qd)) / rt
    }
    const [slot0, t0] = await Promise.all([
      mainnet.readContract({ address: pool.address, abi: v3Pool, functionName: "slot0", blockNumber }),
      mainnet.readContract({ address: pool.address, abi: v3Pool, functionName: "token0", blockNumber })
    ])
    const sq = slot0[0]
    const Q192 = 2n ** 192n
    // sqrtPriceX96^2 / 2^192 = token1 per token0 (raw units).
    if (t0.toLowerCase() === token.toLowerCase()) return (sq * sq * 10n ** BigInt(18 + td - qd)) / Q192
    return (Q192 * 10n ** BigInt(18 + td - qd)) / (sq * sq)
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
      if (phase === OPENFOUR_PHASE.MIGRATED) return poolPrice(token, cfg[9], blockNumber)
      throw new Error(`OpenFour token not tradable (phase ${phase})`)
    }
    if (launch.kind !== "classic") throw new Error("not a Four.meme token")
    const info = launch.info
    const quote = info[2] === ZERO ? WBNB : info[2]
    if (!info[11]) {
      // Still on the bonding curve: lastPrice is quote per token, scaled to the quote's decimals.
      const qd = info[2] === ZERO ? 18 : await decimalsOf(quote)
      return (info[3] * 10n ** 18n) / 10n ** BigInt(qd)
    }
    return poolPrice(token, quote, blockNumber)
  }
}
