// Settlement keeper for Sealed Calls (BSC testnet). Anyone could run this; it only calls public functions:
// settle (after expiry, with the first price round after posting and the first after expiry), finalize (with the
// KMS-signed public decryption of the result and of the call, which publishes the call), voidWithoutPrice, reveal for
// a void call, and refund for every buyer of a wrong or void call.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { parseAbiItem } from "viem"
import { MARKET, PRICEBOOK, marketAbi, priceBookAbi, publicClient, walletFor, accountFor, getFhevm, send } from "./lib.mjs"

const START_BLOCK = BigInt(process.env.START_BLOCK || 0)
const LOG_CHUNK = 5000n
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
