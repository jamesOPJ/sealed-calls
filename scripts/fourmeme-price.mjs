// Reading a Four.meme token's price on BNB Chain mainnet. Shared by the price relay (which writes it on-chain) and
// the website (which only shows it). Prices are in the token's quote currency (BNB for most tokens, USDT for some),
// one whole token, as an 18-decimal integer.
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

/** Four.meme's helper returns version 0 and no price for tokens it did not launch. */
export const isFourMeme = (info) => info[0] > 0n && info[3] > 0n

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

  return async function mainnetPrice(token, blockNumber) {
    const info = await mainnet.readContract({ address: HELPER3, abi: helperAbi, functionName: "getTokenInfo", args: [token], blockNumber })
    const quote = info[2] === ZERO ? WBNB : info[2]
    if (!info[11]) {
      // Still on the bonding curve: lastPrice is quote per token, scaled to the quote's decimals.
      const qd = info[2] === ZERO ? 18 : await decimalsOf(quote)
      return (info[3] * 10n ** 18n) / 10n ** BigInt(qd)
    }
    const pool = await deepestPool(token, quote, blockNumber)
    if (!pool) throw new Error("graduated but no PancakeSwap pool found")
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
}
