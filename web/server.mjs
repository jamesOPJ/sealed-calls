// Sealed Calls demo site: serves the built front-end and a paged, indexed read-only view of the contracts.
// The index lives in memory and is refreshed every 15 s: tokens (every token with a call, plus a few suggested ones,
// with mainnet metadata), calls (only unfinished ones are re-read), buyers, refunds and names from events, caller
// records computed from the calls, and a per-token cache of relayed price rounds from the PriceBook.
// MARKET_ADDRESS and PRICEBOOK_ADDRESS pick the contracts; START_BLOCK is their deployment block.
import { createServer } from "node:http"
import { readFileSync, existsSync, statSync } from "node:fs"
import { extname, join, normalize } from "node:path"
import { gzipSync } from "node:zlib"
import { createPublicClient, http, parseAbi, parseAbiItem, isAddress } from "viem"
import { bsc, bscTestnet } from "viem/chains"
import { RPC, MAINNET_RPC, STATUS } from "./src/config.js"
import { priceReader, isFourMeme } from "../scripts/fourmeme-price.mjs"
import { callMeta, callImage, siteImage, html } from "./og.mjs"

const PORT = Number(process.env.PORT || 5058)
const PUBLIC_URL = (process.env.PUBLIC_URL || "https://sealed-calls.kubrai.xyz").replace(/\/$/, "") // for link previews
const MARKET = process.env.MARKET_ADDRESS
const PRICEBOOK = process.env.PRICEBOOK_ADDRESS
const START_BLOCK = BigInt(process.env.START_BLOCK || 0)
if (!process.env.DEMO_FAKE && (!MARKET || !PRICEBOOK)) throw new Error("Set MARKET_ADDRESS and PRICEBOOK_ADDRESS")
const DIST = new URL(`./${process.env.DIST_DIR || "dist"}/`, import.meta.url).pathname // DIST_DIR lets a test build run beside the live one
const artifact = (p) => JSON.parse(readFileSync(new URL(`../artifacts/contracts/${p}`, import.meta.url))).abi
const abi = artifact("SealedCalls.sol/SealedCalls.json")
const bookAbi = artifact("feeds/PriceBook.sol/PriceBook.json")
// Shown in the post form before anyone has called them, so a visitor has something to pick. Any Four.meme token can be
// called by pasting its address.
const SUGGESTED = (process.env.SUGGESTED_TOKENS || "0xb64228EBE88E610E7Ae284C04eE0803E53Dcffff,0x86Bb94DdD16Efc8bc58e6b056e8df71D9e666429,0x9dEAD401e93DcBeeeCf7052C5482ec369dA7fFff,0xd4fF7C3292AF3868c9C12077481FbB9F20aCFfFF").split(",").filter(isAddress)
const EVENTS = {
  bought: parseAbiItem("event Bought(uint256 indexed id, address indexed buyer)"),
  refunded: parseAbiItem("event Refunded(uint256 indexed id, address indexed buyer, uint256 amount)"),
  name: parseAbiItem("event NameSet(address indexed account, string name)")
}
const HELPER3 = "0xF251F83e40a78868FcfA3FA4599Dad6494E46034"
const helperAbi = parseAbi([
  "function getTokenInfo(address token) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)"
])
const erc20 = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)", "function decimals() view returns (uint8)"])
const client = createPublicClient({ chain: bscTestnet, transport: http(RPC, { timeout: 20_000 }) })
const mainnet = createPublicClient({ chain: bsc, transport: http(MAINNET_RPC, { timeout: 20_000 }) })
const mainnetPrice = priceReader(mainnet)
const FINAL = new Set(["Right", "Wrong"])
const ZERO = "0x0000000000000000000000000000000000000000"
const wei = (v) => Number(v) / 1e18
const lc = (a) => a.toLowerCase()

// ---------------------------------------------------------------- index

const idx = {
  tokens: new Map(), // lowercase token -> token info
  calls: new Map(), // id -> call
  buyers: new Map(), // id -> Set(lowercase buyer)
  refunded: new Set(), // `${id}:${buyer}`
  names: new Map(), // lowercase address -> name
  cursor: START_BLOCK,
  callers: [],
  totals: {},
  updatedAt: 0
}
const rounds = new Map() // lowercase token -> [{ id, at, price }] sorted by id

// Mainnet facts about a Four.meme token. Name, symbol and quote never change and are read once; whether it has
// graduated is re-read every 10 minutes.
const mainnetCache = new Map()
async function mainnetToken(token) {
  const key = lc(token)
  const hit = mainnetCache.get(key)
  if (hit && (hit.value === null ? Date.now() - hit.at < 300_000 : Date.now() - hit.at < 600_000)) return hit.value
  let value = hit?.value ?? null
  try {
    const info = await mainnet.readContract({ address: HELPER3, abi: helperAbi, functionName: "getTokenInfo", args: [token] })
    if (!isFourMeme(info)) value = null
    else if (value) value = { ...value, graduated: info[11] }
    else {
      const [name, symbol] = await Promise.all([
        mainnet.readContract({ address: token, abi: erc20, functionName: "name" }).catch(() => ""),
        mainnet.readContract({ address: token, abi: erc20, functionName: "symbol" }).catch(() => "")
      ])
      const quoteSymbol = info[2] === ZERO ? "BNB" : await mainnet.readContract({ address: info[2], abi: erc20, functionName: "symbol" }).catch(() => "?")
      value = { name, symbol, quote: info[2], quoteSymbol, graduated: info[11] }
    }
  } catch {
    // keep what we had
  }
  mainnetCache.set(key, { at: Date.now(), value })
  return value
}

// The live mainnet price, for display only (settlement uses the relayed rounds). Cached for a minute.
const liveCache = new Map()
async function livePrice(token) {
  const hit = liveCache.get(lc(token))
  if (hit && Date.now() - hit.at < 60_000) return hit.price
  try {
    const price = wei(await mainnetPrice(token))
    liveCache.set(lc(token), { at: Date.now(), price })
    return price
  } catch {
    return hit?.price ?? null
  }
}

// Runs fn over items, at most `limit` at a time.
async function eachLimited(items, limit, fn) {
  const queue = [...items]
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift())
  }))
}

const tokenInfo = (token) => ({ token, symbol: "", name: "", quoteSymbol: "BNB", graduated: false, fourMeme: null, price: null, updatedAt: 0, roundId: 0 })

async function refreshTokens() {
  for (const token of [...SUGGESTED, ...[...idx.calls.values()].map((c) => c.token)]) if (!idx.tokens.has(lc(token))) idx.tokens.set(lc(token), tokenInfo(token))
  const list = [...idx.tokens.values()]
  if (!list.length) return
  const latest = await client.multicall({ contracts: list.map((t) => ({ address: PRICEBOOK, abi: bookAbi, functionName: "latestRoundData", args: [t.token] })), allowFailure: true })
  list.forEach((t, k) => {
    if (latest[k].status === "success" && latest[k].result[0] > 0n) Object.assign(t, { relayedPrice: wei(latest[k].result[1]), updatedAt: Number(latest[k].result[3]), roundId: Number(latest[k].result[0]) })
    t.price = t.livePrice ?? t.relayedPrice ?? null
  })
  await eachLimited(list, 5, async (t) => {
    const m = await mainnetToken(t.token)
    t.fourMeme = !!m
    if (m) Object.assign(t, { symbol: m.symbol, name: m.name, quoteSymbol: m.quoteSymbol, graduated: m.graduated, quote: m.quote })
  })
  // Live prices for tokens with a running call, and for the first 50 tokens the post form lists.
  const now = Date.now() / 1000
  const running = new Set([...idx.calls.values()].filter((c) => c.status === "Open" && c.expiry > now).map((c) => lc(c.token)))
  const shown = new Set(tokenList(new URLSearchParams()).map((t) => lc(t.token)))
  await eachLimited(list.filter((t) => t.fourMeme && (running.has(lc(t.token)) || shown.has(lc(t.token)))), 5, async (t) => {
    const p = await livePrice(t.token)
    if (p != null) t.livePrice = p
    t.price = t.livePrice ?? t.relayedPrice ?? null
  })
}

function toCall(i, c) {
  const t = idx.tokens.get(lc(c.token)) || {}
  return {
    id: i,
    caller: c.caller,
    token: c.token,
    asset: t.symbol || c.token.slice(0, 8),
    quoteSymbol: t.quoteSymbol || "BNB",
    postedAt: Number(c.postedAt),
    expiry: Number(c.expiry),
    price: wei(c.price),
    priceWei: c.price.toString(),
    bond: wei(c.bond),
    buyers: Number(c.buyers),
    status: STATUS[c.status],
    entryPrice: c.entryPrice ? wei(c.entryPrice) : null,
    exitPrice: c.exitPrice ? wei(c.exitPrice) : null,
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
      if (!idx.buyers.has(id)) idx.buyers.set(id, new Set())
      idx.buyers.get(id).add(lc(l.args.buyer))
    }
    for (const l of r) idx.refunded.add(`${Number(l.args.id)}:${lc(l.args.buyer)}`)
    for (const l of n) idx.names.set(lc(l.args.account), l.args.name)
    idx.cursor = to + 1n
  }
}

// Relayed rounds of each token that has an unsettled call, for the start price the contract will use.
async function refreshRounds() {
  const open = [...idx.calls.values()].filter((c) => c.status === "Open")
  for (const t of idx.tokens.values()) {
    if (!open.some((c) => lc(c.token) === lc(t.token)) || !t.roundId) continue
    const list = rounds.get(lc(t.token)) ?? []
    const from = list.length ? list[list.length - 1].id + 1 : Math.max(1, t.roundId - 200)
    const ids = []
    for (let r = from; r <= t.roundId; r++) ids.push(r)
    for (let k = 0; k < ids.length; k += 200) {
      const batch = ids.slice(k, k + 200)
      const res = await client.multicall({ contracts: batch.map((id) => ({ address: PRICEBOOK, abi: bookAbi, functionName: "getRoundData", args: [t.token, BigInt(id)] })), allowFailure: true })
      batch.forEach((id, j) => res[j].status === "success" && list.push({ id, at: Number(res[j].result[3]), price: wei(res[j].result[1]) }))
    }
    rounds.set(lc(t.token), list)
  }
}

// The start price the contract will use: the first relayed round after posting.
function livePath(c) {
  const list = rounds.get(lc(c.token))
  const first = list?.find((r) => r.at > c.postedAt)
  return first ? { startPreview: first.price } : {}
}

function wilsonLower(right, n) {
  if (!n) return null
  const z = 1.96
  const p = right / n
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n)
}

// How often a random direction would have been right with the same target, from the actual start and end prices.
// 0.5 = the token moved past the target one way (so one direction won), 0 = it did not move that far either way.
// (Both cannot win: the end price cannot be above and below the start by the target at once.)
function coinFlip(c) {
  if (!c.revealed || !c.entryPrice || !c.exitPrice) return null
  const m = c.revealed.moveBps / 10000
  const up = c.exitPrice >= c.entryPrice * (1 + m) ? 1 : 0
  const down = c.exitPrice <= c.entryPrice * (1 - m) ? 1 : 0
  return (up + down) / 2
}

function derive() {
  const now = Date.now() / 1000
  const by = new Map()
  for (const c of idx.calls.values()) {
    const key = lc(c.caller)
    if (!by.has(key)) by.set(key, { address: c.caller, name: "", posted: 0, right: 0, wrong: 0, voided: 0, open: 0, earned: 0, moveSum: 0, moveN: 0, skill: 0, chance: 0, moved: 0, firstAt: c.postedAt, lastAt: c.postedAt })
    const s = by.get(key)
    s.posted++
    s.firstAt = Math.min(s.firstAt, c.postedAt)
    s.lastAt = Math.max(s.lastAt, c.postedAt)
    if (c.status === "Right") (s.right++, (s.earned += c.price * c.buyers * 0.9))
    if (c.status === "Wrong") s.wrong++
    if (c.status === "Void") s.voided++
    if (c.status === "Open" && c.expiry > now) s.open++
    if (c.revealed) (s.moveSum += c.revealed.moveBps), s.moveN++
    const flip = FINAL.has(c.status) ? coinFlip(c) : null
    if (flip != null) (s.chance += flip), (s.moved += flip > 0 ? 1 : 0), (s.skill += (c.status === "Right" ? 1 : 0) - flip)
  }
  idx.callers = [...by.values()].map((s) => {
    const n = s.right + s.wrong
    return { ...s, name: idx.names.get(lc(s.address)) || "", settled: n, hitRate: n ? s.right / n : null, lb: wilsonLower(s.right, n), avgMoveBps: s.moveN ? Math.round(s.moveSum / s.moveN) : null, skill: Math.round(s.skill * 10) / 10, chance: Math.round(s.chance * 10) / 10 }
  })
  const ranked = [...idx.callers].sort(byRank)
  // A rank needs a few settled calls; one lucky or unlucky call says little.
  ranked.filter((c) => c.settled >= MIN_RANKED).forEach((c, i) => (c.rank = i + 1))
  for (const c of ranked) if (c.settled < MIN_RANKED) c.rank = null
  const calls = [...idx.calls.values()]
  const sum = (f) => calls.reduce((a, c) => a + f(c), 0)
  for (const t of idx.tokens.values()) t.openCalls = calls.filter((c) => lc(c.token) === lc(t.token) && c.status === "Open" && c.expiry > now).length
  idx.totals = {
    calls: calls.length,
    open: sum((c) => (c.status === "Open" && c.expiry > now ? 1 : 0)),
    right: sum((c) => (c.status === "Right" ? 1 : 0)),
    wrong: sum((c) => (c.status === "Wrong" ? 1 : 0)),
    callers: idx.callers.length,
    tokens: new Set(calls.map((c) => lc(c.token))).size,
    refunded: sum((c) => (c.status === "Wrong" || c.status === "Void" ? c.price * c.buyers : 0)),
    burned: sum((c) => (c.status === "Wrong" && c.buyers > 0 ? c.bond : 0)), // an unsold wrong call gets its bond back
    paidToCallers: sum((c) => (c.status === "Right" ? c.price * c.buyers * 0.9 : 0))
  }
  idx.updatedAt = Date.now()
}

// Callers rank by how many more calls they got right than guessing the direction would have, then by a cautious hit
// rate. Only callers with MIN_RANKED settled calls get a rank.
const MIN_RANKED = 3
const byRank = (a, b) => (b.settled ? b.skill : -1e9) - (a.settled ? a.skill : -1e9) || (b.lb ?? -1) - (a.lb ?? -1) || b.settled - a.settled || a.firstAt - b.firstAt

let refreshing = null
async function refresh() {
  refreshing ??= (async () => {
    try {
      await refreshEvents()
      await refreshCalls()
      await refreshTokens()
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

const callerSummary = (addr) => idx.callers.find((c) => lc(c.address) === lc(addr)) || { address: addr, name: idx.names.get(lc(addr)) || "", posted: 0, right: 0, wrong: 0, settled: 0, lb: null, hitRate: null, rank: null, skill: 0, chance: 0, moved: 0 }

function present(c, viewer) {
  const s = callerSummary(c.caller)
  const t = idx.tokens.get(lc(c.token)) || {}
  const out = {
    ...c,
    asset: t.symbol || c.asset,
    quoteSymbol: t.quoteSymbol || c.quoteSymbol,
    fourMeme: t.fourMeme ?? null,
    tokenName: t.name || "",
    graduated: !!t.graduated,
    priceNow: t.price ?? null,
    priceAt: t.updatedAt || null,
    coinFlip: FINAL.has(c.status) ? coinFlip(c) : null,
    callerName: s.name,
    callerRecord: { right: s.right, wrong: s.wrong, settled: s.settled, lb: s.lb, rank: s.rank, skill: s.skill, chance: s.chance, moved: s.moved, avgMoveBps: s.avgMoveBps }
  }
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
  const token = p.get("token")
  const caller = p.get("caller")
  const mine = isAddress(p.get("mine") || "") ? lc(p.get("mine")) : null
  const q = (p.get("q") || "").trim().toLowerCase()
  let list = [...idx.calls.values()]
  const live = (c) => c.status === "Open" && c.expiry > now
  if (status === "open") list = list.filter(live)
  else if (status === "ended") list = list.filter((c) => !live(c))
  if (token && isAddress(token)) list = list.filter((c) => lc(c.token) === lc(token))
  if (caller && isAddress(caller)) list = list.filter((c) => lc(c.caller) === lc(caller))
  if (mine) list = list.filter((c) => lc(c.caller) === mine || idx.buyers.get(c.id)?.has(mine))
  if (q) {
    list = list.filter((c) => {
      const t = idx.tokens.get(lc(c.token)) || {}
      const name = idx.names.get(lc(c.caller)) || ""
      return lc(c.caller).startsWith(q) || name.toLowerCase().includes(q) || (t.symbol || "").toLowerCase().includes(q) || (t.name || "").toLowerCase().includes(q) || lc(c.token).startsWith(q)
    })
  }
  const rankOf = (c) => callerSummary(c.caller).skill ?? 0
  const sorts = {
    ending: (a, b) => (live(a) === live(b) ? (live(a) ? a.expiry - b.expiry : b.expiry - a.expiry) : live(a) ? -1 : 1),
    newest: (a, b) => b.postedAt - a.postedAt,
    best: (a, b) => rankOf(b) - rankOf(a) || a.expiry - b.expiry,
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
    hit: (a, b) => (b.hitRate ?? -1) - (a.hitRate ?? -1) || b.settled - a.settled,
    bold: (a, b) => (b.avgMoveBps ?? -1) - (a.avgMoveBps ?? -1) || byRank(a, b),
    calls: (a, b) => b.posted - a.posted || byRank(a, b),
    earned: (a, b) => b.earned - a.earned || byRank(a, b),
    new: (a, b) => b.firstAt - a.firstAt
  }
  list = [...list].sort(sorts[p.get("sort")] || sorts.rank)
  const offset = Math.max(0, Number(p.get("offset")) || 0)
  const limit = Math.min(100, Math.max(1, Number(p.get("limit")) || 30))
  return { total: list.length, offset, items: list.slice(offset, offset + limit) }
}

function tokenList(p) {
  const q = (p.get("q") || "").trim().toLowerCase()
  let list = [...idx.tokens.values()].filter((t) => t.fourMeme)
  if (q) list = list.filter((t) => t.symbol.toLowerCase().includes(q) || (t.name || "").toLowerCase().includes(q) || lc(t.token).startsWith(q))
  return list.sort((a, b) => (b.openCalls || 0) - (a.openCalls || 0) || a.symbol.localeCompare(b.symbol)).slice(0, 50)
}

// ---------------------------------------------------------------- link previews

// The page served for a shared link, with the meta that Telegram, X and LINE read. The app itself then opens the call.
function pageWithMeta(meta) {
  let page = readFileSync(join(DIST, "index.html"), "utf8")
  const tags = [
    ["property", "og:type", "website"],
    ["property", "og:site_name", "Sealed Calls"],
    ["property", "og:title", meta.title],
    ["property", "og:description", meta.description],
    ["property", "og:url", meta.url],
    ["property", "og:image", meta.image],
    ["property", "og:image:width", "1200"],
    ["property", "og:image:height", "630"],
    ["name", "twitter:card", "summary_large_image"],
    ["name", "twitter:title", meta.title],
    ["name", "twitter:description", meta.description],
    ["name", "twitter:image", meta.image]
  ].map(([k, n, v]) => `<meta ${k}="${n}" content="${html(v)}">`)
  if (meta.title !== SITE_META.title) page = page.replace(/<title>[^<]*<\/title>/, `<title>${html(meta.title)} · Sealed Calls</title>`)
  page = page.replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${html(meta.description)}">`)
  return page.replace("</head>", `${tags.join("\n")}\n</head>`)
}
const SITE_META = {
  title: "Sealed Calls · Four.meme calls you pay for only when they are right",
  description: "Encrypted memecoin calls for Four.meme tokens on BNB Chain, with Zama FHE. Unlock a call for a small BNB price; if it is not at its target when it ends, you get your BNB back automatically.",
  url: PUBLIC_URL + "/",
  image: PUBLIC_URL + "/og/site.png"
}

// A call shared seconds after posting may be newer than the index: read the chain once more before answering, so the
// first link preview (which Telegram and X keep) is the call's and not the site's.
async function callNow(id) {
  if (!idx.calls.has(id) && !process.env.DEMO_FAKE) await refresh()
  return idx.calls.get(id)
}

// Preview images, cached by what they show. A changed status gives a new image URL, so shared links update.
const imageCache = new Map()
const previewKey = (c) => [c.id, c.status, c.revealed ? 1 : 0, c.callerName, c.callerRecord?.right, c.callerRecord?.wrong, c.expiry > Date.now() / 1000 ? 1 : 0].join(":")
async function previewImage(key, make) {
  if (!imageCache.has(key)) {
    imageCache.set(key, make().catch((e) => (imageCache.delete(key), Promise.reject(e))))
    if (imageCache.size > 300) imageCache.delete(imageCache.keys().next().value)
  }
  return imageCache.get(key)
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
    if (!idx.updatedAt && !process.env.DEMO_FAKE) await refresh()
    if (!idx.updatedAt) return sendJson(req, res, 502, { error: "Could not read BNB Chain testnet right now. Try again in a minute." })
    const base = { market: MARKET, priceBook: PRICEBOOK, now: Math.floor(Date.now() / 1000), updatedAt: idx.updatedAt }
    if (url.pathname === "/api/summary") return sendJson(req, res, 200, { ...base, totals: idx.totals, tokens: tokenList(new URLSearchParams()) })
    if (url.pathname === "/api/calls") return sendJson(req, res, 200, { ...base, ...queryCalls(url.searchParams) })
    if (url.pathname === "/api/callers") return sendJson(req, res, 200, { ...base, ...queryCallers(url.searchParams) })
    if (url.pathname === "/api/tokens") return sendJson(req, res, 200, { ...base, items: tokenList(url.searchParams) })
    let m = url.pathname.match(/^\/api\/caller\/(0x[0-9a-fA-F]{40})$/)
    if (m) return sendJson(req, res, 200, { ...base, caller: callerSummary(m[1]) })
    m = url.pathname.match(/^\/api\/call\/(\d{1,9})$/)
    if (m) {
      const c = await callNow(Number(m[1]))
      const viewer = isAddress(url.searchParams.get("viewer") || "") ? lc(url.searchParams.get("viewer")) : null
      return c ? sendJson(req, res, 200, { ...base, call: present(c, viewer) }) : sendJson(req, res, 404, { ...base, error: "No call with this number yet." })
    }
    m = url.pathname.match(/^\/api\/token\/(0x[0-9a-fA-F]{40})$/)
    if (m) {
      // Any address: says whether the relay will price it (a Four.meme token on mainnet) and its live price.
      const fourMeme = process.env.DEMO_FAKE ? null : await mainnetToken(m[1])
      const price = fourMeme ? await livePrice(m[1]) : null
      return sendJson(req, res, 200, { ...base, token: m[1], fourMeme, price, openCalls: idx.tokens.get(lc(m[1]))?.openCalls || 0 })
    }
    return sendJson(req, res, 404, { error: "unknown endpoint" })
  }
  const share = url.pathname.match(/^\/c\/(\d{1,9})\/?$/)
  const og = url.pathname.match(/^\/og\/(\d{1,9}|site)\.png$/)
  if (share || og || url.pathname === "/" || url.pathname === "/index.html") {
    if (!idx.updatedAt && !process.env.DEMO_FAKE) await refresh()
    const c = share || og ? await callNow(Number((share || og)[1])) : null
    if (og) {
      if (og[1] !== "site" && !c) {
        res.writeHead(404, HEADERS)
        return res.end("not found")
      }
      try {
        const png = await (c ? previewImage(previewKey(present(c)), () => callImage(present(c))) : previewImage("site", siteImage))
        res.writeHead(200, { ...HEADERS, "Content-Type": "image/png", "Cache-Control": "public, max-age=300", "Cross-Origin-Resource-Policy": "cross-origin" })
        return res.end(png)
      } catch (e) {
        console.error("preview image error", String(e.message).slice(0, 200))
        res.writeHead(500, HEADERS)
        return res.end("preview failed")
      }
    }
    const meta = c ? { ...callMeta(present(c)), url: `${PUBLIC_URL}/c/${c.id}`, image: `${PUBLIC_URL}/og/${c.id}.png?v=${encodeURIComponent(previewKey(present(c)).split(":").slice(1).join("-"))}` } : SITE_META
    res.writeHead(200, { ...HEADERS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" })
    return res.end(pageWithMeta(meta))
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
}).listen(PORT, "127.0.0.1", () => console.log("sealed calls site on", PORT, "market", MARKET, "price book", PRICEBOOK))

// DEMO_FAKE=N fills the index with N synthetic calls instead of reading the chain, to check paging, sorting and search
// at a scale the testnet demo does not have. Never set it on the public site.
if (process.env.DEMO_FAKE) {
  const n = Number(process.env.DEMO_FAKE)
  let seed = 42
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const t0 = Math.floor(Date.now() / 1000)
  const syms = ["BLIQ", "OPBNB", "太羊", "RoboClaw", "PEPE4", "吉祥羊", "MOONCAT", "BR"]
  syms.forEach((s, i) => {
    const token = `0x${(i + 1).toString(16).padStart(4, "0")}${"aa".repeat(16)}4444`
    idx.tokens.set(lc(token), { token, symbol: s, name: `${s} token`, quoteSymbol: i % 3 === 2 ? "USDT" : "BNB", graduated: i % 4 === 3, fourMeme: true, price: 1e-8 * (1 + i), updatedAt: t0 })
  })
  const feeds = [...idx.tokens.values()]
  const callers = Array.from({ length: Math.max(5, Math.round(n / 8)) }, (_, i) => `0x${(i + 1).toString(16).padStart(4, "0")}${"ab".repeat(18)}`)
  const skill = callers.map(() => 0.2 + rnd() * 0.6)
  callers.forEach((a, i) => i % 3 !== 2 && idx.names.set(lc(a), ["Moon", "Candle", "Whale", "月線", "Kai", "Lin", "Delta", "Sigma"][i % 8] + (i + 1)))
  for (let i = 0; i < n; i++) {
    const k = Math.floor(rnd() ** 1.6 * callers.length)
    const t = feeds[i % feeds.length]
    const postedAt = t0 - Math.floor(rnd() * 20 * 86400)
    const expiry = postedAt + [3600, 6 * 3600, 86400, 3 * 86400][Math.floor(rnd() * 4)]
    const live = expiry > t0
    const up = rnd() < 0.5
    const moveBps = 500 + Math.floor(rnd() * 4000)
    const entry = t.price * (0.6 + rnd() * 0.8)
    const right = rnd() < skill[k]
    const sign = (up ? 1 : -1) * (right ? 1 : -1)
    const exit = live ? null : entry * (1 + sign * (moveBps / 10000) * (right ? 1.2 : rnd() * 0.9))
    const price = [0.002, 0.003, 0.005, 0.01][Math.floor(rnd() * 4)]
    idx.calls.set(i, {
      id: i, caller: callers[k], token: t.token, asset: t.symbol, quoteSymbol: t.quoteSymbol, postedAt, expiry, price,
      priceWei: String(BigInt(Math.round(price * 1e6)) * 10n ** 12n), bond: Math.max(price, 0.002), buyers: Math.floor(rnd() * 12),
      status: live ? "Open" : rnd() < 0.03 ? "Void" : right ? "Right" : "Wrong", entryPrice: entry, exitPrice: exit,
      revealed: live ? null : { up, moveBps }, handles: { up: "0x" + "0".repeat(64), moveBps: "0x" + "0".repeat(64), right: "0x" + "0".repeat(64) }
    })
  }
  derive()
  console.log("demo index:", n, "calls,", callers.length, "callers")
} else {
  await refresh()
  setInterval(refresh, 15_000)
}
