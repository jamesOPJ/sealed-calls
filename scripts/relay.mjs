// Price relay: copies Four.meme token prices from BNB Chain mainnet into the PriceBook contract on BNB Chain testnet,
// where the Zama protocol runs. This is the one trusted part of Sealed Calls; it is kept small and checkable:
// - a call is judged on two prices only, the first round after it was posted and the first round after it ended,
//   so the relay pushes exactly then: within a loop (about 15 s) of a post and of an end, by a fixed rule;
// - every round records the mainnet block it was read at, so anyone can re-read that block and compare;
// - tokens due in the same loop go in one transaction (up to 40), read at one mainnet block;
// - there is no list of tokens: any token address can be called. The relay prices it only if it is a Four.meme token
//   on mainnet (classic, or launched through OpenFour). A token it never prices gets no rounds, and the contract voids
//   and refunds its calls after 2 hours.
import { BaseError, createPublicClient, http } from "viem"
import { bsc } from "viem/chains"
import { MARKET, PRICEBOOK, marketAbi, priceBookAbi, publicClient, walletFor, accountFor, send } from "./lib.mjs"
import { loadState, saveState } from "./state.mjs"
import { priceReader, launchKind } from "./fourmeme-price.mjs"

const MAINNET_RPC = process.env.MAINNET_RPC || "https://bsc-rpc.publicnode.com"
const LOOP_MS = Number(process.env.RELAY_LOOP_MS || 15_000)
const MAX_TOKENS_PER_PUSH = Number(process.env.MAX_TOKENS_PER_PUSH || 40)
const MAX_ROUND_DELAY = 7200n
// A push not mined by then is replaced (same nonce, higher fee) with prices read again, not with the old ones.
const PUSH_TIMEOUT_MS = Number(process.env.PUSH_TIMEOUT_MS || 45_000)
const PUSH_MAX_FEE = 10_000_000_000n // 10 gwei; at the top a stuck push can no longer be replaced by a fresh price
// One relay can serve several markets that share the price book (an older deployment finishing its calls).
const MARKETS = (process.env.RELAY_MARKETS || MARKET).split(",").map((a) => a.trim()).filter(Boolean)
const STATE = new URL(`./relay-state-${PRICEBOOK.toLowerCase()}.json`, import.meta.url)

// Reads made at the same moment go out as one request (multicall).
const mainnet = createPublicClient({ chain: bsc, batch: { multicall: true }, transport: http(MAINNET_RPC, { timeout: 20_000 }) })
const relayer = accountFor("RELAYER")
const wallet = walletFor(relayer)
const log = (...a) => console.log(new Date().toISOString(), ...a)
const short = (e) => String(e.shortMessage || e.message).split("\n")[0].slice(0, 160)

// Only a cache: an unreadable file is started over.
const state = loadState(STATE, (s) => !Array.isArray(s)) ?? {}
state.rejected ??= {} // token -> { reason, at }: addresses that are not Four.meme tokens, skipped for REJECT_TTL
const REJECT_TTL = 6 * 3600 * 1000 // looked at again after this, in case Four.meme starts knowing them (as OpenFour did)
for (const [t, r] of Object.entries(state.rejected)) if (typeof r !== "object" || Date.now() - r.at > REJECT_TTL) delete state.rejected[t]
const save = () => saveState(STATE, state)
const mainnetPrice = priceReader(mainnet)

// A token needs a round when one of its unsettled calls has no round after its posting yet (its start price), or has
// ended with no round after its end yet (its end price). Calls more than 2 hours past their end are left to void.
async function tokensNeedingARound() {
  const now = BigInt(Math.floor(Date.now() / 1000))
  const open = []
  for (const market of MARKETS) {
    const count = Number(await publicClient.readContract({ address: market, abi: marketAbi, functionName: "callCount" }))
    for (let k = 0; k < count; k += 200) {
      const ids = [...Array(Math.min(200, count - k)).keys()].map((i) => BigInt(k + i))
      const calls = await publicClient.multicall({ contracts: ids.map((id) => ({ address: market, abi: marketAbi, functionName: "getCall", args: [id] })), allowFailure: false })
      for (const c of calls) if (c.status === 0 && now <= c.expiry + MAX_ROUND_DELAY) open.push(c)
    }
  }
  const tokens = [...new Set(open.map((c) => c.token.toLowerCase()))].filter((t) => !(state.rejected[t] && Date.now() - state.rejected[t].at < REJECT_TTL))
  if (!tokens.length) return []
  const latest = await publicClient.multicall({ contracts: tokens.map((t) => ({ address: PRICEBOOK, abi: priceBookAbi, functionName: "latestRoundData", args: [t] })), allowFailure: false })
  const due = []
  tokens.forEach((t, k) => {
    const lastAt = latest[k][3]
    const calls = open.filter((c) => c.token.toLowerCase() === t)
    const needsStart = calls.some((c) => lastAt <= c.postedAt)
    const needsEnd = calls.some((c) => now > c.expiry && lastAt <= c.expiry)
    // The newest post or end this price is for: it must come from a mainnet block after that moment.
    const after = calls.flatMap((c) => [c.postedAt, ...(c.expiry < now ? [c.expiry] : [])]).filter((at) => at >= lastAt).reduce((a, b) => (a > b ? a : b), 0n)
    if (needsStart || needsEnd) due.push({ token: t, why: needsStart ? "start" : "end", after })
  })
  return due
}

// Reading a token can fail for as long as its calls run (a paused token, an empty pair). Such a token waits longer after
// every failure, at most a minute, and every token that failed goes behind the others, so it can neither fill the batches
// nor slow them down. After a node's error (viem's own error class) it does not wait: that says nothing about the token.
const failures = new Map() // token -> { n, next }
const RETRY_MAX = 60_000
function failed(token, e) {
  const n = (failures.get(token)?.n ?? 0) + 1
  const wait = e instanceof BaseError ? 0 : Math.min(RETRY_MAX, LOOP_MS * 2 ** Math.min(n - 1, 5))
  failures.set(token, { n, next: Date.now() + wait })
  log("price read failed", `(${n}x, retried in ${Math.round(Math.max(wait, LOOP_MS) / 1000)} s)`, token, short(e))
}

const MAX_ANSWER = 2n ** 255n - 1n
// One token at one mainnet block: its price, or null when it gets none this time.
async function priceOf({ token, why }, block) {
  try {
    if (!(await launchKind(mainnet, token, block)).kind) {
      state.rejected[token] = { reason: "not a Four.meme token", at: Date.now() }
      save()
      log("not a Four.meme token, never priced:", token)
      return null
    }
    const price = await mainnetPrice(token, block)
    if (price <= 0n || price > MAX_ANSWER) throw new Error("price out of range")
    log("due", why, token, String(price))
    return price
  } catch (e) {
    failed(token, e) // a token that stays unpriceable voids after 2 hours
    return null
  }
}

async function pushDue() {
  const due = await tokensNeedingARound()
  for (const t of failures.keys()) if (!due.some((d) => d.token === t)) failures.delete(t)
  const ready = due.filter((d) => Date.now() >= (failures.get(d.token)?.next ?? 0)).sort((x, y) => (failures.get(x.token)?.n ?? 0) - (failures.get(y.token)?.n ?? 0))
  // Every token that is due gets its turn, a batch at a time; each batch is read at one fresh mainnet block.
  for (let k = 0; k < ready.length; k += MAX_TOKENS_PER_PUSH) {
    const chunk = ready.slice(k, k + MAX_TOKENS_PER_PUSH)
    let head = await mainnet.getBlock()
    for (let i = 0; i < 5 && chunk.some((d) => head.timestamp <= d.after); i++) {
      await new Promise((r) => setTimeout(r, 1000)) // the next blocks are seconds away
      head = await mainnet.getBlock()
    }
    const block = head.number
    const batch = chunk.filter((d) => head.timestamp > d.after) // the rest: next loop
    if (!batch.length) continue
    const prices = await Promise.all(batch.map((d) => priceOf(d, block)))
    const tokens = batch.map((d) => d.token).filter((_, i) => prices[i] !== null)
    if (!tokens.length) continue
    try {
      const r = await send(wallet, { address: PRICEBOOK, abi: priceBookAbi, functionName: "push", args: [tokens, prices.filter((p) => p !== null), block] }, { timeout: PUSH_TIMEOUT_MS, rebid: false, step: 25n, maxFee: PUSH_MAX_FEE })
      for (const t of tokens) failures.delete(t)
      log("pushed", tokens.length, "token(s) at mainnet block", String(block), r.hash, "gas", r.gasUsed)
    } catch (e) {
      log("push failed (retried next loop, after the others)", tokens.length, "token(s)", short(e))
      for (const t of tokens) failures.set(t, { n: (failures.get(t)?.n ?? 0) + 1, next: 0 })
    }
  }
}

const once = process.argv.includes("--once")
do {
  try {
    await pushDue()
  } catch (e) {
    log("loop error:", short(e))
  }
  if (!once) await new Promise((r) => setTimeout(r, LOOP_MS))
} while (!once)
process.exit(0)
