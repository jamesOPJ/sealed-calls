// Live on BSC testnet: caller posts an encrypted call, a buyer pays and decrypts it, an outsider cannot.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { writeFileSync } from "node:fs"
import { MARKET, marketAbi, publicClient, walletFor, accountFor, getFhevm, handleOf, t, send, userDecrypt } from "./lib.mjs"

const caller = accountFor("CALLER")
const buyer = accountFor("BUYER")
const token = process.env.TOKEN // a Four.meme token's BNB Chain mainnet address
if (!token) throw new Error("Set TOKEN to a Four.meme token address")
const asset = token
const up = (process.env.DIR || "up") === "up"
const moveBps = Number(process.env.BPS || 150)
const hours = Number(process.env.HOURS || 1)
const price = BigInt(Math.round(Number(process.env.PRICE || 0.002) * 1e18)) // BNB

const f = getFhevm()
console.log(t(), "encrypting", asset, up ? "up" : "down", moveBps, "bps")
const { encryptedValues, inputProof } = await f.encryptValues({
  values: [{ type: "bool", value: up }, { type: "uint16", value: moveBps }],
  contractAddress: MARKET,
  userAddress: caller.address
})
console.log(t(), "encrypted, proof", inputProof.length / 2 - 1, "bytes")
const block = await publicClient.getBlock()
const expiry = block.timestamp + BigInt(Math.round(hours * 3600)) + 120n
const [minBond, postFee] = await Promise.all(["minBond", "postFee"].map((functionName) => publicClient.readContract({ address: MARKET, abi: marketAbi, functionName })))
const posted = await send(walletFor(caller), {
  address: MARKET, abi: marketAbi, functionName: "post",
  args: [token, expiry, price, handleOf(encryptedValues[0]), handleOf(encryptedValues[1]), inputProof],
  value: (price > minBond ? price : minBond) + postFee // bond = max(price, minBond), plus the posting fee
})
const id = (await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "callCount" })) - 1n
console.log(t(), "posted call", id, "tx", posted.hash, "gas", posted.gasUsed)

const bought = await send(walletFor(buyer), { address: MARKET, abi: marketAbi, functionName: "buy", args: [id], value: price })
console.log(t(), "buyer paid, tx", bought.hash, "gas", bought.gasUsed)

const c = await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "getCall", args: [id] })
const [dUp, dMove] = await userDecrypt(buyer, [c.up, c.moveBps])
console.log(t(), "buyer decrypted:", dUp ? "up" : "down", String(dMove), "bps")

const outsider = privateKeyToAccount(generatePrivateKey())
try {
  await userDecrypt(outsider, [c.moveBps])
  console.log(t(), "OUTSIDER DECRYPTED: FAIL")
} catch (e) {
  console.log(t(), "outsider refused:", String(e.shortMessage || e.message).split("\n")[0].slice(0, 160))
}
writeFileSync(new URL(`./live-call-${id}.json`, import.meta.url), JSON.stringify({ id: String(id), asset, expiry: String(expiry), posted: posted.hash, bought: bought.hash }, null, 1))
process.exit(0) // the FHE runtime keeps worker handles open
