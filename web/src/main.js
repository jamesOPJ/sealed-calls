import { createPublicClient, createWalletClient, custom, http, formatUnits, parseUnits, BaseError, ContractFunctionRevertedError } from "viem"
import { bscTestnet as viemBscTestnet, sepolia as viemSepolia } from "viem/chains"
import artifact from "../../artifacts/contracts/SealedCalls.sol/SealedCalls.json"
import { MARKET, USDC, RPC, SEPOLIA_RPC, EXPLORER, FEEDS, usdcAbi } from "./config.js"

const abi = artifact.abi
const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`
const publicClient = createPublicClient({ chain: viemBscTestnet, transport: http(RPC) })

let state = null
let account = null
let wallet = null
let up = true
const revealed = new Map() // call id -> { up, moveBps }
const bought = new Set() // call ids the connected wallet paid for

// ---------------------------------------------------------------- formatting

const fmtPrice = (p) => (p == null ? "—" : p >= 1000 ? p.toLocaleString("en-US", { maximumFractionDigits: 2 }) : p.toLocaleString("en-US", { maximumFractionDigits: 4 }))
const fmtUsdc = (v) => `${Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 })} tUSDC`
function rel(ts) {
  const d = ts - Date.now() / 1000
  const a = Math.abs(d)
  const s = a < 3600 ? `${Math.max(1, Math.round(a / 60))} min` : a < 172800 ? `${(a / 3600).toFixed(a < 36000 ? 1 : 0)} h` : `${Math.round(a / 86400)} days`
  return d > 0 ? `in ${s}` : `${s} ago`
}
const localTime = (ts) => new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
function wilsonLower(right, n) {
  if (!n) return null
  const z = 1.96
  const p = right / n
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n)
}
const pct = (x) => (x == null ? "—" : `${(x * 100).toFixed(0)}%`)

function logLine(msg, cls = "") {
  const el = $("log")
  el.style.display = "block"
  el.innerHTML += `<div class="${cls}">${esc(new Date().toLocaleTimeString())}  ${esc(msg)}</div>`
}
function errText(e) {
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError)
    if (revert?.data?.errorName) return `The contract refused: ${revert.data.errorName}`
    return e.shortMessage || e.message
  }
  return String(e?.message || e).split("\n")[0]
}

// ---------------------------------------------------------------- rendering

function render() {
  if (!state) return
  const t = state.totals
  $("tCalls").textContent = t.calls
  $("tRw").textContent = `${t.right} / ${t.wrong}`
  $("tRefund").textContent = fmtUsdc(t.refunded)
  $("tBurn").textContent = fmtUsdc(t.burned)
  $("tPrices").innerHTML = Object.entries(state.prices).map(([k, v]) => `${esc(k.split("/")[0])} ${v ? fmtPrice(v.price) : "—"}`).join("<br>")

  $("calls").innerHTML = state.calls.length ? state.calls.map(renderCall).join("") : `<div class="muted">No calls yet.</div>`
  for (const b of document.querySelectorAll("[data-buy]")) b.onclick = () => buy(Number(b.dataset.buy))
  for (const b of document.querySelectorAll("[data-reveal]")) b.onclick = () => reveal(Number(b.dataset.reveal))

  const rows = state.callers
    .map((c) => ({ ...c, n: c.right + c.wrong }))
    .sort((a, b) => (wilsonLower(b.right, b.n) ?? -1) - (wilsonLower(a.right, a.n) ?? -1))
  $("callers").innerHTML = rows.length
    ? rows.map((c) => `<tr><td><a href="${EXPLORER}/address/${c.address}">${short(c.address)}</a>${account && c.address.toLowerCase() === account.toLowerCase() ? " (you)" : ""}</td><td>${c.n}${c.posted - c.n - c.voided > 0 ? ` <span class="muted">(${c.posted - c.n - c.voided} still running)</span>` : ""}</td><td>${c.right}</td><td>${c.wrong}</td><td>${c.n ? pct(c.right / c.n) : "—"}</td><td>${pct(wilsonLower(c.right, c.n))}</td></tr>`).join("")
    : `<tr><td colspan="6" class="muted">No callers yet.</td></tr>`
}

function renderCall(c) {
  const mine = account && c.caller.toLowerCase() === account.toLowerCase()
  const paid = bought.has(c.id)
  const r = revealed.get(c.id)
  const statusLabel = { Open: "Open", Settling: "Settling", Right: "Right", Wrong: "Wrong: refunded", Void: "Void: refunded" }[c.status]
  const timeLine = c.status === "Open" ? `Expires ${rel(c.expiry)} (${localTime(c.expiry)})` : `Expired ${localTime(c.expiry)}`
  let prices = ""
  if (c.entryPrice != null && c.exitPrice != null && c.entryPrice > 0) {
    const move = ((c.exitPrice - c.entryPrice) / c.entryPrice) * 100
    prices = `<div class="small">Chainlink ${fmtPrice(c.entryPrice)} → ${fmtPrice(c.exitPrice)} (${move >= 0 ? "+" : ""}${move.toFixed(2)}%)</div>`
  }
  let body
  if (r) {
    const sign = r.up ? "+" : "−"
    const target = c.entryPrice ? ` → ${r.up ? "at or above" : "at or below"} ${fmtPrice(c.entryPrice * (1 + ((r.up ? 1 : -1) * r.moveBps) / 10000))}` : ""
    body = `<div class="revealed"><b>${r.up ? "Up" : "Down"} at least ${sign}${(r.moveBps / 100).toFixed(2)}%</b>${esc(target)}<br><span class="small">Decrypted in your browser. ${c.entryPrice ? "" : "Measured from the first Chainlink price after posting."}</span></div>`
  } else {
    body = `<div class="sealed">direction: sealed · target: sealed</div>`
  }
  const actions = []
  if (c.status === "Open" && !mine && !paid && c.expiry > Date.now() / 1000) actions.push(`<button data-buy="${c.id}" ${account ? "" : "disabled title='Connect a wallet first'"}>Buy for ${fmtUsdc(c.price)}</button>`)
  if ((mine || paid) && !r) actions.push(`<button class="secondary" data-reveal="${c.id}">Decrypt</button>`)
  if (mine) actions.push(`<span class="muted small">your call</span>`)
  else if (paid) actions.push(`<span class="muted small">you paid</span>`)
  return `<div class="call">
    <div class="top"><span class="asset">${esc(c.asset)}</span><span class="pill ${c.status}">${statusLabel}</span></div>
    <div class="small muted">#${c.id} by <a href="${EXPLORER}/address/${c.caller}">${short(c.caller)}</a> · ${c.buyers} buyer${c.buyers === 1 ? "" : "s"}</div>
    <div class="small">Price ${fmtUsdc(c.price)} · bond ${fmtUsdc(c.bond)}</div>
    <div class="small">${timeLine}</div>
    ${prices}
    ${body}
    <div class="actions">${actions.join("")}</div>
  </div>`
}

async function loadState() {
  try {
    const r = await fetch("/api/state")
    if (!r.ok) throw new Error((await r.json()).error)
    state = await r.json()
    render()
  } catch (e) {
    if (!state) $("calls").innerHTML = `<div class="err">${esc(e.message)}</div>`
  }
}

// ---------------------------------------------------------------- wallet

async function connect() {
  if (!window.ethereum) {
    $("wallet").innerHTML = `<span class="err">No browser wallet found. Install MetaMask, or watch the calls read-only below.</span>`
    return
  }
  const [addr] = await window.ethereum.request({ method: "eth_requestAccounts" })
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] })
  } catch (e) {
    if (e.code === 4902) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: [EXPLORER] }]
      })
    } else throw e
  }
  account = addr
  wallet = createWalletClient({ account, chain: viemBscTestnet, transport: custom(window.ethereum) })
  window.ethereum.on?.("accountsChanged", () => location.reload())
  window.ethereum.on?.("chainChanged", () => location.reload())
  $("postBtn").disabled = false
  $("postNote").textContent = "Encryption runs in this browser: the first time it loads about 10 MB of FHE code and keys."
  await refreshWallet()
  await refreshBought()
  render()
}

async function refreshWallet() {
  const [bal, gas] = await Promise.all([
    publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [account] }),
    publicClient.getBalance({ address: account })
  ])
  $("wallet").innerHTML = `<span><b>${short(account)}</b></span><span class="muted">${Number(formatUnits(bal, 6)).toFixed(2)} tUSDC · ${Number(formatUnits(gas, 18)).toFixed(4)} tBNB</span><button class="secondary" id="faucetBtn">Get 100 test USDC</button>${gas === 0n ? `<a class="btn secondary" href="https://www.bnbchain.org/en/testnet-faucet">Get tBNB for gas</a>` : ""}`
  $("faucetBtn").onclick = faucet
}

async function refreshBought() {
  if (!account || !state) return
  const open = state.calls.filter((c) => c.caller.toLowerCase() !== account.toLowerCase())
  const res = await publicClient.multicall({ contracts: open.map((c) => ({ address: MARKET, abi, functionName: "hasBought", args: [BigInt(c.id), account] })), allowFailure: true })
  open.forEach((c, k) => res[k].status === "success" && res[k].result && bought.add(c.id))
}

async function sendTx(label, args) {
  logLine(`${label}: confirm in your wallet…`)
  const hash = await wallet.writeContract({ account, chain: viemBscTestnet, ...args })
  logLine(`${label}: sent ${hash.slice(0, 10)}…, waiting for the block`)
  const r = await publicClient.waitForTransactionReceipt({ hash })
  if (r.status !== "success") throw new Error(`${label} reverted: ${EXPLORER}/tx/${hash}`)
  logLine(`${label}: done`, "")
  return hash
}

async function faucet() {
  try {
    const last = await publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "lastFaucet", args: [account] })
    if (last && Number(last) + 86400 > Date.now() / 1000) return logLine(`Faucet: once a day; next at ${localTime(Number(last) + 86400)}`, "err")
    await sendTx("Faucet", { address: USDC, abi: usdcAbi, functionName: "faucet" })
    await refreshWallet()
  } catch (e) {
    logLine(errText(e), "err")
  }
}

async function ensureAllowance(amount) {
  const allowance = await publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "allowance", args: [account, MARKET] })
  if (allowance >= amount) return
  await sendTx("Allow the contract to take test USDC", { address: USDC, abi: usdcAbi, functionName: "approve", args: [MARKET, 2n ** 128n] })
}

// ---------------------------------------------------------------- FHE

let fhevmPromise = null
function getFhevm() {
  fhevmPromise ??= (async () => {
    logLine("Loading the FHE library and network keys (first time only)…")
    const [{ bscTestnet, sepolia }, { createFhevmClient, setFhevmRuntimeConfig }] = await Promise.all([import("@fhevm/sdk/chains"), import("@fhevm/sdk/viem")])
    setFhevmRuntimeConfig(window.crossOriginIsolated ? {} : { singleThread: true })
    const sepoliaClient = createPublicClient({ chain: viemSepolia, transport: http(SEPOLIA_RPC) })
    const f = createFhevmClient({ publicClient, chain: bscTestnet, options: { keyVerification: { chain: sepolia, client: sepoliaClient } } })
    return f
  })()
  fhevmPromise.catch(() => (fhevmPromise = null))
  return fhevmPromise
}

let permit = null
async function getPermit(f) {
  if (permit && permit.account === account && permit.until > Date.now() / 1000 + 60) return permit
  const transportKeyPair = await f.generateTransportKeyPair()
  logLine("Sign the decryption permit in your wallet (no gas, valid 24 h)…")
  const startTimestamp = Math.floor(Date.now() / 1000)
  const signedPermit = await f.signDecryptionPermit({ contractAddresses: [MARKET], startTimestamp, durationSeconds: 86400, signerAddress: account, signer: wallet, transportKeyPair })
  permit = { account, until: startTimestamp + 86400, transportKeyPair, signedPermit }
  return permit
}

async function reveal(id) {
  const c = state.calls.find((x) => x.id === id)
  try {
    const f = await getFhevm()
    const p = await getPermit(f)
    logLine(`Decrypting call #${id}…`)
    const dec = async (h) => (await f.decryptValue({ encryptedValue: h, contractAddress: MARKET, transportKeyPair: p.transportKeyPair, signedPermit: p.signedPermit })).value
    const [u, m] = [await dec(c.handles.up), await dec(c.handles.moveBps)]
    revealed.set(id, { up: Boolean(u), moveBps: Number(m) })
    logLine(`Call #${id}: ${u ? "up" : "down"} at least ${(Number(m) / 100).toFixed(2)}%`)
    render()
  } catch (e) {
    logLine(errText(e), "err")
  }
}

async function buy(id) {
  const c = state.calls.find((x) => x.id === id)
  try {
    const price = parseUnits(String(c.price), 6)
    await ensureAllowance(price)
    await sendTx(`Buy call #${id}`, { address: MARKET, abi, functionName: "buy", args: [BigInt(id)] })
    bought.add(id)
    await refreshWallet()
    render()
    await reveal(id)
  } catch (e) {
    logLine(errText(e), "err")
  }
}

async function post() {
  const btn = $("postBtn")
  btn.disabled = true
  try {
    const feed = $("fAsset").value
    const moveBps = Math.round(Number($("fMove").value) * 100)
    const hours = Number($("fHours").value)
    const price = parseUnits(String(Number($("fPrice").value)), 6)
    if (!(moveBps >= 1 && moveBps <= 65535)) throw new Error("Move must be between 0.01% and 655%. Under 1% counts as 1%.")
    if (price <= 0n) throw new Error("Price must be above 0.")
    const until = await publicClient.readContract({ address: MARKET, abi, functionName: "runningUntil", args: [account, feed] })
    if (Number(until) > Date.now() / 1000) throw new Error(`You already have a running call on ${FEEDS[feed]} until ${localTime(Number(until))}. One at a time per asset.`)
    const bond = price > 1_000_000n ? price : 1_000_000n
    await ensureAllowance(bond)
    const f = await getFhevm()
    logLine(`Encrypting “${up ? "up" : "down"} ${(moveBps / 100).toFixed(2)}%” in your browser (10 to 40 s)…`)
    const t0 = performance.now()
    const { encryptedValues, inputProof } = await f.encryptValues({ values: [{ type: "bool", value: up }, { type: "uint16", value: moveBps }], contractAddress: MARKET, userAddress: account })
    logLine(`Encrypted in ${((performance.now() - t0) / 1000).toFixed(1)} s. Only ciphertext and a proof leave your browser.`)
    const h = (v) => (typeof v === "string" ? v : v.bytes32Hex ?? v.handle)
    const block = await publicClient.getBlock()
    const expiry = block.timestamp + BigInt(hours * 3600) + 180n
    await sendTx("Post the call", { address: MARKET, abi, functionName: "post", args: [feed, expiry, price, h(encryptedValues[0]), h(encryptedValues[1]), inputProof] })
    cacheBust()
    await refreshWallet()
  } catch (e) {
    logLine(errText(e), "err")
  } finally {
    btn.disabled = false
  }
}

function cacheBust() {
  setTimeout(loadState, 2000)
  setTimeout(loadState, 16000)
}

// ---------------------------------------------------------------- start

$("fAsset").innerHTML = Object.entries(FEEDS).map(([a, n]) => `<option value="${a}">${n}</option>`).join("")
$("fUp").onclick = () => { up = true; $("fUp").classList.add("on"); $("fDown").classList.remove("on") }
$("fDown").onclick = () => { up = false; $("fDown").classList.add("on"); $("fUp").classList.remove("on") }
$("postBtn").onclick = post
$("connect").onclick = () => connect().catch((e) => logLine(errText(e), "err"))
$("mLink").href = `${EXPLORER}/address/${MARKET}`
await loadState()
setInterval(async () => {
  await loadState()
  if (account) await refreshBought()
}, 15000)
