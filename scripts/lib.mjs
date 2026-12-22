// Shared setup for the live BSC testnet scripts. Keys are read from the secrets files into memory and never printed.
import { readFileSync } from "node:fs"
import { createPublicClient, createWalletClient, encodeFunctionData, http, HttpRequestError, keccak256, TimeoutError } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { bscTestnet as viemBscTestnet, sepolia as viemSepolia } from "viem/chains"
import { bscTestnet, sepolia } from "@fhevm/sdk/chains"
import { createFhevmClient, setFhevmRuntimeConfig } from "@fhevm/sdk/viem"

export const RPC = process.env.BSC_TESTNET_RPC_URL || "https://bsc-testnet.publicnode.com"
// DEPLOYMENT_ID picks another ignition deployment folder (default chain-97); MARKET_ADDRESS overrides it outright.
export const DEPLOY = JSON.parse(readFileSync(new URL(`../ignition/deployments/${process.env.DEPLOYMENT_ID || "chain-97"}/deployed_addresses.json`, import.meta.url)))
// The current deployment is SealedCallsFeeModule (Four.meme tokens, one price book, judged at expiry, posting fee).
export const MARKET = process.env.MARKET_ADDRESS || DEPLOY["SealedCallsFeeModule#SealedCalls"]
export const PRICEBOOK = process.env.PRICEBOOK_ADDRESS || DEPLOY["SealedCallsBookModule#PriceBook"]
export const marketAbi = JSON.parse(readFileSync(new URL("../artifacts/contracts/SealedCalls.sol/SealedCalls.json", import.meta.url))).abi
export const priceBookAbi = JSON.parse(readFileSync(new URL("../artifacts/contracts/feeds/PriceBook.sol/PriceBook.json", import.meta.url))).abi

export function keyFrom(file, name) {
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.startsWith(name + "="))
  if (!line) throw new Error(`${name} missing in ${file}`)
  let v = line.slice(name.length + 1).trim().replace(/^["']|["']$/g, "")
  if (!v.startsWith("0x")) v = "0x" + v
  return v
}

export const publicClient = createPublicClient({ chain: viemBscTestnet, transport: http(RPC) })
export const walletFor = (account) => createWalletClient({ account, chain: viemBscTestnet, transport: http(RPC) })
export const accountFrom = (file, name) => privateKeyToAccount(keyFrom(file, name))
// Each role reads its key from a dotenv-style file named by <ROLE>_KEY_FILE; the variable inside is <ROLE>_KEY_NAME (default PRIVATE_KEY).
export function accountFor(role) {
  const file = process.env[`${role}_KEY_FILE`]
  if (!file) throw new Error(`Set ${role}_KEY_FILE to a file containing ${process.env[`${role}_KEY_NAME`] || "PRIVATE_KEY"}=0x...`)
  return accountFrom(file, process.env[`${role}_KEY_NAME`] || "PRIVATE_KEY")
}

let fhevm
export function getFhevm() {
  if (fhevm) return fhevm
  setFhevmRuntimeConfig({})
  const sepoliaClient = createPublicClient({ chain: viemSepolia, transport: http("https://ethereum-sepolia-rpc.publicnode.com") })
  fhevm = createFhevmClient({ publicClient, chain: bscTestnet, options: { keyVerification: { chain: sepolia, client: sepoliaClient } } })
  return fhevm
}

export const handleOf = (v) => (typeof v === "string" ? v : v.bytes32Hex ?? v.handle)
export const t0 = Date.now()
export const t = () => `[${((Date.now() - t0) / 1000).toFixed(1)}s]`

// BSC testnet RPCs sometimes report a fee of 0; a 0-fee transaction is never mined and blocks every later one from
// the same wallet. Always pay at least MIN_FEE. A transaction that is not mined within REBID_MS is sent again under the
// same nonce with a higher fee, up to MAX_FEE, so only one of the versions can ever be mined.
const gwei = (name, normal) => BigInt(Math.round(Number(process.env[name] || normal) * 1e9))
const MIN_FEE = 100_000_000n // 0.1 gwei
const MAX_FEE = gwei("MAX_FEE_GWEI", 2)
const REBID_MS = Number(process.env.REBID_MS || 30_000)
const POLL_MS = 1500
const atMost = (fee, max) => (fee < max ? fee : max)
const lastSent = new Map() // wallet -> { nonce, fee }: the newest version broadcast, so that the next one can outbid it
const lastMined = new Map() // wallet -> { nonce, at }: a node behind the head may still report the nonce before this one
const errorText = (e) => [e?.shortMessage, e?.details, e?.message, e?.cause?.details, e?.cause?.message].filter(Boolean).join(" ")

// Sends a contract call and waits until it is mined. The nonce is the first one not mined yet: if an earlier transaction
// of this wallet is stuck, this one takes its place instead of queueing behind it.
// rebid: false gives up at `timeout` without raising the fee here; the caller then sends a fresh version (the relay, whose
// price would be old by then), which outbids this one. step: how much each version bids more, in percent; nodes take a
// replacement from +10%.
export async function send(wallet, { address, abi, functionName, args = [], value = 0n }, { timeout = 300_000, rebid = true, step = 50n, maxFee = MAX_FEE } = {}) {
  const raise = (fee) => (fee * (100n + step)) / 100n
  const account = wallet.account
  const who = account.address
  const mined = lastMined.get(who)
  const [reported, gas, minedCount] = await Promise.all([
    publicClient.getGasPrice().catch(() => 0n),
    publicClient.estimateContractGas({ account, address, abi, functionName, args, value }),
    publicClient.getTransactionCount({ address: who, blockTag: "latest" })
  ])
  const nonce = mined && Date.now() - mined.at < 60_000 && mined.nonce >= minedCount ? mined.nonce + 1 : minedCount
  let fee = reported > MIN_FEE ? reported : MIN_FEE
  const top = fee > maxFee ? fee : maxFee
  const before = lastSent.get(who)
  if (before?.nonce === nonce && raise(before.fee) > fee) fee = atMost(raise(before.fee), top)
  const data = encodeFunctionData({ abi, functionName, args })
  const hashes = []

  // Signs and broadcasts one version. Its hash is known before the node answers, so an unclear answer (a timeout) is
  // settled by looking for the receipt. Throws only when the node refused it.
  async function broadcast() {
    const raw = await account.signTransaction({ type: "eip1559", chainId: viemBscTestnet.id, to: address, data, value, gas, nonce, maxFeePerGas: fee * 2n, maxPriorityFeePerGas: fee })
    const hash = keccak256(raw)
    try {
      await publicClient.sendRawTransaction({ serializedTransaction: raw })
    } catch (e) {
      const text = errorText(e)
      const unclear = e.walk?.((x) => x instanceof HttpRequestError || x instanceof TimeoutError)
      if (!unclear && !/already known|known transaction/i.test(text)) throw e
    }
    if (!hashes.includes(hash)) hashes.push(hash)
    lastSent.set(who, { nonce, fee })
  }

  for (;;) {
    try {
      await broadcast()
      break
    } catch (e) {
      // A transaction from before a restart holds this nonce with a fee we do not remember: outbid it step by step.
      if (!/underpriced/i.test(errorText(e)) || fee >= top) throw new Error(`send refused: ${e.details || e.shortMessage || e.message}`)
      fee = atMost(raise(fee), top)
    }
  }

  const deadline = Date.now() + timeout
  let rebidAt = Date.now() + REBID_MS
  let passed = 0
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS))
    // Any version may be the one that is mined, also an older one.
    const receipts = await Promise.all(hashes.map((hash) => publicClient.getTransactionReceipt({ hash }).catch(() => null)))
    const r = receipts.find(Boolean)
    if (r) {
      lastMined.set(who, { nonce, at: Date.now() })
      if (r.status !== "success") throw new Error(`tx reverted ${r.transactionHash}`)
      return { hash: r.transactionHash, gasUsed: r.gasUsed }
    }
    const count = await publicClient.getTransactionCount({ address: who, blockTag: "latest" }).catch(() => nonce)
    if (count > nonce && ++passed >= 10) throw new Error(`nonce ${nonce} was used by another transaction, not by ${hashes.at(-1)}`)
    if (rebid && Date.now() >= rebidAt) {
      rebidAt = Date.now() + REBID_MS
      fee = atMost(raise(fee), top)
      // At the top fee this repeats the same transaction, in case the nodes dropped it.
      await broadcast().catch((e) => console.log(new Date().toISOString(), "resend refused:", errorText(e).split("\n")[0].slice(0, 160)))
    }
  }
  throw new Error(`not mined after ${Math.round(timeout / 1000)} s: ${hashes.at(-1)}`)
}

// Public decryption with a limit on the wait (the SDK's own default is an hour).
const DECRYPT_MS = Number(process.env.DECRYPT_TIMEOUT_MS || 90_000)
export function decryptPublic(encryptedValues) {
  const abort = new AbortController()
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`decryption took longer than ${Math.round(DECRYPT_MS / 1000)} s, tried again next round`))
      abort.abort()
    }, DECRYPT_MS)
  })
  const work = (async () => getFhevm().decryptPublicValuesWithSignatures({ encryptedValues, options: { signal: abort.signal, timeout: DECRYPT_MS } }))()
  work.catch(() => {}) // when the limit came first
  return Promise.race([work, limit]).finally(() => clearTimeout(timer))
}

export async function userDecrypt(account, handles) {
  const f = getFhevm()
  const transportKeyPair = await f.generateTransportKeyPair()
  const signedPermit = await f.signDecryptionPermit({
    contractAddresses: [MARKET],
    startTimestamp: Math.floor(Date.now() / 1000),
    durationSeconds: 86400,
    signerAddress: account.address,
    signer: account,
    transportKeyPair
  })
  const out = []
  for (const h of handles) out.push((await f.decryptValue({ encryptedValue: h, contractAddress: MARKET, transportKeyPair, signedPermit })).value)
  return out
}
