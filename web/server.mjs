// Sealed Calls demo site: serves the built front-end and a cached read-only view of the contract.
import { createServer } from "node:http"
import { readFileSync, existsSync, statSync } from "node:fs"
import { extname, join, normalize } from "node:path"
import { createPublicClient, http, parseAbiItem } from "viem"
import { bscTestnet } from "viem/chains"
import { MARKET, RPC, FEEDS, STATUS } from "./src/config.js"

const PORT = Number(process.env.PORT || 5058)
const DIST = new URL("./dist/", import.meta.url).pathname
const abi = JSON.parse(readFileSync(new URL("../artifacts/contracts/SealedCalls.sol/SealedCalls.json", import.meta.url))).abi
const feedAbi = [parseAbiItem("function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)")]
const client = createPublicClient({ chain: bscTestnet, transport: http(RPC, { timeout: 15_000 }) })

const finalCalls = new Map() // settled calls never change again
let cache = { at: 0, body: null }

async function readState() {
  const count = Number(await client.readContract({ address: MARKET, abi, functionName: "callCount" }))
  const ids = [...Array(count).keys()].filter((i) => !finalCalls.has(i))
  const fresh = ids.length
    ? await client.multicall({ contracts: ids.map((i) => ({ address: MARKET, abi, functionName: "getCall", args: [BigInt(i)] })), allowFailure: false })
    : []
  ids.forEach((i, k) => {
    const c = fresh[k]
    const call = {
      id: i,
      caller: c.caller,
      feed: c.feed,
      asset: FEEDS[c.feed] || c.feed,
      postedAt: Number(c.postedAt),
      expiry: Number(c.expiry),
      price: Number(c.price) / 1e6,
      bond: Number(c.bond) / 1e6,
      buyers: c.buyers,
      status: STATUS[c.status],
      entryPrice: c.entryPrice ? Number(c.entryPrice) / 1e8 : null,
      exitPrice: c.exitPrice ? Number(c.exitPrice) / 1e8 : null,
      handles: { up: c.up, moveBps: c.moveBps, right: c.right }
    }
    if (["Right", "Wrong", "Void"].includes(call.status)) finalCalls.set(i, call)
    else fresh[k] = call
  })
  const calls = [...Array(count).keys()].map((i) => finalCalls.get(i) ?? fresh[ids.indexOf(i)])
  const callers = [...new Set(calls.map((c) => c.caller))]
  const records = callers.length
    ? await client.multicall({ contracts: callers.map((a) => ({ address: MARKET, abi, functionName: "recordOf", args: [a] })), allowFailure: false })
    : []
  const feedEntries = Object.entries(FEEDS)
  const latest = await client.multicall({ contracts: feedEntries.map(([a]) => ({ address: a, abi: feedAbi, functionName: "latestRoundData" })), allowFailure: true })
  const prices = Object.fromEntries(
    feedEntries.map(([a, name], k) => [name, latest[k].status === "success" ? { price: Number(latest[k].result[1]) / 1e8, updatedAt: Number(latest[k].result[3]) } : null])
  )
  const sum = (f) => calls.reduce((s, c) => s + f(c), 0)
  return {
    market: MARKET,
    now: Math.floor(Date.now() / 1000),
    calls: calls.reverse(),
    callers: callers.map((a, k) => ({ address: a, ...records[k] })),
    prices,
    totals: {
      calls: count,
      right: sum((c) => (c.status === "Right" ? 1 : 0)),
      wrong: sum((c) => (c.status === "Wrong" ? 1 : 0)),
      refunded: sum((c) => (c.status === "Wrong" || c.status === "Void" ? c.price * c.buyers : 0)),
      burned: sum((c) => (c.status === "Wrong" ? c.bond : 0)),
      paidToCallers: sum((c) => (c.status === "Right" ? c.price * c.buyers * 0.9 : 0))
    }
  }
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" }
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
}).listen(PORT, "127.0.0.1", () => console.log("sealed calls site on", PORT))
