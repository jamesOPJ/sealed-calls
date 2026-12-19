// Price relay: copies Four.meme token prices from BNB Chain mainnet into RelayFeed contracts on BNB Chain testnet,
// where the Zama protocol runs. This is the one trusted part of Sealed Calls; it is kept small and checkable:
// - a call is judged on two prices only, the first round after it was posted and the first round after it ended,
//   so the relay pushes exactly then: within a loop (about 15 s) of a post and of an end, by a fixed rule;
// - every round records the mainnet block it was read at, so anyone can re-read that block and compare;
// - tokens without a running call cost nothing: no rounds are pushed for them.
// It also creates feeds: anyone calls FeedRegistry.requestFeed(token); the relay checks on mainnet that the token is
// a Four.meme token and creates its feed, within daily limits so the relayer cannot be drained by requests.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { createPublicClient, http, parseAbiItem } from "viem"
import { bsc } from "viem/chains"
import { MARKET, REGISTRY, marketAbi, registryAbi, feedAbi, publicClient, walletFor, accountFor, send } from "./lib.mjs"
import { priceReader, isFourMeme, HELPER3, helperAbi, erc20, ZERO } from "./fourmeme-price.mjs"

const MAINNET_RPC = process.env.MAINNET_RPC || "https://bsc-rpc.publicnode.com"
const LOOP_MS = Number(process.env.RELAY_LOOP_MS || 15_000)
const START_BLOCK = BigInt(process.env.START_BLOCK || 0)
const MAX_NEW_FEEDS_PER_DAY = Number(process.env.MAX_NEW_FEEDS_PER_DAY || 50)
const MAX_REQUESTS_PER_ADDRESS_PER_DAY = Number(process.env.MAX_REQUESTS_PER_ADDRESS_PER_DAY || 3)
const MAX_ROUND_DELAY = 7200n
const STATE = new URL(`./relay-state-${REGISTRY.toLowerCase()}.json`, import.meta.url)
const requestedEvent = parseAbiItem("event FeedRequested(address indexed token, address indexed by)")

const mainnet = createPublicClient({ chain: bsc, transport: http(MAINNET_RPC, { timeout: 20_000 }) })
const relayer = accountFor("RELAYER")
const wallet = walletFor(relayer)
const log = (...a) => console.log(new Date().toISOString(), ...a)

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE)) : {}
state.cursor ??= String(START_BLOCK)
state.rejected ??= {}
state.pools ??= {}
state.created ??= [] // [timestamp, requester] of feeds created, for the daily limits
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1))
const pools = { get: (k) => state.pools[k], set: (k, v) => ((state.pools[k] = v), save()) }
const mainnetPrice = priceReader(mainnet, pools)

// ---------------------------------------------------------------- feeds

async function handleRequests() {
  const head = await publicClient.getBlockNumber()
  let from = BigInt(state.cursor)
  while (from <= head) {
    const to = from + 4999n > head ? head : from + 4999n
    const logs = await publicClient.getLogs({ address: REGISTRY, event: requestedEvent, fromBlock: from, toBlock: to })
    for (const l of logs) {
      const { token, by } = l.args
      const exists = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: "feedOf", args: [token] })
      if (exists !== ZERO || state.rejected[token.toLowerCase()]) continue
      const dayAgo = Date.now() / 1000 - 86400
      state.created = state.created.filter(([t]) => t > dayAgo)
      if (state.created.length >= MAX_NEW_FEEDS_PER_DAY) {
        log("feed request skipped (daily limit)", token)
        continue
      }
      if (state.created.filter(([, who]) => who === by.toLowerCase()).length >= MAX_REQUESTS_PER_ADDRESS_PER_DAY) {
        log("feed request skipped (limit for", by, ")", token)
        continue
      }
      try {
        const info = await mainnet.readContract({ address: HELPER3, abi: helperAbi, functionName: "getTokenInfo", args: [token] })
        if (!isFourMeme(info)) throw new Error("not a Four.meme token")
        await mainnetPrice(token) // must be priceable now
        const symbol = (await mainnet.readContract({ address: token, abi: erc20, functionName: "symbol" })).slice(0, 32)
        const r = await send(wallet, { address: REGISTRY, abi: registryAbi, functionName: "createFeed", args: [token, symbol] })
        state.created.push([Math.floor(Date.now() / 1000), by.toLowerCase()])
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

// ---------------------------------------------------------------- pushes

// A feed needs a round when one of its unsettled calls has no round after its posting yet (its start price), or has
// ended with no round after its end yet (its end price).
async function feedsNeedingARound() {
  const now = BigInt(Math.floor(Date.now() / 1000))
  const count = Number(await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "callCount" }))
  const open = []
  for (let k = 0; k < count; k += 200) {
    const ids = [...Array(Math.min(200, count - k)).keys()].map((i) => BigInt(k + i))
    const calls = await publicClient.multicall({ contracts: ids.map((id) => ({ address: MARKET, abi: marketAbi, functionName: "getCall", args: [id] })), allowFailure: false })
    for (const c of calls) if (c.status === 0 && now <= c.expiry + MAX_ROUND_DELAY) open.push(c)
  }
  const feeds = [...new Set(open.map((c) => c.feed.toLowerCase()))]
  if (!feeds.length) return []
  const latest = await publicClient.multicall({ contracts: feeds.map((f) => ({ address: f, abi: feedAbi, functionName: "latestRoundData" })), allowFailure: true })
  const due = []
  feeds.forEach((f, k) => {
    const lastAt = latest[k].status === "success" ? latest[k].result[3] : 0n
    const calls = open.filter((c) => c.feed.toLowerCase() === f)
    const needsStart = calls.some((c) => lastAt <= c.postedAt)
    const needsEnd = calls.some((c) => now > c.expiry && lastAt <= c.expiry)
    if (needsStart || needsEnd) due.push({ feed: f, why: needsStart ? "start" : "end" })
  })
  return due
}

async function pushDue() {
  for (const { feed, why } of await feedsNeedingARound()) {
    const token = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "token" })
    try {
      const block = await mainnet.getBlockNumber()
      const price = await mainnetPrice(token, block)
      if (price <= 0n) throw new Error("price is zero")
      const r = await send(wallet, { address: feed, abi: feedAbi, functionName: "push", args: [price, block] })
      log("pushed", why, token, String(price), "mainnet block", String(block), r.hash)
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
