// Shared setup for the live BSC testnet scripts. Keys are read from the secrets files into memory and never printed.
import { readFileSync } from "node:fs"
import { createPublicClient, createWalletClient, http } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { bscTestnet as viemBscTestnet, sepolia as viemSepolia } from "viem/chains"
import { bscTestnet, sepolia } from "@fhevm/sdk/chains"
import { createFhevmClient, setFhevmRuntimeConfig } from "@fhevm/sdk/viem"

export const RPC = process.env.BSC_TESTNET_RPC_URL || "https://bsc-testnet.publicnode.com"
// DEPLOYMENT_ID picks another ignition deployment folder (default chain-97); MARKET_ADDRESS overrides it outright.
export const DEPLOY = JSON.parse(readFileSync(new URL(`../ignition/deployments/${process.env.DEPLOYMENT_ID || "chain-97"}/deployed_addresses.json`, import.meta.url)))
export const MARKET = process.env.MARKET_ADDRESS || DEPLOY["SealedCallsRevealModule#SealedCalls"] || DEPLOY["SealedCallsBnbModule#SealedCalls"] || DEPLOY["SealedCallsModule#SealedCalls"]
export const FEEDS = {
  "BNB/USD": "0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526",
  "BTC/USD": "0x5741306c21795FdCBb9b265Ea0255F499DFe515C",
  "ETH/USD": "0x143db3CEEfbdfe5631aDD3E50f7614B6ba708BA7"
}
export const marketAbi = JSON.parse(readFileSync(new URL("../artifacts/contracts/SealedCalls.sol/SealedCalls.json", import.meta.url))).abi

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
// the same wallet. Always pay at least MIN_FEE.
const MIN_FEE = 100_000_000n // 0.1 gwei
export async function send(wallet, args) {
  const reported = await publicClient.getGasPrice().catch(() => 0n)
  const fee = reported > MIN_FEE ? reported : MIN_FEE
  const hash = await wallet.writeContract({ maxFeePerGas: fee * 2n, maxPriorityFeePerGas: fee, ...args })
  const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 300_000 })
  if (r.status !== "success") throw new Error(`tx reverted ${hash}`)
  return { hash, gasUsed: r.gasUsed }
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
