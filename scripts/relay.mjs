// Price relay: copies Four.meme token prices from BNB Chain mainnet into RelayFeed contracts on BNB Chain testnet,
// where the Zama protocol runs. This is the one trusted part of Sealed Calls; it is kept small and checkable:
// - prices are pushed on a fixed schedule (every PUSH_EVERY_S for each token with a running call), never on demand,
//   so the relayer does not pick the moment that decides a call;
// - every round records the mainnet block it was read at, so anyone can re-read that block and compare.
// It also creates feeds: anyone calls FeedRegistry.requestFeed(token); the relay checks on mainnet that the token is a
// Four.meme token and creates its feed.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { createPublicClient, http, parseAbi, parseAbiItem } from "viem"
import { bsc } from "viem/chains"
import { MARKET, REGISTRY, marketAbi, registryAbi, feedAbi, publicClient, walletFor, accountFor, send } from "./lib.mjs"

const MAINNET_RPC = process.env.MAINNET_RPC || "https://bsc-rpc.publicnode.com"
const PUSH_EVERY_S = Number(process.env.PUSH_EVERY_S || 300)
const LOOP_MS = Number(process.env.RELAY_LOOP_MS || 30_000)
const START_BLOCK = BigInt(process.env.START_BLOCK || 0)
const MAX_ROUND_DELAY = 7200n
const STATE = new URL(`./relay-state-${REGISTRY.toLowerCase()}.json`, import.meta.url)

const HELPER3 = "0xF251F83e40a78868FcfA3FA4599Dad6494E46034"
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c"
const PANCAKE_V2_FACTORY = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73"
const PANCAKE_V3_FACTORY = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865"
const helperAbi = parseAbi([
  "function getTokenInfo(address token) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)"
])
const v2Factory = parseAbi(["function getPair(address, address) view returns (address)"])
const erc20 = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"])
const v2Pair = parseAbi(["function getReserves() view returns (uint112, uint112, uint32)", "function token0() view returns (address)"])
const v3Factory = parseAbi(["function getPool(address, address, uint24) view returns (address)"])
const v3Pool = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint32, bool)", "function token0() view returns (address)"])
const requestedEvent = parseAbiItem("event FeedRequested(address indexed token, address indexed by)")

const mainnet = createPublicClient({ chain: bsc, transport: http(MAINNET_RPC, { timeout: 20_000 }) })
const relayer = accountFor("RELAYER")
const wallet = walletFor(relayer)
const log = (...a) => console.log(new Date().toISOString(), ...a)
const ZERO = "0x0000000000000000000000000000000000000000"

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE)) : { cursor: String(START_BLOCK), rejected: {}, pools: {} }
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1))

// ---------------------------------------------------------------- mainnet price

const decimalsCache = new Map()
async function decimalsOf(token) {
  if (!decimalsCache.has(token)) decimalsCache.set(token, Number(await mainnet.readContract({ address: token, abi: erc20, functionName: "decimals" })))
  return decimalsCache.get(token)
}

// The deepest PancakeSwap pool of the token against its quote, once it has left the bonding curve.
async function deepestPool(token, quote, blockNumber) {
  const cached = state.pools[token.toLowerCase()]
  if (cached) return cached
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
  state.pools[token.toLowerCase()] = { kind: best.kind, address: best.address }
  save()
  return state.pools[token.toLowerCase()]
}

// Price of one whole token in its quote currency (BNB for BNB-quoted tokens), as an 18-decimal integer.
async function mainnetPrice(token, blockNumber) {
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

// ---------------------------------------------------------------- feeds

async function handleRequests() {
  const head = await publicClient.getBlockNumber()
  let from = BigInt(state.cursor)
  while (from <= head) {
    const to = from + 4999n > head ? head : from + 4999n
    const logs = await publicClient.getLogs({ address: REGISTRY, event: requestedEvent, fromBlock: from, toBlock: to })
    for (const l of logs) {
      const token = l.args.token
      const exists = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: "feedOf", args: [token] })
      if (exists !== ZERO || state.rejected[token.toLowerCase()]) continue
      try {
        const info = await mainnet.readContract({ address: HELPER3, abi: helperAbi, functionName: "getTokenInfo", args: [token] })
        // Four.meme's helper returns version 0 and no price for tokens it did not launch.
        if (info[0] === 0n || info[3] === 0n) throw new Error("not a Four.meme token")
        await mainnetPrice(token) // must be priceable now
        const symbol = (await mainnet.readContract({ address: token, abi: erc20, functionName: "symbol" })).slice(0, 32)
        const r = await send(wallet, { address: REGISTRY, abi: registryAbi, functionName: "createFeed", args: [token, symbol] })
        log("feed created for", token, symbol, r.hash)
      } catch (e) {
        state.rejected[token.toLowerCase()] = String(e.shortMessage || e.message).split("\n")[0].slice(0, 160)
        log("feed request rejected", token, state.rejected[token.toLowerCase()])
      }
    }
    from = to + 1n
    state.cursor = String(from)
  }
  save()
}

async function activeFeeds() {
  const now = BigInt(Math.floor(Date.now() / 1000))
  const feedCount = Number(await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: "feedCount" }))
  const feeds = feedCount
    ? await publicClient.multicall({ contracts: [...Array(feedCount).keys()].map((i) => ({ address: REGISTRY, abi: registryAbi, functionName: "feeds", args: [BigInt(i)] })), allowFailure: false })
    : []
  const active = new Set()
  const count = Number(await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "callCount" }))
  for (let k = 0; k < count; k += 200) {
    const ids = [...Array(Math.min(200, count - k)).keys()].map((i) => BigInt(k + i))
    const calls = await publicClient.multicall({ contracts: ids.map((id) => ({ address: MARKET, abi: marketAbi, functionName: "getCall", args: [id] })), allowFailure: false })
    for (const c of calls) if (c.status === 0 && now <= c.expiry + MAX_ROUND_DELAY) active.add(c.feed.toLowerCase())
  }
  return feeds.map((f) => ({ feed: f, active: active.has(f.toLowerCase()) }))
}

async function pushDue() {
  const now = Math.floor(Date.now() / 1000)
  for (const { feed, active } of await activeFeeds()) {
    const latest = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "latestRound" })
    let age = Infinity
    if (latest > 0n) age = now - Number((await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" }))[3])
    // Running calls: a round every PUSH_EVERY_S. Others: keep the page's price at most an hour old.
    const due = active ? age >= PUSH_EVERY_S : age >= 3600
    if (!due) continue
    const token = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "token" })
    try {
      const block = await mainnet.getBlockNumber()
      const price = await mainnetPrice(token, block)
      if (price <= 0n) throw new Error("price is zero")
      const r = await send(wallet, { address: feed, abi: feedAbi, functionName: "push", args: [price, block] })
      log("pushed", token, String(price), "mainnet block", String(block), r.hash)
    } catch (e) {
      log("push failed", token, String(e.shortMessage || e.message).split("\n")[0].slice(0, 160))
    }
  }
}

const once = process.argv.includes("--once")
do {
  try {
    await handleRequests()
    await pushDue()
  } catch (e) {
    log("loop error:", String(e.shortMessage || e.message).split("\n")[0].slice(0, 200))
  }
  if (!once) await new Promise((r) => setTimeout(r, LOOP_MS))
} while (!once)
process.exit(0)
