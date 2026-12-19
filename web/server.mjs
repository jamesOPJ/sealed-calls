// Sealed Calls demo site: serves the built front-end and a paged, indexed read-only view of the contract.
// The index lives in memory and is refreshed every 15 s: calls (only unfinished ones are re-read), buyers, refunds
// and names from events, caller records computed from the calls, and a per-feed cache of Chainlink rounds.
// MARKET_ADDRESS picks the contract; START_BLOCK is its deployment block (where event scanning starts).
import { createServer } from "node:http"
import { readFileSync, existsSync, statSync } from "node:fs"
import { extname, join, normalize } from "node:path"
import { gzipSync } from "node:zlib"
import { createPublicClient, http, parseAbiItem, isAddress } from "viem"
import { bscTestnet } from "viem/chains"
import { RPC, FEEDS, STATUS } from "./src/config.js"

const PORT = Number(process.env.PORT || 5058)
const MARKET = process.env.MARKET_ADDRESS
const START_BLOCK = BigInt(process.env.START_BLOCK || 0)
if (!MARKET) throw new Error("Set MARKET_ADDRESS")
const DIST = new URL(`./${process.env.DIST_DIR || "dist"}/`, import.meta.url).pathname // DIST_DIR lets a test build run beside the live one
const abi = JSON.parse(readFileSync(new URL("../artifacts/contracts/SealedCalls.sol/SealedCalls.json", import.meta.url))).abi
const feedAbi = [
  parseAbiItem("function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"),
  parseAbiItem("function getRoundData(uint80) view returns (uint80,int256,uint256,uint256,uint80)")
]
const EVENTS = {
  bought: parseAbiItem("event Bought(uint256 indexed id, address indexed buyer)"),
  refunded: parseAbiItem("event Refunded(uint256 indexed id, address indexed buyer, uint256 amount)"),
  name: parseAbiItem("event NameSet(address indexed account, string name)")
}
const client = createPublicClient({ chain: bscTestnet, transport: http(RPC, { timeout: 20_000 }), batch: { multicall: true } })
const FINAL = new Set(["Right", "Wrong"])
const MASK = (1n << 64n) - 1n
const wei = (v) => Number(v) / 1e18
const lc = (a) => a.toLowerCase()

// ---------------------------------------------------------------- index

const idx = {
  calls: new Map(), // id -> call
  buyers: new Map(), // id -> Set(lowercase buyer)
  boughtBy: new Map(), // lowercase buyer -> Set(id)
  refunded: new Set(), // `${id}:${buyer}`
  names: new Map(), // lowercase address -> name
  cursor: START_BLOCK,
  prices: {},
  callers: [], // derived
  totals: {},
  updatedAt: 0
}
const rounds = new Map() // feed -> sorted array of { id, at, price } (current phase only)

function toCall(i, c) {
  return {
    id: i,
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
    entryPrice: c.entryAt ? Number(c.entryPrice) / 1e8 : null,
    exitPrice: c.exitPrice ? Number(c.exitPrice) / 1e8 : null,
    touches: Number(c.touches),
    high: c.touches ? Number(c.high) / 1e8 : null,
    low: c.touches ? Number(c.low) / 1e8 : null,
    revealed: c.revealed ? { up: c.revealedUp, moveBps: Number(c.revealedMoveBps) } : null,
    handles: { up: c.up, moveBps: c.moveBps, right: c.right }
  }
}

async function refreshCalls() {
  const count = Number(await client.readContract({ address: MARKET, abi, functionName: "callCount" }))
  const ids = []
  for (let i = 0; i < count; i++) {
    const c = idx.calls.get(i)
    if (!c || !(FINAL.has(c.status) || (c.status === "Void" && c.revealed))) ids.push(i)
  }
  for (let k = 0; k < ids.length; k += 200) {
    const batch = ids.slice(k, k + 200)
    const res = await client.multicall({ contracts: batch.map((i) => ({ address: MARKET, abi, functionName: "getCall", args: [BigInt(i)] })), allowFailure: false })
    batch.forEach((i, j) => idx.calls.set(i, toCall(i, res[j])))
  }
}

async function refreshEvents() {
  const head = await client.getBlockNumber()
  while (idx.cursor <= head) {
    const to = idx.cursor + 4999n > head ? head : idx.cursor + 4999n
    const [b, r, n] = await Promise.all(Object.values(EVENTS).map((event) => client.getLogs({ address: MARKET, event, fromBlock: idx.cursor, toBlock: to })))
    for (const l of b) {
      const id = Number(l.args.id)
      const who = lc(l.args.buyer)
      if (!idx.buyers.has(id)) idx.buyers.set(id, new Set())
      idx.buyers.get(id).add(who)
      if (!idx.boughtBy.has(who)) idx.boughtBy.set(who, new Set())
      idx.boughtBy.get(who).add(id)
    }
    for (const l of r) idx.refunded.add(`${Number(l.args.id)}:${lc(l.args.buyer)}`)
    for (const l of n.sort((x, y) => Number(x.blockNumber - y.blockNumber) || x.logIndex - y.logIndex)) idx.names.set(lc(l.args.account), l.args.name)
    idx.cursor = to + 1n
  }
}

// Chainlink rounds per feed, from the earliest time any unsettled call needs up to the latest round.
async function refreshRounds() {
  const open = [...idx.calls.values()].filter((c) => c.status === "Open")
  const latestRes = await client.multicall({ contracts: Object.keys(FEEDS).map((a) => ({ address: a, abi: feedAbi, functionName: "latestRoundData" })), allowFailure: true })
  Object.keys(FEEDS).forEach((feed, k) => {
    const r = latestRes[k]
    if (r.status === "success") idx.prices[FEEDS[feed]] = { price: Number(r.result[1]) / 1e8, updatedAt: Number(r.result[3]), roundId: r.result[0] }
  })
  for (const feed of Object.keys(FEEDS)) {
    const latest = idx.prices[FEEDS[feed]]
    if (!latest) continue
    const need = open.filter((c) => c.feed === feed)
    if (!need.length) continue
    const since = Math.min(...need.map((c) => c.postedAt))
    const phase = latest.roundId >> 64n
    let list = rounds.get(feed) ?? []
    if (list.length && list[0].id >> 64n !== phase) list = []
    let from
    if (!list.length || list[0].at > since) {
      // Binary search the last round at or before `since`, then fill forward.
      let lo = 1n
      let hi = latest.roundId & MASK
      while (lo < hi) {
        const mid = (lo + hi + 1n) / 2n
        const r = await client.readContract({ address: feed, abi: feedAbi, functionName: "getRoundData", args: [(phase << 64n) | mid] }).catch(() => null)
        if (r && Number(r[3]) <= since) lo = mid
        else hi = mid - 1n
      }
      list = []
      from = lo
    } else {
      from = (list[list.length - 1].id & MASK) + 1n
    }
    const ids = []
    for (let r = from; r <= (latest.roundId & MASK); r++) ids.push((phase << 64n) | r)
    for (let k = 0; k < ids.length; k += 200) {
      const batch = ids.slice(k, k + 200)
      const res = await client.multicall({ contracts: batch.map((id) => ({ address: feed, abi: feedAbi, functionName: "getRoundData", args: [id] })), allowFailure: true })
      batch.forEach((id, j) => res[j].status === "success" && list.push({ id, at: Number(res[j].result[3]), price: Number(res[j].result[1]) / 1e8 }))
    }
    rounds.set(feed, list)
  }
}

// What the page shows for a running call: the start price (from the contract once fixed, else the first round after
// posting) and the observed high and low of Chainlink rounds since then.
function livePath(c) {
  const list = rounds.get(c.feed)
  if (!list || !list.length) return {}
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (list[mid].at > c.postedAt) hi = mid
    else lo = mid + 1
  }
  const start = list[lo]
  if (!start) return {}
  let high = start.price
  let low = start.price
  for (let k = lo + 1; k < list.length && list[k].at <= c.expiry; k++) {
    high = Math.max(high, list[k].price)
    low = Math.min(low, list[k].price)
  }
  return { startPreview: start.price, observedHigh: high, observedLow: low }
}

function wilsonLower(right, n) {
  if (!n) return null
  const z = 1.96
  const p = right / n
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n)
}

function derive() {
  const now = Date.now() / 1000
  const by = new Map()
  for (const c of idx.calls.values()) {
    const key = lc(c.caller)
    if (!by.has(key)) by.set(key, { address: c.caller, name: "", posted: 0, right: 0, wrong: 0, voided: 0, open: 0, earned: 0, moveSum: 0, moveN: 0, firstAt: c.postedAt, lastAt: c.postedAt })
    const s = by.get(key)
    s.posted++
    s.firstAt = Math.min(s.firstAt, c.postedAt)
    s.lastAt = Math.max(s.lastAt, c.postedAt)
    if (c.status === "Right") (s.right++, (s.earned += c.price * c.buyers * 0.9))
    if (c.status === "Wrong") s.wrong++
    if (c.status === "Void") s.voided++
    if (c.status === "Open" && c.expiry > now) s.open++
    if (c.revealed) (s.moveSum += c.revealed.moveBps), s.moveN++
  }
  idx.callers = [...by.values()].map((s) => {
    const n = s.right + s.wrong
    return { ...s, name: idx.names.get(lc(s.address)) || "", settled: n, hitRate: n ? s.right / n : null, lb: wilsonLower(s.right, n), avgMoveBps: s.moveN ? Math.round(s.moveSum / s.moveN) : null }
  })
  const ranked = [...idx.callers].sort(byRank)
  ranked.forEach((c, i) => (c.rank = c.settled ? i + 1 : null))
  const calls = [...idx.calls.values()]
  const sum = (f) => calls.reduce((a, c) => a + f(c), 0)
  idx.totals = {
    calls: calls.length,
    open: sum((c) => (c.status === "Open" && c.expiry > now ? 1 : 0)),
    right: sum((c) => (c.status === "Right" ? 1 : 0)),
    wrong: sum((c) => (c.status === "Wrong" ? 1 : 0)),
    callers: idx.callers.length,
    refunded: sum((c) => (c.status === "Wrong" || c.status === "Void" ? c.price * c.buyers : 0)),
    burned: sum((c) => (c.status === "Wrong" ? c.bond : 0)),
    paidToCallers: sum((c) => (c.status === "Right" ? c.price * c.buyers * 0.9 : 0))
  }
  idx.updatedAt = Date.now()
}

const byRank = (a, b) => (b.lb ?? -1) - (a.lb ?? -1) || b.settled - a.settled || a.firstAt - b.firstAt

let refreshing = null
async function refresh() {
  refreshing ??= (async () => {
    try {
      await refreshEvents()
      await refreshCalls()
      await refreshRounds()
      derive()
    } catch (e) {
      console.error("refresh error", String(e.shortMessage || e.message).split("\n")[0].slice(0, 200))
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

// ---------------------------------------------------------------- queries

const callerSummary = (addr) => idx.callers.find((c) => lc(c.address) === lc(addr)) || { address: addr, name: idx.names.get(lc(addr)) || "", posted: 0, right: 0, wrong: 0, settled: 0, lb: null, hitRate: null, rank: null }

function present(c, viewer) {
  const s = callerSummary(c.caller)
  const out = { ...c, callerName: s.name, callerRecord: { right: s.right, wrong: s.wrong, settled: s.settled, lb: s.lb, rank: s.rank, avgMoveBps: s.avgMoveBps } }
  if (c.status === "Open") Object.assign(out, livePath(c))
  if (viewer) {
    out.paid = idx.buyers.get(c.id)?.has(viewer) || false
    out.refundSent = idx.refunded.has(`${c.id}:${viewer}`)
  }
  return out
}

function queryCalls(p) {
  const now = Date.now() / 1000
  const viewer = isAddress(p.get("viewer") || "") ? lc(p.get("viewer")) : null
  const status = p.get("status") || "open"
  const asset = p.get("asset")
  const caller = p.get("caller")
  const mine = isAddress(p.get("mine") || "") ? lc(p.get("mine")) : null
  const q = (p.get("q") || "").trim().toLowerCase()
  let list = [...idx.calls.values()]
  const live = (c) => c.status === "Open" && c.expiry > now
  if (status === "open") list = list.filter(live)
  else if (status === "ended") list = list.filter((c) => !live(c))
  if (asset && asset !== "all") list = list.filter((c) => c.asset === asset)
  if (caller && isAddress(caller)) list = list.filter((c) => lc(c.caller) === lc(caller))
  if (mine) list = list.filter((c) => lc(c.caller) === mine || idx.buyers.get(c.id)?.has(mine))
  if (q) list = list.filter((c) => lc(c.caller).startsWith(q) || (idx.names.get(lc(c.caller)) || "").toLowerCase().includes(q))
  const lbOf = (c) => callerSummary(c.caller).lb ?? -1
  const sorts = {
    ending: (a, b) => (live(a) === live(b) ? (live(a) ? a.expiry - b.expiry : b.expiry - a.expiry) : live(a) ? -1 : 1),
    newest: (a, b) => b.postedAt - a.postedAt,
    best: (a, b) => lbOf(b) - lbOf(a) || a.expiry - b.expiry,
    cheapest: (a, b) => a.price - b.price || a.expiry - b.expiry,
    popular: (a, b) => b.buyers - a.buyers || a.expiry - b.expiry,
    recent: (a, b) => b.expiry - a.expiry
  }
  list.sort(sorts[p.get("sort")] || sorts.ending)
  const offset = Math.max(0, Number(p.get("offset")) || 0)
  const limit = Math.min(60, Math.max(1, Number(p.get("limit")) || 24))
  return { total: list.length, offset, items: list.slice(offset, offset + limit).map((c) => present(c, viewer)) }
}

function queryCallers(p) {
  const q = (p.get("q") || "").trim().toLowerCase()
  const min = Number(p.get("min")) || 0
  let list = idx.callers.filter((c) => c.settled >= min)
  if (q) list = list.filter((c) => lc(c.address).startsWith(q) || c.name.toLowerCase().includes(q))
  const sorts = {
    rank: byRank,
    calls: (a, b) => b.posted - a.posted || byRank(a, b),
    hit: (a, b) => (b.hitRate ?? -1) - (a.hitRate ?? -1) || b.settled - a.settled,
    bold: (a, b) => (b.avgMoveBps ?? -1) - (a.avgMoveBps ?? -1) || byRank(a, b),
    earned: (a, b) => b.earned - a.earned || byRank(a, b),
    new: (a, b) => b.firstAt - a.firstAt
  }
  list = [...list].sort(sorts[p.get("sort")] || sorts.rank)
  const offset = Math.max(0, Number(p.get("offset")) || 0)
  const limit = Math.min(100, Math.max(1, Number(p.get("limit")) || 30))
  return { total: list.length, offset, items: list.slice(offset, offset + limit) }
}

// ---------------------------------------------------------------- http

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2" }
const HEADERS = {
  // Cross-origin isolation lets the FHE library use worker threads in the browser.
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
}

function sendJson(req, res, status, body) {
  let data = Buffer.from(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)))
  const headers = { ...HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" }
  if (data.length > 1024 && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    data = gzipSync(data)
    headers["Content-Encoding"] = "gzip"
  }
  res.writeHead(status, headers)
  res.end(data)
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x")
  if (url.pathname.startsWith("/api/")) {
    if (!idx.updatedAt) await refresh()
    if (!idx.updatedAt) return sendJson(req, res, 502, { error: "Could not read BSC testnet right now. Try again in a minute." })
    const base = { market: MARKET, now: Math.floor(Date.now() / 1000), updatedAt: idx.updatedAt }
    if (url.pathname === "/api/summary") return sendJson(req, res, 200, { ...base, totals: idx.totals, prices: Object.fromEntries(Object.entries(idx.prices).map(([k, v]) => [k, { price: v.price, updatedAt: v.updatedAt }])) })
    if (url.pathname === "/api/calls") return sendJson(req, res, 200, { ...base, ...queryCalls(url.searchParams) })
    if (url.pathname === "/api/callers") return sendJson(req, res, 200, { ...base, ...queryCallers(url.searchParams) })
    const m = url.pathname.match(/^\/api\/caller\/(0x[0-9a-fA-F]{40})$/)
    if (m) return sendJson(req, res, 200, { ...base, caller: callerSummary(m[1]) })
    return sendJson(req, res, 404, { error: "unknown endpoint" })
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

// DEMO_FAKE=N fills the index with N synthetic calls instead of reading the chain, to check paging, sorting and search
// at a scale the testnet demo does not have. Never set it on the public site.
if (process.env.DEMO_FAKE) {
  const n = Number(process.env.DEMO_FAKE)
  let seed = 42
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
  const feeds = Object.keys(FEEDS)
  const callers = Array.from({ length: Math.max(5, Math.round(n / 8)) }, (_, i) => `0x${(i + 1).toString(16).padStart(4, "0")}${"ab".repeat(18)}`)
  const skill = callers.map(() => 0.25 + rnd() * 0.6)
  const t = Math.floor(Date.now() / 1000)
  idx.prices = { "BNB/USD": { price: 452.1, updatedAt: t }, "BTC/USD": { price: 46800.5, updatedAt: t }, "ETH/USD": { price: 1550.2, updatedAt: t } }
  callers.forEach((a, i) => i % 3 !== 2 && idx.names.set(lc(a), ["Moon", "Candle", "Whale", "月線", "Kai", "Lin", "Delta", "Sigma"][i % 8] + (i + 1)))
  for (let i = 0; i < n; i++) {
    const k = Math.floor(rnd() ** 1.6 * callers.length)
    const feed = feeds[i % 3]
    const asset = FEEDS[feed]
    const postedAt = t - Math.floor(rnd() * 20 * 86400)
    const expiry = postedAt + [3600, 6 * 3600, 86400, 3 * 86400][Math.floor(rnd() * 4)]
    const live = expiry > t
    const up = rnd() < 0.5
    const moveBps = 100 + Math.floor(rnd() * 400)
    const base = idx.prices[asset].price * (0.95 + rnd() * 0.1)
    const right = rnd() < skill[k]
    const price = [0.002, 0.003, 0.005, 0.01][Math.floor(rnd() * 4)]
    idx.calls.set(i, {
      id: i, caller: callers[k], feed, asset, postedAt, expiry, price, priceWei: String(BigInt(Math.round(price * 1e6)) * 10n ** 12n), bond: Math.max(price, 0.002),
      buyers: Math.floor(rnd() * 12), status: live ? "Open" : rnd() < 0.03 ? "Void" : right ? "Right" : "Wrong",
      entryPrice: base, exitPrice: live ? null : base * (1 + (rnd() - 0.5) * 0.04), touches: 2, high: base * (1 + rnd() * 0.03), low: base * (1 - rnd() * 0.03),
      revealed: live ? null : { up, moveBps }, handles: { up: "0x" + "0".repeat(64), moveBps: "0x" + "0".repeat(64), right: "0x" + "0".repeat(64) }
    })
  }
  derive()
  console.log("demo index:", n, "calls,", callers.length, "callers")
} else {
  await refresh()
  setInterval(refresh, 15_000)
}
