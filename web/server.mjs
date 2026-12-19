// Sealed Calls demo site: serves the built front-end and a cached read-only view of the contract.
// MARKET_ADDRESS picks the contract; the browser takes the address from /api/state, so switching needs no rebuild.
import { createServer } from "node:http"
import { readFileSync, existsSync, statSync } from "node:fs"
import { extname, join, normalize } from "node:path"
import { createPublicClient, http, parseAbiItem } from "viem"
import { bscTestnet } from "viem/chains"
import { RPC, FEEDS, STATUS } from "./src/config.js"

const PORT = Number(process.env.PORT || 5058)
const MARKET = process.env.MARKET_ADDRESS
if (!MARKET) throw new Error("Set MARKET_ADDRESS")
const DIST = new URL("./dist/", import.meta.url).pathname
const abi = JSON.parse(readFileSync(new URL("../artifacts/contracts/SealedCalls.sol/SealedCalls.json", import.meta.url))).abi
const feedAbi = [
  parseAbiItem("function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"),
  parseAbiItem("function getRoundData(uint80) view returns (uint80,int256,uint256,uint256,uint80)")
]
const client = createPublicClient({ chain: bscTestnet, transport: http(RPC, { timeout: 15_000 }) })
const FINAL = new Set(["Right", "Wrong", "Void"])
const wei = (v) => Number(v) / 1e18

const finalCalls = new Map() // settled calls never change again
const entryCache = new Map() // call id -> { price, at } of the first Chainlink round after posting
let cache = { at: 0, body: null }

async function updatedAt(feed, roundId) {
  try {
    return (await client.readContract({ address: feed, abi: feedAbi, functionName: "getRoundData", args: [roundId] }))[3]
  } catch {
    return 0n
  }
}

// The start price the contract will use: the first Chainlink round strictly after posting (null until it exists).
async function entryAfter(feed, t, latest) {
  if (latest[3] <= t) return null
  const phase = latest[0] >> 64n
  let lo = 1n
  let hi = latest[0] & ((1n << 64n) - 1n)
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if ((await updatedAt(feed, (phase << 64n) | mid)) > t) hi = mid
    else lo = mid + 1n
  }
  const r = await client.readContract({ address: feed, abi: feedAbi, functionName: "getRoundData", args: [(phase << 64n) | lo] })
  return { price: Number(r[1]) / 1e8, at: Number(r[3]) }
}

function toCall(i, c) {
  // Read by name and keep unknown fields, so a newer contract with extra fields still renders.
  const out = { id: i }
  for (const [k, v] of Object.entries(c)) out[k] = typeof v === "bigint" ? v.toString() : v
  return {
    ...out,
    caller: c.caller,
    feed: c.feed,
    asset: FEEDS[c.feed] || c.feed,
    postedAt: Number(c.postedAt),
    expiry: Number(c.expiry),
    price: wei(c.price),
    priceWei: c.price.toString(),
    bond: wei(c.bond),
    buyers: Number(c.buyers),
    status: STATUS[c.status],
    entryPrice: c.entryPrice ? Number(c.entryPrice) / 1e8 : null,
    exitPrice: c.exitPrice ? Number(c.exitPrice) / 1e8 : null,
    handles: { up: c.up, moveBps: c.moveBps, right: c.right }
  }
}

async function readState() {
  const count = Number(await client.readContract({ address: MARKET, abi, functionName: "callCount" }))
  const ids = [...Array(count).keys()].filter((i) => !finalCalls.has(i))
  const fresh = new Map()
  if (ids.length) {
    const res = await client.multicall({ contracts: ids.map((i) => ({ address: MARKET, abi, functionName: "getCall", args: [BigInt(i)] })), allowFailure: false })
    ids.forEach((i, k) => {
      const call = toCall(i, res[k])
      if (FINAL.has(call.status)) finalCalls.set(i, call)
      else fresh.set(i, call)
    })
  }
  const calls = [...Array(count).keys()].map((i) => finalCalls.get(i) ?? fresh.get(i))

  const feedEntries = Object.entries(FEEDS)
  const latest = await client.multicall({ contracts: feedEntries.map(([a]) => ({ address: a, abi: feedAbi, functionName: "latestRoundData" })), allowFailure: true })
  const latestByFeed = Object.fromEntries(feedEntries.map(([a], k) => [a, latest[k].status === "success" ? latest[k].result : null]))
  const prices = Object.fromEntries(feedEntries.map(([a, name]) => [name, latestByFeed[a] ? { price: Number(latestByFeed[a][1]) / 1e8, updatedAt: Number(latestByFeed[a][3]) } : null]))

  for (const c of calls) {
    if (c.entryPrice != null || !latestByFeed[c.feed]) continue
    if (!entryCache.has(c.id)) {
      const e = await entryAfter(c.feed, BigInt(c.postedAt), latestByFeed[c.feed]).catch(() => null)
      if (e) entryCache.set(c.id, e)
    }
    const e = entryCache.get(c.id)
    if (e) c.entryPreview = e
  }

  const callers = [...new Set(calls.map((c) => c.caller))]
  const [records, names] = callers.length
    ? await Promise.all([
        client.multicall({ contracts: callers.map((a) => ({ address: MARKET, abi, functionName: "recordOf", args: [a] })), allowFailure: false }),
        client.multicall({ contracts: callers.map((a) => ({ address: MARKET, abi, functionName: "nameOf", args: [a] })), allowFailure: true })
      ])
    : [[], []]
  const sum = (f) => calls.reduce((s, c) => s + f(c), 0)
  return {
    market: MARKET,
    chainId: 97,
    now: Math.floor(Date.now() / 1000),
    calls: [...calls].reverse(),
    callers: callers.map((a, k) => ({ address: a, name: names[k]?.status === "success" ? names[k].result : "", ...records[k] })),
    prices,
    totals: {
      calls: count,
      right: sum((c) => (c.status === "Right" ? 1 : 0)),
      wrong: sum((c) => (c.status === "Wrong" ? 1 : 0)),
      open: sum((c) => (c.status === "Open" || c.status === "Settling" ? 1 : 0)),
      refunded: sum((c) => (c.status === "Wrong" || c.status === "Void" ? c.price * c.buyers : 0)),
      burned: sum((c) => (c.status === "Wrong" ? c.bond : 0)),
      paidToCallers: sum((c) => (c.status === "Right" ? c.price * c.buyers * 0.9 : 0))
    }
  }
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2" }
const HEADERS = {
  // Cross-origin isolation lets the FHE library use worker threads in the browser.
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x")
  if (url.pathname === "/api/state") {
    try {
      if (!cache.body || Date.now() - cache.at > 15_000) cache = { at: Date.now(), body: JSON.stringify(await readState()) }
      res.writeHead(200, { ...HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" })
      return res.end(cache.body)
    } catch (e) {
      console.error("state error", String(e.shortMessage || e.message).split("\n")[0])
      if (cache.body) {
        res.writeHead(200, { ...HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" })
        return res.end(cache.body)
      }
      res.writeHead(502, { ...HEADERS, "Content-Type": "application/json" })
      return res.end(JSON.stringify({ error: "Could not read BSC testnet right now. Try again in a minute." }))
    }
  }
  let path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "")
  if (path === "/" || path === "") path = "/index.html"
  const file = join(DIST, path)
  if (!file.startsWith(DIST) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, HEADERS)
    return res.end("not found")
  }
  const immutable = path.startsWith("/assets/")
  res.writeHead(200, { ...HEADERS, "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache" })
  res.end(readFileSync(file))
}).listen(PORT, "127.0.0.1", () => console.log("sealed calls site on", PORT, "market", MARKET))
