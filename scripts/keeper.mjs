// Settlement keeper for Sealed Calls (BSC testnet). Anyone could run this; it only calls public functions:
// - touch: while a call runs (and up to 1 h after expiry), submit the Chainlink round with the highest and the lowest
//   price since entry whenever they are new extremes. Both sides are always submitted, so touches say nothing about
//   a call's direction.
// - settle (after expiry + 1 h, with the first round after posting and after expiry), finalize (with the KMS-signed
//   public decryption of the result and of the call, which publishes the call), voidWithoutPrice, reveal for a void
//   call, and refund for every buyer of a wrong or void call.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { parseAbiItem } from "viem"
import { MARKET, marketAbi, publicClient, walletFor, accountFor, getFhevm, send } from "./lib.mjs"

const START_BLOCK = BigInt(process.env.START_BLOCK || 0)
const LOG_CHUNK = 5000n
const STATE = new URL(`./keeper-state-${MARKET.toLowerCase()}.json`, import.meta.url)
const TOUCH_GRACE = 3600n
const MAX_ROUND_DELAY = 7200n
const Status = ["Open", "Settling", "Right", "Wrong", "Void"]
const feedAbi = [
  parseAbiItem("function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"),
  parseAbiItem("function getRoundData(uint80) view returns (uint80,int256,uint256,uint256,uint80)")
]
const boughtEvent = parseAbiItem("event Bought(uint256 indexed id, address indexed buyer)")
const heldEvent = parseAbiItem("event PaymentHeld(address indexed account, uint256 amount)")
const keeper = accountFor("KEEPER")
const wallet = walletFor(keeper)
const log = (...a) => console.log(new Date().toISOString(), ...a)

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE)) : { cursor: String(START_BLOCK), buyers: {} }
const save = () => writeFileSync(STATE, JSON.stringify({ ...state, done: [...done] }, null, 1))
const MASK = (1n << 64n) - 1n

// ---------------------------------------------------------------- Chainlink rounds, cached per feed

const roundCache = new Map() // feed -> Map(roundId -> { price, at })

async function roundsBetween(feed, fromId, toId) {
  let m = roundCache.get(feed)
  if (!m) roundCache.set(feed, (m = new Map()))
  const missing = []
  for (let r = fromId; r <= toId; r++) if (!m.has(r)) missing.push(r)
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100)
    const res = await publicClient.multicall({ contracts: batch.map((r) => ({ address: feed, abi: feedAbi, functionName: "getRoundData", args: [r] })), allowFailure: true })
    batch.forEach((r, k) => res[k].status === "success" && m.set(r, { price: res[k].result[1], at: res[k].result[3] }))
  }
  const out = []
  for (let r = fromId; r <= toId; r++) if (m.has(r)) out.push({ id: r, ...m.get(r) })
  return out
}

async function latestRound(feed) {
  const l = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" })
  return { id: l[0], at: l[3] }
}

// First round of the feed's current phase updated strictly after t, or null if none yet.
async function firstRoundAfter(feed, t) {
  const latest = await latestRound(feed)
  if (latest.at <= t) return null
  const phase = latest.id >> 64n
  let lo = 1n
  let hi = latest.id & MASK
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    const [r] = await roundsBetween(feed, (phase << 64n) | mid, (phase << 64n) | mid)
    if (r && r.at > t) hi = mid
    else lo = mid + 1n
  }
  return (phase << 64n) | lo
}

// ---------------------------------------------------------------- events

async function syncLogs() {
  const head = await publicClient.getBlockNumber()
  let from = BigInt(state.cursor)
  while (from <= head) {
    const to = from + LOG_CHUNK - 1n > head ? head : from + LOG_CHUNK - 1n
    const [bought, held] = await Promise.all([
      publicClient.getLogs({ address: MARKET, event: boughtEvent, fromBlock: from, toBlock: to }),
      publicClient.getLogs({ address: MARKET, event: heldEvent, fromBlock: from, toBlock: to })
    ])
    for (const l of bought) {
      const id = String(l.args.id)
      state.buyers[id] ??= []
      if (!state.buyers[id].includes(l.args.buyer)) state.buyers[id].push(l.args.buyer)
    }
    for (const l of held) log("payment held for", l.args.account, String(l.args.amount), "wei (claimable with withdraw)", l.transactionHash)
    from = to + 1n
    state.cursor = String(from)
  }
  save()
}

// ---------------------------------------------------------------- per call

async function touchExtremes(id, c) {
  const entryRound = await firstRoundAfter(c.feed, c.postedAt)
  if (!entryRound) return
  const [entry] = await roundsBetween(c.feed, entryRound, entryRound)
  if (!entry || entry.at > c.postedAt + MAX_ROUND_DELAY || entry.at >= c.expiry) return // stale entry: settlement voids it
  const latest = await latestRound(c.feed)
  if ((latest.id >> 64n) !== (entryRound >> 64n)) return // phase change: leave it to settlement
  const window = (await roundsBetween(c.feed, entryRound + 1n, latest.id)).filter((r) => r.at > entry.at && r.at <= c.expiry && r.price > 0n)
  if (!window.length) return
  const high = c.entryAt ? c.high : entry.price
  const low = c.entryAt ? c.low : entry.price
  const max = window.reduce((a, b) => (b.price > a.price ? b : a))
  const min = window.reduce((a, b) => (b.price < a.price ? b : a))
  for (const [side, r, better] of [["high", max, max.price > high], ["low", min, min.price < low]]) {
    if (!better) continue
    const tx = await send(wallet, { address: MARKET, abi: marketAbi, functionName: "touch", args: [id, entryRound, r.id] })
    log(id, "touch", side, String(r.price), "round", String(r.id & MASK), tx.hash, "gas", tx.gasUsed)
  }
}

const done = new Set(state.done ?? []) // calls with nothing left to do: settled, published and refunded

async function tick() {
  await syncLogs()
  const now = (await publicClient.getBlock()).timestamp
  const count = Number(await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "callCount" }))
  const ids = []
  for (let i = 0; i < count; i++) if (!done.has(i)) ids.push(BigInt(i))
  const calls = []
  for (let k = 0; k < ids.length; k += 200) {
    const batch = ids.slice(k, k + 200)
    const res = await publicClient.multicall({ contracts: batch.map((id) => ({ address: MARKET, abi: marketAbi, functionName: "getCall", args: [id] })), allowFailure: false })
    batch.forEach((id, j) => calls.push([id, res[j]]))
  }
  for (const [id, c] of calls) {
    const status = Status[c.status]
    try {
      if (status === "Open" && now <= c.expiry + TOUCH_GRACE) {
        await touchExtremes(id, c)
      } else if (status === "Open") {
        const exitRound = await firstRoundAfter(c.feed, c.expiry)
        if (!exitRound) {
          if (now > c.expiry + MAX_ROUND_DELAY) log(id, "voidWithoutPrice", (await send(wallet, { address: MARKET, abi: marketAbi, functionName: "voidWithoutPrice", args: [id] })).hash)
          continue
        }
        const entryRound = await firstRoundAfter(c.feed, c.postedAt)
        const r = await send(wallet, { address: MARKET, abi: marketAbi, functionName: "settle", args: [id, entryRound, exitRound] })
        log(id, "settle", r.hash, "gas", r.gasUsed)
      } else if (status === "Settling") {
        const res = await getFhevm().decryptPublicValuesWithSignatures({ encryptedValues: [c.right, c.up, c.moveBps] })
        const a = res.checkSignaturesArgs
        const r = await send(wallet, { address: MARKET, abi: marketAbi, functionName: "finalize", args: [id, a.abiEncodedCleartexts, a.decryptionProof] })
        const [right, up, move] = res.clearValues.map((v) => v.value)
        log(id, "finalize", right ? "RIGHT" : "WRONG", `call was ${up ? "up" : "down"} ${Number(move) / 100}%`, r.hash, "gas", r.gasUsed)
      } else if (status === "Right") {
        done.add(Number(id))
      } else if (status === "Wrong" || status === "Void") {
        if (status === "Void" && !c.revealed) {
          const res = await getFhevm().decryptPublicValuesWithSignatures({ encryptedValues: [c.up, c.moveBps] })
          const a = res.checkSignaturesArgs
          log(id, "reveal", (await send(wallet, { address: MARKET, abi: marketAbi, functionName: "reveal", args: [id, a.abiEncodedCleartexts, a.decryptionProof] })).hash)
        }
        let pending = 0
        for (const buyer of state.buyers[String(id)] ?? []) {
          const refunded = await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "refunded", args: [id, buyer] })
          if (!refunded) {
            pending++
            log(id, "refund", buyer, (await send(wallet, { address: MARKET, abi: marketAbi, functionName: "refund", args: [id, buyer] })).hash)
          }
        }
        // Buyers are final once the call is no longer Open, so a call with every refund sent is finished.
        if (!pending && (status === "Wrong" || c.revealed)) done.add(Number(id))
      }
    } catch (e) {
      log(id, status, "error:", String(e.shortMessage || e.message).split("\n")[0].slice(0, 200))
    }
  }
}

const once = process.argv.includes("--once")
const INTERVAL_MS = Number(process.env.KEEPER_INTERVAL_MS || 120_000)
do {
  try {
    await tick()
  } catch (e) {
    log("tick error:", String(e.shortMessage || e.message).split("\n")[0].slice(0, 200))
  }
  if (!once) await new Promise((r) => setTimeout(r, INTERVAL_MS))
} while (!once)
process.exit(0)
