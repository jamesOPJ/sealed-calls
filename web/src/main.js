import { createPublicClient, createWalletClient, custom, http, formatEther, parseEther, keccak256, toBytes, BaseError, ContractFunctionRevertedError } from "viem"
import { bscTestnet as chain, sepolia as viemSepolia } from "viem/chains"
import artifact from "../../artifacts/contracts/SealedCalls.sol/SealedCalls.json"
import { RPC, SEPOLIA_RPC, EXPLORER, SOURCIFY, REPO, FAUCET, FEEDS, MIN_BOND_BNB, TOUCH_GRACE_S } from "./config.js"

const abi = artifact.abi
const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase()
const publicClient = createPublicClient({ chain, transport: http(RPC) })

const S = {
  data: null,
  market: null,
  account: null,
  wallet: null,
  balance: null,
  myName: "",
  owed: 0n,
  bought: new Set(),
  refunded: new Set(),
  revealed: new Map(),
  filter: "open",
  callerFilter: null,
  form: { feed: Object.keys(FEEDS)[0], up: true, hours: 24 }
}

// ---------------------------------------------------------------- formatting

const now = () => Date.now() / 1000
const bnb = (v) => `${Number(v).toLocaleString("en-US", { maximumFractionDigits: 4 })} tBNB`
const usd = (p) => (p == null ? "—" : p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const when = (ts) => new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
function span(sec) {
  const m = Math.max(1, Math.round(Math.abs(sec) / 60))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}
function wilsonLower(right, n) {
  if (!n) return null
  const z = 1.96
  const p = right / n
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n)
}
const pct = (x) => (x == null ? "—" : `${Math.round(x * 100)}%`)
function hue(addr, i) {
  return parseInt(addr.slice(2 + i * 6, 8 + i * 6), 16) % 360
}
function avatar(addr, name, cls = "") {
  const letter = (name || "").trim()[0] || addr.slice(2, 3)
  return `<span class="avatar ${cls}" style="--h1:${hue(addr, 0)};--h2:${hue(addr, 1)}">${esc(letter.toUpperCase())}</span>`
}
const callerOf = (addr) => S.data?.callers.find((c) => same(c.address, addr)) || { address: addr, name: "", posted: 0, right: 0, wrong: 0, voided: 0 }
const displayName = (addr) => callerOf(addr).name || short(addr)
function errText(e) {
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError)
    const name = revert?.data?.errorName
    const friendly = {
      CallRunning: "You already have a running call on this asset. One at a time per asset.",
      Expired: "This call has ended; it can no longer be unlocked.",
      AlreadyBought: "You already unlocked this call.",
      OwnCall: "This is your own call.",
      NameTaken: "Someone already uses that name.",
      BadName: "Names are 3 to 32 characters: letters, digits, _ - . or non-English characters, no spaces.",
      WrongAmount: "The amount sent does not match the price. Reload the page and try again."
    }[name]
    if (friendly) return friendly
    if (name) return `The contract refused: ${name}`
    if (/insufficient funds/i.test(e.message)) return "Not enough tBNB in this wallet for the amount plus the network fee."
    if (/User rejected|denied/i.test(e.message)) return "You cancelled it in your wallet."
    return e.shortMessage || e.message
  }
  return String(e?.message || e).split("\n")[0]
}

// The rule the contract applies, in words: right if the target is reached at any Chainlink update in the window.
// Exact once the start price exists; before that, estimated from the latest Chainlink price.
function targetOf(c, up, moveBps) {
  const entry = c.entryPrice ?? c.entryPreview?.price
  const base = entry ?? S.data?.prices[c.asset]?.price
  return base ? { price: base * (1 + ((up ? 1 : -1) * moveBps) / 10000), estimated: !entry, base } : null
}
function targetHtml(c, r) {
  const t = targetOf(c, r.up, r.moveBps)
  if (!t) return "target set at the start price"
  return `${t.estimated ? "≈ " : ""}${r.up ? "≥" : "≤"} ${usd(t.price)}`
}
function startNote(c) {
  const t = targetOf(c, true, 0)
  if (!t) return "The start price is the first Chainlink update after posting."
  return t.estimated
    ? `Estimated from Chainlink now (${usd(t.base)}); the exact target is fixed at the next Chainlink update after posting.`
    : `Measured from the start price ${usd(t.base)}.`
}

// ---------------------------------------------------------------- modal

function modal(title, html, { onClose } = {}) {
  $("modalTitle").textContent = title
  $("modalBody").innerHTML = html
  $("modal").hidden = false
  const close = () => {
    $("modal").hidden = true
    onClose?.()
  }
  $("modalX").onclick = close
  $("modal").onclick = (e) => e.target === $("modal") && close()
  return close
}

// A step list for long operations; each step shows pending, active, done or failed.
function progress(title, steps) {
  modal(title, `<ul class="progress">${steps.map((s, i) => `<li id="ps${i}"><i></i><div>${esc(s)}<small></small></div></li>`).join("")}</ul><div class="msg" id="psMsg"></div><div id="psAfter"></div>`)
  let cur = -1
  const set = (i, cls, note) => {
    const li = $(`ps${i}`)
    if (!li) return
    li.className = cls
    if (note !== undefined) li.querySelector("small").textContent = note
  }
  return {
    step(i, note) {
      if (cur >= 0 && cur !== i) set(cur, "done")
      cur = i
      set(i, "active", note)
    },
    note(text) {
      if (cur >= 0) set(cur, "active", text)
    },
    done(html) {
      if (cur >= 0) set(cur, "done")
      $("psAfter").innerHTML = html || ""
    },
    fail(e) {
      if (cur >= 0) set(cur, "fail")
      $("psMsg").className = "msg bad"
      $("psMsg").textContent = errText(e)
    }
  }
}

// ---------------------------------------------------------------- data

async function loadState() {
  try {
    const r = await fetch("/api/state")
    const d = await r.json()
    if (!r.ok) throw new Error(d.error)
    S.data = d
    S.market = d.market
    if (S.account) await refreshMine()
    render()
  } catch (e) {
    if (!S.data) $("callsGrid").innerHTML = `<p class="empty err">${esc(e.message)}</p>`
  }
}

async function refreshMine() {
  if (!S.account || !S.data) return
  const others = S.data.calls.filter((c) => !same(c.caller, S.account))
  const contracts = [
    ...others.map((c) => ({ address: S.market, abi, functionName: "hasBought", args: [BigInt(c.id), S.account] })),
    ...others.map((c) => ({ address: S.market, abi, functionName: "refunded", args: [BigInt(c.id), S.account] })),
    { address: S.market, abi, functionName: "nameOf", args: [S.account] },
    { address: S.market, abi, functionName: "owed", args: [S.account] }
  ]
  const [res, balance] = await Promise.all([publicClient.multicall({ contracts, allowFailure: true }), publicClient.getBalance({ address: S.account })])
  const n = others.length
  others.forEach((c, k) => {
    if (res[k].status === "success" && res[k].result) S.bought.add(c.id)
    if (res[n + k].status === "success" && res[n + k].result) S.refunded.add(c.id)
  })
  if (res[2 * n].status === "success") S.myName = res[2 * n].result
  if (res[2 * n + 1].status === "success") S.owed = res[2 * n + 1].result
  S.balance = balance
}

// ---------------------------------------------------------------- render

function render() {
  renderWallet()
  renderKpis()
  renderCalls()
  renderCallers()
  renderPost()
  const links = [`<a href="${EXPLORER}/address/${S.market}">Contract on BscScan</a>`, `<a href="${SOURCIFY}${S.market}">Verified source</a>`]
  if (REPO) links.push(`<a href="${REPO}">Code</a>`)
  $("footLinks").innerHTML = links.join(" · ")
  $("howLinks").innerHTML = links.join(" · ")
}

function renderWallet() {
  const b = $("walletBtn")
  if (!S.account) {
    b.className = "wallet-btn disconnected"
    b.innerHTML = "Connect wallet"
    return
  }
  b.className = "wallet-btn"
  const bal = S.balance == null ? "" : `<small>${Number(formatEther(S.balance)).toFixed(3)} tBNB</small>`
  b.innerHTML = `${avatar(S.account, S.myName, "sm")}<span>${esc(S.myName || short(S.account))}</span>${bal}`
}

function renderKpis() {
  const t = S.data.totals
  $("kpis").innerHTML = [
    [t.open, "open calls"],
    [`${t.right} / ${t.wrong}`, "settled right / wrong"],
    [bnb(t.refunded), "refunded to buyers"],
    [bnb(t.burned), "bonds burned"]
  ]
    .map(([v, l]) => `<div class="kpi"><b>${esc(v)}</b><span>${l}</span></div>`)
    .join("")
}

function isLive(c) {
  return c.status === "Open" && c.expiry > now()
}

function renderCalls() {
  for (const b of document.querySelectorAll("[data-filter]")) b.classList.toggle("on", b.dataset.filter === S.filter)
  $("callerFilter").innerHTML = S.callerFilter
    ? `<span class="filter-tag">${avatar(S.callerFilter, callerOf(S.callerFilter).name, "sm")} Calls by ${esc(displayName(S.callerFilter))} <button aria-label="Show all callers" id="clearCaller">×</button></span>`
    : ""
  if (S.callerFilter) $("clearCaller").onclick = () => ((S.callerFilter = null), renderCalls())
  let list = S.data.calls
  if (S.callerFilter) list = list.filter((c) => same(c.caller, S.callerFilter))
  if (S.filter === "open") list = list.filter(isLive)
  else if (S.filter === "ended") list = list.filter((c) => !isLive(c))
  else if (S.filter === "mine") list = list.filter((c) => same(c.caller, S.account) || S.bought.has(c.id))
  const emptyText = {
    open: "No open calls right now. Look at ended ones, or post the first.",
    ended: "Nothing has ended yet.",
    mine: S.account ? "You have not posted or unlocked any call yet." : "Connect your wallet to see your calls.",
    all: "No calls yet."
  }[S.filter]
  $("callsGrid").innerHTML = list.length ? list.map(callCard).join("") : `<p class="empty">${emptyText}</p>`
  for (const b of document.querySelectorAll("[data-unlock]")) b.onclick = () => unlock(Number(b.dataset.unlock))
  for (const b of document.querySelectorAll("[data-reveal]")) b.onclick = () => reveal(Number(b.dataset.reveal))
  for (const b of document.querySelectorAll("[data-caller]")) b.onclick = () => showCaller(b.dataset.caller)
}

function recordHtml(addr) {
  const r = callerOf(addr)
  const n = r.right + r.wrong
  if (!n) return `<div class="record"><b>New</b>no settled calls</div>`
  return `<div class="record"><b><span class="r">${r.right}</span> – <span class="w">${r.wrong}</span></b>at least ${pct(wilsonLower(r.right, n))} right</div>`
}

function callCard(c) {
  const mine = same(c.caller, S.account)
  const paid = S.bought.has(c.id)
  const r = S.revealed.get(c.id)
  const live = isLive(c)
  const priceNow = S.data.prices[c.asset]?.price
  const total = c.expiry - c.postedAt
  const done = Math.min(1, Math.max(0, (now() - c.postedAt) / total))

  let pill
  if (live) pill = `<span class="pill open">${span(c.expiry - now())} left</span>`
  else if (c.status === "Open" || c.status === "Settling") pill = `<span class="pill">Checking result</span>`
  else pill = `<span class="pill ${c.status.toLowerCase()}">${{ Right: "Right", Wrong: "Wrong", Void: "Void" }[c.status]}</span>`

  // What the reader may know about the call itself.
  let body
  if (r) {
    const t = targetOf(c, r.up, r.moveBps)
    const dist = t && priceNow && live && !t.estimated ? ` Chainlink is at ${usd(priceNow)} now, ${Math.abs(((t.price - priceNow) / priceNow) * 100).toFixed(2)}% away.` : ""
    body = `<div class="open-call ${r.up ? "up" : "down"}">
      <div class="dir">${r.up ? "▲ UP" : "▼ DOWN"} AT LEAST ${(r.moveBps / 100).toFixed(2)}%</div>
      <div class="target">${targetHtml(c, r)} <small>${esc(c.asset)}</small></div>
      <p>Right if ${esc(c.asset)} ${r.up ? "rises to" : "falls to"} the target at any Chainlink update before ${when(c.expiry)}. ${startNote(c)}${dist}</p>
    </div>`
  } else {
    body = `<div class="sealed" aria-label="Direction and target are encrypted"><div><span>Direction</span><b>▲ UP</b></div><div><span>Target</span><b>${usd(priceNow ? priceNow * 1.02 : 1234.56)}</b></div><div class="lock"><em>🔒 sealed${live ? "" : " for good"}</em></div></div>`
  }

  // Outcome and the public price path.
  let outcome = ""
  const entry = c.entryPrice ?? c.entryPreview?.price
  if (entry) {
    const hi = c.high && c.touches > 0 ? Number(c.high) / 1e8 : null
    const lo = c.low && c.touches > 0 ? Number(c.low) / 1e8 : null
    outcome += `<div class="range"><div>Start<b>${usd(entry)}</b></div><div>High<b>${usd(hi ?? entry)}</b></div><div>Low<b>${usd(lo ?? entry)}</b></div><div>${live ? "Now" : "End"}<b>${usd(live ? priceNow : c.exitPrice ?? priceNow)}</b></div></div>`
  }
  if (c.status === "Right") outcome += `<div class="result right">✓ Reached its target<small>The caller earned ${bnb(c.price * c.buyers * 0.9)} and got the bond back.</small></div>`
  if (c.status === "Wrong") outcome += `<div class="result wrong">✗ Never reached its target<small>${c.buyers ? `${c.buyers} buyer${c.buyers === 1 ? "" : "s"} refunded, ` : ""}${bnb(c.bond)} bond burned.${paid ? ` You got your ${bnb(c.price)} back${S.refunded.has(c.id) ? "" : " (sending)"}.` : ""}</small></div>`
  if (c.status === "Void") outcome += `<div class="result void">No Chainlink price in time: everyone refunded<small>This call does not count.</small></div>`
  if (!live && (c.status === "Open" || c.status === "Settling")) {
    const eta = c.expiry + TOUCH_GRACE_S - now()
    outcome += `<div class="result wait">Ended. ${eta > 0 ? `Result in about ${span(eta)}` : "Result in a few minutes"}<small>Late prices from the call's window can still count until then.</small></div>`
  }

  // The one thing the reader can do here.
  let foot = ""
  if (live && !mine && !paid) {
    foot = `<button class="primary unlock" data-unlock="${c.id}"><span>Unlock this call</span><span>${bnb(c.price)}</span></button>
      <p>Full refund if it never reaches its target · ${c.buyers} unlocked · caller's bond ${bnb(c.bond)}</p>`
  } else if ((mine || paid) && !r) {
    foot = `<div class="row"><button class="ghost" data-reveal="${c.id}">${mine ? "Show my call" : "Show the call"}</button></div><p>${mine ? "Your call" : `You paid ${bnb(c.price)}`} · ${c.buyers} unlocked</p>`
  } else if (mine || paid) {
    foot = `<p>${mine ? `Your call · ${c.buyers} unlocked · bond ${bnb(c.bond)}` : `You paid ${bnb(c.price)} · refunded if it never reaches the target`}</p>`
  } else {
    foot = `<p>${c.buyers} unlocked · price was ${bnb(c.price)}</p>`
  }

  return `<article class="call">
    <div class="who"><button class="ghost" style="all:unset;cursor:pointer;display:flex;gap:10px;align-items:center;flex:1;min-width:0" data-caller="${c.caller}" title="See this caller's calls">${avatar(c.caller, callerOf(c.caller).name)}<span class="who-text"><b>${esc(displayName(c.caller))}</b><span>${short(c.caller)}${mine ? " · you" : ""}</span></span></button>${recordHtml(c.caller)}</div>
    <div class="asset-line"><span class="asset">${esc(c.asset)}</span><span class="asset-now">${live ? `now ${usd(priceNow)}` : `ended ${when(c.expiry)}`}</span>${pill}</div>
    ${live ? `<div class="timebar" title="${Math.round(done * 100)}% of the call's time has passed"><i style="width:${(done * 100).toFixed(1)}%"></i></div>` : ""}
    ${body}
    ${outcome}
    <div class="call-foot">${foot}</div>
  </article>`
}

function renderCallers() {
  const rows = S.data.callers
    .map((c) => ({ ...c, n: c.right + c.wrong, lb: wilsonLower(c.right, c.right + c.wrong) }))
    .sort((a, b) => (b.lb ?? -1) - (a.lb ?? -1) || b.n - a.n)
  $("callersList").innerHTML = rows.length
    ? rows
        .map((c, i) => {
          const open = S.data.calls.filter((x) => same(x.caller, c.address) && isLive(x)).length
          return `<div class="caller-row">
        <span class="rank">${i + 1}</span>
        <div class="who">${avatar(c.address, c.name)}<span class="who-text"><b>${esc(c.name || short(c.address))}</b><span>${short(c.address)}${same(c.address, S.account) ? " · you" : ""}</span></span></div>
        <div class="stat"><b><span style="color:var(--up)">${c.right}</span> – <span style="color:var(--down)">${c.wrong}</span></b><span>right – wrong</span></div>
        <div class="stat hide-sm"><b>${c.n ? pct(c.right / c.n) : "—"}</b><span>hit rate</span><div class="bar"><i style="width:${c.n ? (c.right / c.n) * 100 : 0}%"></i></div></div>
        <div class="stat hide-sm"><b>${pct(c.lb)}</b><span>at least (95%)</span></div>
        <button class="ghost" data-caller="${c.address}">${open ? `${open} open call${open === 1 ? "" : "s"}` : "See calls"}</button>
      </div>`
        })
        .join("")
    : `<p class="empty">No callers yet. Be the first: post a call.</p>`
  for (const b of $("callersList").querySelectorAll("[data-caller]")) b.onclick = () => showCaller(b.dataset.caller)
}

function showCaller(addr) {
  S.callerFilter = addr
  S.filter = "all"
  location.hash = "#calls"
  route()
}

// ---------------------------------------------------------------- post form

const formMove = () => Number($("fMove").value)
const formPrice = () => Number($("fPrice").value)

function renderPost() {
  if (!S.data) return
  const assets = Object.entries(FEEDS)
  $("fAsset").innerHTML = assets
    .map(([a, n]) => `<button type="button" data-feed="${a}" class="${a === S.form.feed ? "on" : ""}">${n.split("/")[0]}<small>${usd(S.data.prices[n]?.price)}</small></button>`)
    .join("")
  for (const b of $("fAsset").querySelectorAll("button")) b.onclick = () => ((S.form.feed = b.dataset.feed), renderPost())
  $("nameNudge").innerHTML =
    S.account && !S.myName
      ? `<div class="nudge"><span>Buyers will see your name next to your record. You have not set one yet.</span><button class="ghost" id="nudgeName">Set my name</button></div>`
      : ""
  if ($("nudgeName")) $("nudgeName").onclick = editName
  updatePreview()
}

function updatePreview() {
  const asset = FEEDS[S.form.feed]
  const nowPrice = S.data?.prices[asset]?.price
  const move = Math.max(1, formMove() || 0)
  const price = formPrice() || 0
  const bond = Math.max(price, MIN_BOND_BNB)
  const target = nowPrice ? nowPrice * (1 + ((S.form.up ? 1 : -1) * move) / 100) : null
  const ends = now() + S.form.hours * 3600
  $("postPreview").innerHTML = `<h3>Your call, as buyers will read it</h3>
    <div class="open-call ${S.form.up ? "up" : "down"}">
      <div class="dir">${S.form.up ? "▲ UP" : "▼ DOWN"} AT LEAST ${move.toFixed(2)}%</div>
      <div class="target">≈ ${S.form.up ? "≥" : "≤"} ${usd(target)} <small>${esc(asset)}</small></div>
      <p>Right if ${esc(asset)} ${S.form.up ? "rises to" : "falls to"} the target at any Chainlink update before ${when(ends)}. The exact start is the first Chainlink price after you post (now ${usd(nowPrice)}).</p>
    </div>`
  $("postCosts").innerHTML = `<h3>Money</h3>
    <dl>
      <dt>You send now (bond)</dt><dd><b>${bnb(bond)}</b></dd>
      <dt>Each buyer pays</dt><dd>${bnb(price)}</dd>
      <dt>If you are right</dt><dd>bond back + 90% of sales</dd>
      <dt>If you are wrong</dt><dd>bond burned, buyers refunded</dd>
      <dt>Network fee</dt><dd>under 0.0001 tBNB</dd>
    </dl>`
  const b = $("postBtn")
  if (!S.account) {
    b.textContent = "Connect wallet to post"
    b.onclick = () => connect()
  } else {
    b.textContent = `Encrypt and post · ${bnb(bond)}`
    b.onclick = post
  }
}

function wireForm() {
  for (const b of document.querySelectorAll("[data-dir]")) {
    b.onclick = () => {
      S.form.up = b.dataset.dir === "up"
      for (const x of document.querySelectorAll("[data-dir]")) x.classList.toggle("on", x === b)
      updatePreview()
    }
  }
  for (const b of $("fHours").querySelectorAll("button")) {
    b.onclick = () => {
      S.form.hours = Number(b.dataset.h)
      for (const x of $("fHours").querySelectorAll("button")) x.classList.toggle("on", x === b)
      updatePreview()
    }
  }
  for (const q of document.querySelectorAll(".quick")) {
    for (const b of q.querySelectorAll("button")) {
      b.onclick = () => {
        $(q.dataset.for).value = b.dataset.v
        updatePreview()
      }
    }
  }
  $("fMove").oninput = updatePreview
  $("fPrice").oninput = updatePreview
}

// ---------------------------------------------------------------- wallet

async function connect() {
  if (!window.ethereum) {
    modal(
      "You need a browser wallet",
      `<p>To unlock or post a call, install <a href="https://metamask.io/download/">MetaMask</a> (or another browser wallet), then come back. On a phone, open this page in the MetaMask app's browser.</p><p class="msg">Without a wallet you can still read every call, record and result on this page.</p>`
    )
    return false
  }
  try {
    const [addr] = await window.ethereum.request({ method: "eth_requestAccounts" })
    try {
      await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] })
    } catch (e) {
      if (e.code !== 4902) throw e
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: [EXPLORER] }]
      })
    }
    S.account = addr
    S.wallet = createWalletClient({ account: addr, chain, transport: custom(window.ethereum) })
    window.ethereum.on?.("accountsChanged", () => location.reload())
    window.ethereum.on?.("chainChanged", () => location.reload())
    await refreshMine()
    render()
    return true
  } catch (e) {
    modal("Could not connect", `<p class="err">${esc(errText(e))}</p>`)
    return false
  }
}

function accountModal() {
  const owed = S.owed > 0n ? `<p>The contract holds <b>${bnb(formatEther(S.owed))}</b> for you that could not be sent directly. <button class="ghost" id="wdBtn">Collect it</button></p>` : ""
  modal(
    S.myName || "Your wallet",
    `<div class="who" style="margin-bottom:12px">${avatar(S.account, S.myName)}<span class="who-text"><b>${esc(S.myName || "No name yet")}</b><span>${S.account}</span></span></div>
    <div class="bill"><span class="sub">Balance</span><span>${bnb(formatEther(S.balance ?? 0n))}</span></div>
    ${owed}
    <p><button class="primary" id="nameBtn">${S.myName ? "Change my name" : "Set my name"}</button> <button class="ghost" id="myCallsBtn">My calls</button></p>
    <p class="msg">Need test BNB? <a href="${FAUCET}">BNB Chain faucet</a> (or the faucet bot in the BNB Chain Telegram).</p>`
  )
  $("nameBtn").onclick = editName
  $("myCallsBtn").onclick = () => {
    $("modal").hidden = true
    S.filter = "mine"
    S.callerFilter = null
    location.hash = "#calls"
    route()
  }
  if ($("wdBtn")) $("wdBtn").onclick = withdraw
}

function nameProblem(name) {
  const b = toBytes(name)
  if (b.length < 3) return "At least 3 characters."
  if (b.length > 32) return "Too long (32 bytes at most; a Chinese character takes 3)."
  for (const x of b) if (!((x >= 0x41 && x <= 0x5a) || (x >= 0x61 && x <= 0x7a) || (x >= 0x30 && x <= 0x39) || x === 0x5f || x === 0x2d || x === 0x2e || x >= 0x80)) return "Only letters, digits, _ - . or non-English characters. No spaces."
  return null
}
const nameKey = (name) => keccak256(toBytes(name).map((x) => (x >= 0x41 && x <= 0x5a ? x + 32 : x)))

function editName() {
  modal(
    "Your caller name",
    `<p class="msg">Shown next to your address and record. One name per wallet; nobody else can take it while you hold it. It is stored on-chain (one small transaction).</p>
    <label class="field"><input id="nameInput" maxlength="32" value="${esc(S.myName)}" placeholder="e.g. MoonLady or 月亮姐" autocomplete="off"></label>
    <div class="msg" id="nameMsg"></div>
    <button class="primary big" id="nameSave">Save name</button>`
  )
  const input = $("nameInput")
  input.focus()
  let timer
  input.oninput = () => {
    clearTimeout(timer)
    const v = input.value.trim()
    const p = nameProblem(v)
    $("nameMsg").className = p ? "msg bad" : "msg"
    $("nameMsg").textContent = p || "Checking…"
    if (p) return
    timer = setTimeout(async () => {
      const holder = await publicClient.readContract({ address: S.market, abi, functionName: "nameOwner", args: [nameKey(v)] })
      if (input.value.trim() !== v) return
      const free = holder === "0x0000000000000000000000000000000000000000" || same(holder, S.account)
      $("nameMsg").className = free ? "msg good" : "msg bad"
      $("nameMsg").textContent = free ? "Available." : "Someone already uses this name."
    }, 350)
  }
  $("nameSave").onclick = async () => {
    const v = input.value.trim()
    const p = nameProblem(v)
    if (p) return ($("nameMsg").className = "msg bad"), ($("nameMsg").textContent = p)
    const job = progress("Saving your name", ["Confirm in your wallet", "Wait for the block"])
    try {
      job.step(0)
      const hash = await S.wallet.writeContract({ address: S.market, abi, functionName: "setName", args: [v] })
      job.step(1)
      await waitTx(hash)
      S.myName = v
      job.done(`<p class="msg good">Saved. Buyers now see “${esc(v)}”.</p>`)
      await loadState()
    } catch (e) {
      job.fail(e)
    }
  }
}

async function withdraw() {
  const job = progress("Collecting your BNB", ["Confirm in your wallet", "Wait for the block"])
  try {
    job.step(0)
    const hash = await S.wallet.writeContract({ address: S.market, abi, functionName: "withdraw" })
    job.step(1)
    await waitTx(hash)
    job.done(`<p class="msg good">Sent to your wallet.</p>`)
    await loadState()
  } catch (e) {
    job.fail(e)
  }
}

async function waitTx(hash) {
  const r = await publicClient.waitForTransactionReceipt({ hash })
  if (r.status !== "success") throw new Error(`The transaction failed: ${EXPLORER}/tx/${hash}`)
  return r
}

// ---------------------------------------------------------------- FHE

let fhevmPromise = null
function getFhevm() {
  fhevmPromise ??= (async () => {
    const [{ bscTestnet, sepolia }, { createFhevmClient, setFhevmRuntimeConfig }] = await Promise.all([import("@fhevm/sdk/chains"), import("@fhevm/sdk/viem")])
    setFhevmRuntimeConfig(window.crossOriginIsolated ? {} : { singleThread: true })
    const sepoliaClient = createPublicClient({ chain: viemSepolia, transport: http(SEPOLIA_RPC) })
    return createFhevmClient({ publicClient, chain: bscTestnet, options: { keyVerification: { chain: sepolia, client: sepoliaClient } } })
  })()
  fhevmPromise.catch(() => (fhevmPromise = null))
  return fhevmPromise
}

let permit = null
async function getPermit(f) {
  if (permit && same(permit.account, S.account) && permit.until > now() + 60) return permit
  const transportKeyPair = await f.generateTransportKeyPair()
  const startTimestamp = Math.floor(now())
  const signedPermit = await f.signDecryptionPermit({ contractAddresses: [S.market], startTimestamp, durationSeconds: 86400, signerAddress: S.account, signer: S.wallet, transportKeyPair })
  permit = { account: S.account, until: startTimestamp + 86400, transportKeyPair, signedPermit }
  return permit
}

async function decryptCall(c, job, base) {
  job.step(base, "First time only: loads the decryption library.")
  const f = await getFhevm()
  const signed = permit && same(permit.account, S.account) && permit.until > now() + 60
  job.step(base + 1, signed ? "Already signed in this session." : "Free: it proves to Zama's key holders that this wallet may read the call. No transaction.")
  const p = await getPermit(f)
  job.step(base + 2)
  const dec = async (h) => (await f.decryptValue({ encryptedValue: h, contractAddress: S.market, transportKeyPair: p.transportKeyPair, signedPermit: p.signedPermit })).value
  const up = Boolean(await dec(c.handles.up))
  const moveBps = Number(await dec(c.handles.moveBps))
  S.revealed.set(c.id, { up, moveBps })
  return { up, moveBps }
}

function revealedSummary(c, r) {
  return `<div class="open-call ${r.up ? "up" : "down"}" style="margin-top:8px">
    <div class="dir">${r.up ? "▲ UP" : "▼ DOWN"} AT LEAST ${(r.moveBps / 100).toFixed(2)}%</div>
    <div class="target">${targetHtml(c, r)} <small>${esc(c.asset)}</small></div>
    <p>Right if it ${r.up ? "rises to" : "falls to"} the target at any Chainlink update before ${when(c.expiry)}. ${startNote(c)}</p>
    <p><b>To follow it:</b> ${r.up ? "buy" : "sell or short"} ${esc(c.asset.split("/")[0])} on your own exchange before it ends. This site does not trade for you; it only sells the call.</p>
  </div>`
}

async function reveal(id) {
  const c = S.data.calls.find((x) => x.id === id)
  const job = progress("Reading the call", ["Load decryption", "Sign a free message in your wallet", "Decrypt in this browser"])
  try {
    const r = await decryptCall(c, job, 0)
    job.done(revealedSummary(c, r))
    render()
  } catch (e) {
    job.fail(e)
  }
}

async function unlock(id) {
  if (!S.account && !(await connect())) return
  const c = S.data.calls.find((x) => x.id === id)
  const rec = callerOf(c.caller)
  const balance = S.balance ?? 0n
  const price = BigInt(c.priceWei)
  const short_ = balance < price + parseEther("0.0002")
  modal(
    "Unlock this call",
    `<div class="who">${avatar(c.caller, rec.name)}<span class="who-text"><b>${esc(displayName(c.caller))}</b><span>${rec.right} right · ${rec.wrong} wrong</span></span></div>
    <div class="bill">
      <span>${esc(c.asset)} call, ends ${when(c.expiry)}</span><span></span>
      <span class="sub">You pay</span><span class="total">${bnb(c.price)}</span>
      <span class="sub">Network fee</span><span class="sub">under 0.0001 tBNB</span>
    </div>
    <ul class="facts">
      <li><b>You get:</b> the direction (up or down) and the exact target price, readable only by your wallet.</li>
      <li><b>If it never reaches the target:</b> your ${bnb(c.price)} comes back to this wallet automatically, about an hour after the call ends.</li>
      <li><b>If it does:</b> the caller keeps it (10% goes to the platform).</li>
      <li>After paying, you sign one free message to read it. No second payment.</li>
    </ul>
    ${short_ ? `<p class="msg bad">This wallet has ${bnb(formatEther(balance))}. Get test BNB from the <a href="${FAUCET}">faucet</a> first.</p>` : ""}
    <button class="primary big" id="payBtn" ${short_ ? "disabled" : ""}>Pay ${bnb(c.price)} and unlock</button>`
  )
  $("payBtn").onclick = async () => {
    const job = progress("Unlocking the call", [`Pay ${bnb(c.price)} (confirm in your wallet)`, "Wait for the block", "Load decryption", "Sign a free message in your wallet", "Decrypt in this browser"])
    try {
      job.step(0)
      const hash = await S.wallet.writeContract({ address: S.market, abi, functionName: "buy", args: [BigInt(id)], value: price })
      job.step(1)
      await waitTx(hash)
      S.bought.add(id)
      const r = await decryptCall(c, job, 2)
      job.done(revealedSummary(c, r))
      await refreshMine()
      render()
    } catch (e) {
      job.fail(e)
      await refreshMine().catch(() => {})
      render()
    }
  }
}

async function post() {
  const asset = FEEDS[S.form.feed]
  const moveBps = Math.round(formMove() * 100)
  const priceNum = formPrice()
  if (!(moveBps >= 1 && moveBps <= 20000)) return modal("Check the move", `<p>Use a move between 0.01% and 200%. Anything under 1% counts as 1%.</p>`)
  if (!(priceNum > 0)) return modal("Check the price", `<p>The price must be above 0.</p>`)
  const price = parseEther(String(priceNum))
  const bond = price > parseEther(String(MIN_BOND_BNB)) ? price : parseEther(String(MIN_BOND_BNB))
  const job = progress("Posting your call", ["Check the rules", "Load encryption (first time only)", "Encrypt your call in this browser", `Send it with the ${bnb(formatEther(bond))} bond (confirm in your wallet)`, "Wait for the block"])
  try {
    job.step(0)
    const until = await publicClient.readContract({ address: S.market, abi, functionName: "runningUntil", args: [S.account, S.form.feed] })
    if (Number(until) > now()) throw new Error(`You already have a running ${asset} call until ${when(Number(until))}. One at a time per asset.`)
    if ((S.balance ?? 0n) < bond + parseEther("0.0003")) throw new Error(`This wallet needs ${bnb(formatEther(bond))} plus a small fee. Get test BNB from ${FAUCET}`)
    job.step(1)
    const f = await getFhevm()
    job.step(2, "10 to 40 seconds. Only the encrypted value and a proof leave this browser.")
    const t0 = performance.now()
    const { encryptedValues, inputProof } = await f.encryptValues({ values: [{ type: "bool", value: S.form.up }, { type: "uint16", value: moveBps }], contractAddress: S.market, userAddress: S.account })
    job.note(`Encrypted in ${((performance.now() - t0) / 1000).toFixed(1)} s.`)
    const h = (v) => (typeof v === "string" ? v : v.bytes32Hex ?? v.handle)
    const block = await publicClient.getBlock()
    const expiry = block.timestamp + BigInt(S.form.hours * 3600) + 180n
    job.step(3)
    const hash = await S.wallet.writeContract({ address: S.market, abi, functionName: "post", args: [S.form.feed, expiry, price, h(encryptedValues[0]), h(encryptedValues[1]), inputProof], value: bond })
    job.step(4)
    await waitTx(hash)
    job.done(`<p class="msg good">Posted. It is live now; the start price is the next Chainlink update.</p><button class="primary" id="seeMine">See my call</button>`)
    $("seeMine").onclick = () => {
      $("modal").hidden = true
      S.filter = "mine"
      location.hash = "#calls"
      route()
    }
    await loadState()
  } catch (e) {
    job.fail(e)
  }
}

// ---------------------------------------------------------------- routing and start

function route() {
  const tab = (location.hash.replace("#", "") || "calls").split("?")[0]
  const valid = ["calls", "callers", "post", "how"].includes(tab) ? tab : "calls"
  for (const v of document.querySelectorAll(".view")) v.hidden = v.id !== `view-${valid}`
  for (const a of document.querySelectorAll("[data-tab]")) a.classList.toggle("on", a.dataset.tab === valid)
  if (S.data) render()
  window.scrollTo({ top: 0 })
}

for (const b of document.querySelectorAll("[data-filter]")) b.onclick = () => ((S.filter = b.dataset.filter), renderCalls())
$("walletBtn").onclick = () => (S.account ? accountModal() : connect())
window.addEventListener("hashchange", route)
wireForm()
route()
await loadState()
if (S.data && !S.data.calls.some(isLive)) {
  S.filter = "all"
  renderCalls()
}
setInterval(loadState, 15000)
setInterval(() => S.data && renderCalls(), 60000)
