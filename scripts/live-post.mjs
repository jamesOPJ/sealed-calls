// Live on BSC testnet: caller posts an encrypted call, a buyer pays and decrypts it, an outsider cannot.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { writeFileSync } from "node:fs"
import { MARKET, USDC, FEEDS, marketAbi, usdcAbi, publicClient, walletFor, accountFor, getFhevm, handleOf, t, send, userDecrypt } from "./lib.mjs"

const caller = accountFor("CALLER")
const buyer = accountFor("BUYER")
const asset = process.env.ASSET || "BNB/USD"
const up = (process.env.DIR || "up") === "up"
const moveBps = Number(process.env.BPS || 150)
const hours = Number(process.env.HOURS || 1)
const price = BigInt(Math.round(Number(process.env.PRICE || 2) * 1e6))

for (const who of [caller, buyer]) {
  const w = walletFor(who)
  const bal = await publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [who.address] })
  if (bal < 10_000_000n) console.log(t(), who.address.slice(0, 6), "faucet", (await send(w, { address: USDC, abi: usdcAbi, functionName: "faucet" })).hash)
  const allowance = await publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "allowance", args: [who.address, MARKET] })
  if (allowance < 1_000_000_000n) console.log(t(), who.address.slice(0, 6), "approve", (await send(w, { address: USDC, abi: usdcAbi, functionName: "approve", args: [MARKET, 10n ** 15n] })).hash)
}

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
const posted = await send(walletFor(caller), {
  address: MARKET, abi: marketAbi, functionName: "post",
  args: [FEEDS[asset], expiry, price, handleOf(encryptedValues[0]), handleOf(encryptedValues[1]), inputProof]
})
const id = (await publicClient.readContract({ address: MARKET, abi: marketAbi, functionName: "callCount" })) - 1n
console.log(t(), "posted call", id, "tx", posted.hash, "gas", posted.gasUsed)

const bought = await send(walletFor(buyer), { address: MARKET, abi: marketAbi, functionName: "buy", args: [id] })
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
