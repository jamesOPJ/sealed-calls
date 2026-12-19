// Price relay: copies Four.meme token prices from BNB Chain mainnet into the PriceBook contract on BNB Chain testnet,
// where the Zama protocol runs. This is the one trusted part of Sealed Calls; it is kept small and checkable:
// - a call is judged on two prices only, the first round after it was posted and the first round after it ended,
//   so the relay pushes exactly then: within a loop (about 15 s) of a post and of an end, by a fixed rule;
// - every round records the mainnet block it was read at, so anyone can re-read that block and compare;
// - all tokens due in a loop go in one transaction, read at one mainnet block;
// - there is no list of tokens: any token address can be called. The relay prices it only if it is a Four.meme token
//   on mainnet (classic, or launched through OpenFour). A token it never prices gets no rounds, and the contract voids
//   and refunds its calls after 2 hours.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { createPublicClient, http } from "viem"
import { bsc } from "viem/chains"
import { MARKET, PRICEBOOK, marketAbi, priceBookAbi, publicClient, walletFor, accountFor, send } from "./lib.mjs"
import { priceReader, launchKind } from "./fourmeme-price.mjs"

const MAINNET_RPC = process.env.MAINNET_RPC || "https://bsc-rpc.publicnode.com"
const LOOP_MS = Number(process.env.RELAY_LOOP_MS || 15_000)
const MAX_TOKENS_PER_PUSH = Number(process.env.MAX_TOKENS_PER_PUSH || 40)
const MAX_ROUND_DELAY = 7200n
// One relay can serve several markets that share the price book (an older deployment finishing its calls).
const MARKETS = (process.env.RELAY_MARKETS || MARKET).split(",").map((a) => a.trim()).filter(Boolean)
const STATE = new URL(`./relay-state-${PRICEBOOK.toLowerCase()}.json`, import.meta.url)

const mainnet = createPublicClient({ chain: bsc, transport: http(MAINNET_RPC, { timeout: 20_000 }) })
const relayer = accountFor("RELAYER")
const wallet = walletFor(relayer)
const log = (...a) => console.log(new Date().toISOString(), ...a)
const short = (e) => String(e.shortMessage || e.message).split("\n")[0].slice(0, 160)

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE)) : {}
state.rejected ??= {} // token -> { reason, at }: addresses that are not Four.meme tokens, skipped for REJECT_TTL
const REJECT_TTL = 6 * 3600 * 1000 // looked at again after this, in case Four.meme starts knowing them (as OpenFour did)
for (const [t, r] of Object.entries(state.rejected)) if (typeof r !== "object" || Date.now() - r.at > REJECT_TTL) delete state.rejected[t]
state.pools ??= {}
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1))
const pools = { get: (k) => state.pools[k], set: (k, v) => ((state.pools[k] = v), save()) }
const mainnetPrice = priceReader(mainnet, pools)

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
    if (needsStart || needsEnd) due.push({ token: t, why: needsStart ? "start" : "end" })
  })
  return due
}

async function pushDue() {
  const due = (await tokensNeedingARound()).slice(0, MAX_TOKENS_PER_PUSH)
  if (!due.length) return
  const block = await mainnet.getBlockNumber()
  const tokens = []
  const answers = []
  for (const { token, why } of due) {
    try {
      if (!(await launchKind(mainnet, token, block)).kind) {
        state.rejected[token] = { reason: "not a Four.meme token", at: Date.now() }
        save()
        log("not a Four.meme token, never priced:", token)
        continue
      }
      const price = await mainnetPrice(token, block)
      if (price <= 0n) throw new Error("price is zero")
      tokens.push(token)
      answers.push(price)
      log("due", why, token, String(price))
    } catch (e) {
      log("price read failed (retried next loop)", token, short(e)) // a token that stays unpriceable voids after 2 hours
    }
  }
  if (!tokens.length) return
  const r = await send(wallet, { address: PRICEBOOK, abi: priceBookAbi, functionName: "push", args: [tokens, answers, block] })
  log("pushed", tokens.length, "token(s) at mainnet block", String(block), r.hash, "gas", r.gasUsed)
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
