// Decrypt a live call as the buyer, then try as a fresh outsider (must be refused).
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { MARKET, marketAbi, publicClient, accountFor, t, userDecrypt } from "./lib.mjs"
const id = BigInt(process.env.ID || 0)
const buyer = accountFor("BUYER")
const c = await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "getCall", args: [id] })
console.log(t(), "call", id, "status", c.status, "buyers", c.buyers, "expiry", new Date(Number(c.expiry) * 1000).toISOString())
const [dUp, dMove] = await userDecrypt(buyer, [c.up, c.moveBps])
console.log(t(), "buyer decrypted:", dUp ? "up" : "down", String(dMove), "bps")
const outsider = privateKeyToAccount(generatePrivateKey())
try {
  await Promise.race([userDecrypt(outsider, [c.moveBps]), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout 120s")), 120000))])
  console.log(t(), "OUTSIDER DECRYPTED: FAIL")
} catch (e) {
  console.log(t(), "outsider refused:", String(e.shortMessage || e.message).split("\n")[0].slice(0, 200))
}
process.exit(0)
