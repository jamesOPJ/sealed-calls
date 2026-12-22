// Settlement keeper for Sealed Calls (BSC testnet). Anyone could run this; it only calls public functions:
// settle (after expiry, with the first price round after posting and the first after expiry), finalize (with the
// KMS-signed public decryption of the result and of the call, which publishes the call), voidWithoutPrice, reveal for
// a void call, and refund for every buyer of a wrong or void call.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { parseAbiItem } from "viem"
import { MARKET, PRICEBOOK, marketAbi, priceBookAbi, publicClient, walletFor, accountFor, getFhevm, send } from "./lib.mjs"

const START_BLOCK = BigInt(process.env.START_BLOCK || 0)
const LOG_CHUNK = 5000n
// Each round reads the last few minutes again: a node that lags behind the head answers "no events" for blocks it has
// not seen yet, and a purchase skipped that way would never be refunded.
const OVERLAP = 1000n
const STATE = new URL(`./keeper-state-${MARKET.toLowerCase()}.json`, import.meta.url)
const MAX_ROUND_DELAY = 7200n
const Status = ["Open", "Settling", "Right", "Wrong", "Void"]
const boughtEvent = parseAbiItem("event Bought(uint256 indexed id, address indexed buyer)")
const heldEvent = parseAbiItem("event PaymentHeld(address indexed account, uint256 amount)")
const keeper = accountFor("KEEPER")
const wallet = walletFor(keeper)
const log = (...a) => console.log(new Date().toISOString(), ...a)

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE)) : { cursor: String(START_BLOCK), buyers: {} }
const save = () => writeFileSync(STATE, JSON.stringify({ ...state, done: [...done] }, null, 1))

// ---------------------------------------------------------------- price rounds, cached per token

const roundCache = new Map() // token -> Map(roundId -> updatedAt); rounds never change once pushed

async function roundAt(token, id) {
  let m = roundCache.get(token)
  if (!m) roundCache.set(token, (m = new Map()))
  if (!m.has(id)) {
    const r = await publicClient.readContract({ address: PRICEBOOK, abi: priceBookAbi, functionName: "getRoundData", args: [token, id] })
    m.set(id, r[3])
  }
  return m.get(id)
}

// First round of the token updated strictly after t, or null if none yet. Round ids are 1..latest, in time order.
async function firstRoundAfter(token, t) {
  const latest = await publicClient.readContract({ address: PRICEBOOK, abi: priceBookAbi, functionName: "latestRoundData", args: [token] })
  if (latest[0] === 0n || latest[3] <= t) return null
  let lo = 1n
  let hi = latest[0]
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if ((await roundAt(token, mid)) > t) hi = mid
    else lo = mid + 1n
  }
  return lo
}

// ---------------------------------------------------------------- events

function addBuyers(logs) {
  for (const l of logs) {
    const id = String(l.args.id)
    state.buyers[id] ??= []
    if (!state.buyers[id].includes(l.args.buyer)) state.buyers[id].push(l.args.buyer)
  }
}
const heldSeen = new Set()

async function syncLogs() {
  const head = await publicClient.getBlockNumber()
  let from = BigInt(state.cursor) - OVERLAP
  if (from < START_BLOCK) from = START_BLOCK
  while (from <= head) {
    const to = from + LOG_CHUNK - 1n > head ? head : from + LOG_CHUNK - 1n
    const [bought, held] = await Promise.all([
      publicClient.getLogs({ address: MARKET, event: boughtEvent, fromBlock: from, toBlock: to }),
      publicClient.getLogs({ address: MARKET, event: heldEvent, fromBlock: from, toBlock: to })
    ])
    addBuyers(bought)
    for (const l of held) {
      const key = `${l.transactionHash}:${l.logIndex}`
      if (heldSeen.has(key)) continue
      heldSeen.add(key)
      log("payment held for", l.args.account, String(l.args.amount), "wei (claimable with withdraw)", l.transactionHash)
    }
    from = to + 1n
    if (from > BigInt(state.cursor)) state.cursor = String(from)
  }
  save()
}

// The contract counts a call's buyers. If fewer are known here, purchases were missed: read the Bought events of those
// calls again from the first block on. This runs after a round's settlements, a limited number of chunks per round, so
// it never holds up the other calls; once at the head it starts over after 10 minutes.
const RESCAN_CHUNKS = 100
let rescanFrom = START_BLOCK
let rescanAfter = 0 // ms
const missingBuyers = (id, c) => Number(c.buyers) - (state.buyers[String(id)] ?? []).length

async function findMissingBuyers(calls) {
  if (Date.now() < rescanAfter) return
  const ids = calls.map(([id]) => id)
  const head = await publicClient.getBlockNumber()
  log("calls", ids.join(", "), "have unknown buyers, reading purchases again from block", String(rescanFrom))
  for (let k = 0; k < RESCAN_CHUNKS && rescanFrom <= head; k++) {
    const to = rescanFrom + LOG_CHUNK - 1n > head ? head : rescanFrom + LOG_CHUNK - 1n
    addBuyers(await publicClient.getLogs({ address: MARKET, event: boughtEvent, args: { id: ids }, fromBlock: rescanFrom, toBlock: to }))
    rescanFrom = to + 1n
  }
  save()
  const left = calls.filter(([id, c]) => missingBuyers(id, c) > 0).map(([id]) => id)
  if (!left.length) rescanFrom = START_BLOCK
  else if (rescanFrom > head) {
    rescanFrom = START_BLOCK
    rescanAfter = Date.now() + 600_000
  }
  log(left.length ? `still unknown buyers on calls ${left.join(", ")}` : "all buyers found")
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
  const short = [] // finished calls with fewer known buyers than the contract counted
  for (const [id, c] of calls) {
    const status = Status[c.status]
    try {
      if (status === "Open" && now > c.expiry) {
        const exitRound = await firstRoundAfter(c.token, c.expiry)
        if (!exitRound) {
          if (now > c.expiry + MAX_ROUND_DELAY) log(id, "voidWithoutPrice", (await send(wallet, { address: MARKET, abi: marketAbi, functionName: "voidWithoutPrice", args: [id] })).hash)
          continue
        }
        const entryRound = await firstRoundAfter(c.token, c.postedAt)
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
        // Buyers are final once the call is no longer Open, so a call with every refund sent is finished, provided that
        // every buyer the contract counted is known.
        if (missingBuyers(id, c) > 0) short.push([id, c])
        else if (!pending && (status === "Wrong" || c.revealed)) done.add(Number(id))
      }
    } catch (e) {
      log(id, status, "error:", String(e.shortMessage || e.message).split("\n")[0].slice(0, 200))
    }
  }
  if (short.length) await findMissingBuyers(short)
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
