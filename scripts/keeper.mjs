// Settlement keeper for Sealed Calls (BSC testnet). Anyone could run this; it only calls the public functions:
// settle (with the first Chainlink round after posting and after expiry), finalize (with the KMS-signed public
// decryption of the result), voidWithoutPrice, and refund for every buyer of a wrong or void call.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { parseAbiItem } from "viem"
import { MARKET, marketAbi, publicClient, walletFor, accountFor, getFhevm, send } from "./lib.mjs"

const START_BLOCK = 149223800n
const LOG_CHUNK = 5000n
const STATE = new URL("./keeper-state.json", import.meta.url)
const MAX_ROUND_DELAY = 7200n
const Status = ["Open", "Settling", "Right", "Wrong", "Void"]
const feedAbi = [
  parseAbiItem("function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"),
  parseAbiItem("function getRoundData(uint80) view returns (uint80,int256,uint256,uint256,uint80)")
]
const boughtEvent = parseAbiItem("event Bought(uint256 indexed id, address indexed buyer)")
const keeper = accountFor("KEEPER")
const wallet = walletFor(keeper)
const log = (...a) => console.log(new Date().toISOString(), ...a)

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE)) : { cursor: String(START_BLOCK), buyers: {} }
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1))

async function updatedAt(feed, roundId) {
  try {
    const r = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "getRoundData", args: [roundId] })
    return r[3]
  } catch {
    return 0n
  }
}

// First round of the feed's current phase updated strictly after t, or null if none yet.
async function firstRoundAfter(feed, t) {
  const latest = await publicClient.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" })
  if (latest[3] <= t) return null
  const phase = latest[0] >> 64n
  let lo = 1n
  let hi = latest[0] & ((1n << 64n) - 1n)
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if ((await updatedAt(feed, (phase << 64n) | mid)) > t) hi = mid
    else lo = mid + 1n
  }
  return (phase << 64n) | lo
}

async function syncBuyers() {
  const head = await publicClient.getBlockNumber()
  let from = BigInt(state.cursor)
  while (from <= head) {
    const to = from + LOG_CHUNK - 1n > head ? head : from + LOG_CHUNK - 1n
    const logs = await publicClient.getLogs({ address: MARKET, event: boughtEvent, fromBlock: from, toBlock: to })
    for (const l of logs) {
      const id = String(l.args.id)
      state.buyers[id] ??= []
      if (!state.buyers[id].includes(l.args.buyer)) state.buyers[id].push(l.args.buyer)
    }
    from = to + 1n
    state.cursor = String(from)
  }
  save()
}

async function tick() {
  await syncBuyers()
  const now = (await publicClient.getBlock()).timestamp
  const count = await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "callCount" })
  for (let id = 0n; id < count; id++) {
    const c = await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "getCall", args: [id] })
    const status = Status[c.status]
    try {
      if (status === "Open" && now > c.expiry) {
        const exitRound = await firstRoundAfter(c.feed, c.expiry)
        if (!exitRound) {
          if (now > c.expiry + MAX_ROUND_DELAY) log(id, "voidWithoutPrice", (await send(wallet, { address: MARKET, abi: marketAbi, functionName: "voidWithoutPrice", args: [id] })).hash)
          continue
        }
        const entryRound = await firstRoundAfter(c.feed, c.postedAt)
        const r = await send(wallet, { address: MARKET, abi: marketAbi, functionName: "settle", args: [id, entryRound, exitRound] })
        log(id, "settle", r.hash, "gas", r.gasUsed)
      } else if (status === "Settling") {
        const res = await getFhevm().decryptPublicValuesWithSignatures({ encryptedValues: [c.right] })
        const a = res.checkSignaturesArgs
        const r = await send(wallet, { address: MARKET, abi: marketAbi, functionName: "finalize", args: [id, a.abiEncodedCleartexts, a.decryptionProof] })
        log(id, "finalize", res.clearValues[0].value ? "RIGHT" : "WRONG", r.hash, "gas", r.gasUsed)
      } else if (status === "Wrong" || status === "Void") {
        for (const buyer of state.buyers[String(id)] ?? []) {
          const done = await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "refunded", args: [id, buyer] })
          if (!done) log(id, "refund", buyer, (await send(wallet, { address: MARKET, abi: marketAbi, functionName: "refund", args: [id, buyer] })).hash)
        }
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
