// Demo caller: keeps one call running on the market, so a visitor always finds an open call to look at.
// It is the author's wallet, named "demo-caller" on-chain and labelled "demo (run by the author)" on the site.
// Every hour: if the demo caller has no call with at least MIN_LEFT_HOURS left, it posts a new HOURS-long call on the
// first token from DEMO_TOKENS that the relay can price and that it has no call running on. Direction and move are
// drawn at random (move: one of MOVES_BPS): this code is public, so any fixed pattern would give a sealed call away.
// The log never prints them. Its calls are ordinary calls: judged, published and refunded like any other.
import { randomInt } from "node:crypto"
import { createPublicClient, http } from "viem"
import { bsc } from "viem/chains"
import { MARKET, marketAbi, publicClient, walletFor, accountFor, getFhevm, handleOf, send } from "./lib.mjs"
import { priceReader } from "./fourmeme-price.mjs"

const HOURS = Number(process.env.HOURS || 24)
const MIN_LEFT_HOURS = Number(process.env.MIN_LEFT_HOURS || 2)
const MOVES_BPS = (process.env.MOVES_BPS || "300,500,800,1000,1500,2000").split(",").map(Number)
const PRICE = BigInt(Math.round(Number(process.env.PRICE || 0.002) * 1e18))
const NAME = process.env.DEMO_NAME || "demo-caller"
const LOOP_MS = Number(process.env.DEMO_LOOP_MS || 3_600_000)
// Four.meme tokens with trading on mainnet (classic on its curve, OpenFour, graduated); the first priceable one is used.
const TOKENS = (process.env.DEMO_TOKENS || "0xC8e565F255Ac8a44cbAa8b70EB8A450561D5FffF,0xb64228EBE88E610E7Ae284C04eE0803E53Dcffff,0x9dEAD401e93DcBeeeCf7052C5482ec369dA7fFff,0x86Bb94DdD16Efc8bc58e6b056e8df71D9e666429").split(",")

const demo = accountFor("DEMO")
const wallet = walletFor(demo)
const mainnet = createPublicClient({
  chain: bsc,
  transport: http(process.env.MAINNET_RPC || "https://bsc-rpc.publicnode.com", { timeout: 20_000 })
})
const mainnetPrice = priceReader(mainnet)
const log = (...a) => console.log(new Date().toISOString(), ...a)
const short = (e) =>
  String(e.shortMessage || e.message)
    .split("\n")[0]
    .slice(0, 160)

async function ensureName() {
  const name = await publicClient.readContract({
    address: MARKET,
    abi: marketAbi,
    functionName: "nameOf",
    args: [demo.address]
  })
  if (name === NAME) return
  log("setName", NAME, (await send(wallet, { address: MARKET, abi: marketAbi, functionName: "setName", args: [NAME] })).hash)
}

async function tick() {
  const now = BigInt(Math.floor(Date.now() / 1000))
  const count = Number(await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "callCount" }))
  const mine = []
  for (let k = 0; k < count; k += 200) {
    const ids = [...Array(Math.min(200, count - k)).keys()].map((i) => BigInt(k + i))
    const calls = await publicClient.multicall({
      contracts: ids.map((id) => ({ address: MARKET, abi: marketAbi, functionName: "getCall", args: [id] })),
      allowFailure: false
    })
    calls.forEach((c, i) => c.caller.toLowerCase() === demo.address.toLowerCase() && mine.push({ id: ids[i], ...c }))
  }
  const running = mine.filter((c) => c.status === 0 && c.expiry > now + BigInt(MIN_LEFT_HOURS * 3600))
  if (running.length) return log("running demo call", String(running[0].id), "ends", new Date(Number(running[0].expiry) * 1000).toISOString())

  let token = null
  for (const t of TOKENS) {
    const until = await publicClient.readContract({
      address: MARKET,
      abi: marketAbi,
      functionName: "runningUntil",
      args: [demo.address, t]
    })
    if (until > now) continue
    try {
      if ((await mainnetPrice(t)) > 0n) {
        token = t
        break
      }
    } catch (e) {
      log("not priceable now:", t, short(e))
    }
  }
  if (!token) return log("no token to call right now")

  const up = randomInt(2) === 1
  const moveBps = MOVES_BPS[randomInt(MOVES_BPS.length)]
  const f = getFhevm()
  const { encryptedValues, inputProof } = await f.encryptValues({
    values: [
      { type: "bool", value: up },
      { type: "uint16", value: moveBps }
    ],
    contractAddress: MARKET,
    userAddress: demo.address
  })
  const block = await publicClient.getBlock()
  const expiry = block.timestamp + BigInt(HOURS * 3600) + 120n
  const [minBond, postFee] = await Promise.all(["minBond", "postFee"].map((functionName) => publicClient.readContract({ address: MARKET, abi: marketAbi, functionName })))
  const r = await send(wallet, {
    address: MARKET,
    abi: marketAbi,
    functionName: "post",
    args: [token, expiry, PRICE, handleOf(encryptedValues[0]), handleOf(encryptedValues[1]), inputProof],
    value: (PRICE > minBond ? PRICE : minBond) + postFee
  })
  log("posted demo call on", token, "ends", new Date(Number(expiry) * 1000).toISOString(), r.hash)
}

const once = process.argv.includes("--once")
await ensureName().catch((e) => log("name error:", short(e)))
do {
  try {
    await tick()
  } catch (e) {
    log("tick error:", short(e))
  }
  if (!once) await new Promise((r) => setTimeout(r, LOOP_MS))
} while (!once)
process.exit(0)
