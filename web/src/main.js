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
const PAGE = 24

const S = {
  summary: null,
  market: null,
  account: null,
  wallet: null,
  balance: null,
  myName: "",
  owed: 0n,
  bought: new Set(), // paid in this session, before the server has indexed it
  decrypted: new Map(), // call id -> { up, moveBps } read by this wallet
  calls: { status: "open", asset: "all", sort: "ending", q: "", items: [], total: 0 },
  callers: { min: 0, sort: "rank", q: "", items: [], total: 0 },
  profile: { address: null, status: "open", items: [], total: 0, info: null, streak: [] },
  form: { feed: Object.keys(FEEDS)[0], up: true, hours: 24 }
}

// ---------------------------------------------------------------- formatting

const now = () => Date.now() / 1000
const bnb = (v) => `${Number(v).toLocaleString("en-US", { maximumFractionDigits: 4 })} tBNB`
const usd = (p) => (p == null ? "—" : p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const when = (ts) => new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
const pctMove = (bps) => `${(bps / 100).toFixed(2)}%`
function span(sec) {
  const m = Math.max(1, Math.round(Math.abs(sec) / 60))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}
const pct = (x) => (x == null ? "—" : `${Math.round(x * 100)}%`)
const hue = (addr, i) => parseInt(addr.slice(2 + i * 6, 8 + i * 6), 16) % 360
function avatar(addr, name, cls = "") {
  const letter = (name || "").trim()[0] || addr.slice(2, 3)
  return `<span class="avatar ${cls}" style="--h1:${hue(addr, 0)};--h2:${hue(addr, 1)}">${esc(letter.toUpperCase())}</span>`
}
const isLive = (c) => c.status === "Open" && c.expiry > now()
const priceNow = (asset) => S.summary?.prices[asset]?.price
const startOf = (c) => c.entryPrice ?? c.startPreview ?? null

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

// Target price of a call: exact once the start price exists; before that, estimated from Chainlink now.
function targetOf(c, up, moveBps) {
  const start = startOf(c)
  const base = start ?? priceNow(c.asset)
  return base ? { price: base * (1 + ((up ? 1 : -1) * moveBps) / 10000), estimated: start == null, base } : null
}

// ---------------------------------------------------------------- api

async function api(path, params = {}) {
  const u = new URL(path, location.origin)
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, v)
  const r = await fetch(u)
  const d = await r.json()
  if (!r.ok) throw new Error(d.error || r.status)
  S.market = d.market
  return d
}

const viewer = () => (S.account ? S.account.toLowerCase() : undefined)

function callsParams(view, offset, limit) {
  const st = view.status === "mine" ? "all" : view.status
  return { status: st, asset: view.asset, sort: view.sort, q: view.q, mine: view.status === "mine" ? viewer() : undefined, viewer: viewer(), offset, limit }
}

async function loadSummary() {
  S.summary = await api("/api/summary")
  renderKpis()
  renderPost()
  renderLinks()
}

async function loadCalls({ more = false, keep = false } = {}) {
  const v = S.calls
  if (v.status === "mine" && !S.account) {
    v.items = []
    v.total = 0
    return renderCalls()
  }
  const offset = more ? v.items.length : 0
  const limit = keep ? Math.max(PAGE, v.items.length) : PAGE
  const d = await api("/api/calls", callsParams(v, offset, limit))
  v.items = more ? [...v.items, ...d.items] : d.items
  v.total = d.total
  renderCalls()
}

async function loadCallers({ more = false, keep = false } = {}) {
  const v = S.callers
  const offset = more ? v.items.length : 0
  const limit = keep ? Math.max(30, v.items.length) : 30
  const d = await api("/api/callers", { min: v.min, sort: v.sort, q: v.q, offset, limit })
  v.items = more ? [...v.items, ...d.items] : d.items
  v.total = d.total
  renderCallers()
}

async function loadProfile({ more = false, keep = false } = {}) {
  const v = S.profile
  if (!v.address) return
  const offset = more ? v.items.length : 0
  const limit = keep ? Math.max(PAGE, v.items.length) : PAGE
  const [info, calls, streak] = await Promise.all([
    api(`/api/caller/${v.address}`),
    api("/api/calls", { caller: v.address, status: v.status, sort: v.status === "open" ? "ending" : "recent", viewer: viewer(), offset, limit }),
    api("/api/calls", { caller: v.address, status: "ended", sort: "recent", limit: 40 })
  ])
  v.info = info.caller
  v.items = more ? [...v.items, ...calls.items] : calls.items
  v.total = calls.total
  v.streak = streak.items.filter((c) => c.status !== "Open" && c.status !== "Settling").reverse()
  renderProfile()
}

async function refreshWallet() {
  if (!S.account || !S.market) return
  const [res, balance] = await Promise.all([
    publicClient.multicall({
      contracts: [
        { address: S.market, abi, functionName: "nameOf", args: [S.account] },
        { address: S.market, abi, functionName: "owed", args: [S.account] }
      ],
      allowFailure: true
    }),
    publicClient.getBalance({ address: S.account })
  ])
  if (res[0].status === "success") S.myName = res[0].result
  if (res[1].status === "success") S.owed = res[1].result
  S.balance = balance
  renderWallet()
}

// Re-fetch whatever is on screen, keeping how far the reader has scrolled.
async function refreshVisible() {
  const tab = currentTab()
  await loadSummary().catch(() => {})
  if (tab === "calls") await loadCalls({ keep: true }).catch(() => {})
  if (tab === "callers") await loadCallers({ keep: true }).catch(() => {})
  if (tab === "caller") await loadProfile({ keep: true }).catch(() => {})
}

// ---------------------------------------------------------------- modal

function modal(title, html) {
  $("modalTitle").textContent = title
  $("modalBody").innerHTML = html
  $("modal").hidden = false
  const close = () => ($("modal").hidden = true)
  $("modalX").onclick = close
  $("modal").onclick = (e) => e.target === $("modal") && close()
  return close
}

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

// ---------------------------------------------------------------- render: shared

function renderLinks() {
  if (!S.market) return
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
  const t = S.summary.totals
  $("kpis").innerHTML = [
    [t.open, "open calls"],
    [t.callers, "callers"],
    [`${t.right} / ${t.wrong}`, "settled right / wrong"],
    [bnb(t.refunded), "refunded to buyers"]
  ]
    .map(([v, l]) => `<div class="kpi"><b>${esc(v)}</b><span>${l}</span></div>`)
    .join("")
}

function recordHtml(r) {
  if (!r || !r.settled) return `<div class="record"><b>New</b>no settled calls</div>`
  return `<div class="record"><b><span class="r">${r.right}</span> – <span class="w">${r.wrong}</span></b>at least ${pct(r.lb)} right${r.rank ? ` · #${r.rank}` : ""}</div>`
}

// The call's content: decrypted by this wallet, published after the end, or still sealed.
function contentHtml(c) {
  const mineDecrypted = S.decrypted.get(c.id)
  const pub = c.revealed
  const r = pub || mineDecrypted
  const live = isLive(c)
  if (!r) {
    return `<div class="sealed" aria-label="Direction and target are encrypted"><div><span>Direction</span><b>▲ UP</b></div><div><span>Target</span><b>${usd((priceNow(c.asset) || 1234.56) * 1.02)}</b></div><div class="lock"><em>🔒 sealed${live ? "" : " until settled"}</em></div></div>`
  }
  const t = targetOf(c, r.up, r.moveBps)
  const sign = r.up ? "≥" : "≤"
  if (pub && !live && (c.status === "Right" || c.status === "Wrong" || c.status === "Void")) {
    // Settled and published: anyone can check the verdict against the public prices.
    const start = startOf(c)
    const hi = c.high ?? start
    const lo = c.low ?? start
    const best = r.up ? Math.max(hi ?? 0, c.exitPrice ?? 0) : Math.min(lo ?? Infinity, c.exitPrice ?? Infinity)
    let verdict = ""
    if (t && !t.estimated && Number.isFinite(best) && best > 0) {
      const gap = (Math.abs(t.price - best) / t.base) * 100
      const reached = r.up ? best >= t.price : best <= t.price
      verdict = reached ? `${r.up ? "Highest" : "Lowest"} ${usd(best)}: reached.` : `${r.up ? "Highest" : "Lowest"} ${usd(best)}: missed by ${gap.toFixed(2)}%.`
    }
    return `<div class="called ${r.up ? "up" : "down"}">
      <div class="dir">CALLED ${r.up ? "▲ UP" : "▼ DOWN"} AT LEAST ${pctMove(r.moveBps)}</div>
      <b>${t && !t.estimated ? `${sign} ${usd(t.price)}` : "—"}</b> <small>${esc(c.asset)}</small>
      <p>${start ? `From the start price ${usd(start)}. ` : ""}${verdict} Published when the call settled.</p>
    </div>`
  }
  const dist = t && !t.estimated && live && priceNow(c.asset) ? ` Chainlink is at ${usd(priceNow(c.asset))} now, ${Math.abs(((t.price - priceNow(c.asset)) / priceNow(c.asset)) * 100).toFixed(2)}% away.` : ""
  const startNote = !t
    ? "The start price is the first Chainlink update after posting."
    : t.estimated
      ? `Estimated from Chainlink now (${usd(t.base)}); the exact target is fixed at the next Chainlink update after posting.`
      : `Measured from the start price ${usd(t.base)}.`
  return `<div class="open-call ${r.up ? "up" : "down"}">
    <div class="dir">${r.up ? "▲ UP" : "▼ DOWN"} AT LEAST ${pctMove(r.moveBps)}</div>
    <div class="target">${t ? `${t.estimated ? "≈ " : ""}${sign} ${usd(t.price)}` : "target set at the start price"} <small>${esc(c.asset)}</small></div>
    <p>Right if ${esc(c.asset)} ${r.up ? "rises to" : "falls to"} the target at any Chainlink update before ${when(c.expiry)}. ${startNote}${dist}</p>
  </div>`
}

function callCard(c, { hideCaller = false } = {}) {
  const mine = same(c.caller, S.account)
  const paid = c.paid || S.bought.has(c.id)
  const live = isLive(c)
  const now_ = priceNow(c.asset)
  const done = Math.min(1, Math.max(0, (now() - c.postedAt) / (c.expiry - c.postedAt)))
  const decrypted = S.decrypted.has(c.id)

  let pill
  if (live) pill = `<span class="pill open">${span(c.expiry - now())} left</span>`
  else if (c.status === "Open" || c.status === "Settling") pill = `<span class="pill">Checking result</span>`
  else pill = `<span class="pill ${c.status.toLowerCase()}">${{ Right: "Right", Wrong: "Wrong", Void: "Void" }[c.status]}</span>`

  const start = startOf(c)
  let path = ""
  if (start) {
    const hi = c.high ?? c.observedHigh ?? start
    const lo = c.low ?? c.observedLow ?? start
    const end = live ? now_ : c.exitPrice ?? now_
    path = `<div class="range"><div>Start<b>${usd(start)}</b></div><div>High<b>${usd(Math.max(hi, start))}</b></div><div>Low<b>${usd(Math.min(lo, start))}</b></div><div>${live ? "Now" : "End"}<b>${usd(end)}</b></div></div>`
  }
  let outcome = ""
  if (c.status === "Right") outcome = `<div class="result right">✓ Reached its target<small>The caller earned ${bnb(c.price * c.buyers * 0.9)} and got the bond back.</small></div>`
  if (c.status === "Wrong") outcome = `<div class="result wrong">✗ Never reached its target<small>${c.buyers ? `${c.buyers} buyer${c.buyers === 1 ? "" : "s"} refunded, ` : ""}${bnb(c.bond)} bond burned.${paid ? ` You got your ${bnb(c.price)} back${c.refundSent ? "" : " (sending)"}.` : ""}</small></div>`
  if (c.status === "Void") outcome = `<div class="result void">No Chainlink price in time: everyone refunded<small>This call does not count.</small></div>`
  if (!live && (c.status === "Open" || c.status === "Settling")) {
    const eta = c.expiry + TOUCH_GRACE_S - now()
    outcome = `<div class="result wait">Ended. ${eta > 0 ? `Result in about ${span(eta)}` : "Result in a few minutes"}<small>Late prices from the call's window can still count until then. The call is published with the result.</small></div>`
  }

  let foot
  if (live && !mine && !paid) {
    foot = `<button class="primary unlock" data-unlock="${c.id}"><span>Unlock this call</span><span>${bnb(c.price)}</span></button>
      <p>Full refund if it never reaches its target · ${c.buyers} unlocked · caller's bond ${bnb(c.bond)}</p>`
  } else if ((mine || paid) && live && !decrypted) {
    foot = `<div class="row"><button class="ghost" data-reveal="${c.id}">${mine ? "Show my call" : "Show the call"}</button></div><p>${mine ? "Your call" : `You paid ${bnb(c.price)}`} · ${c.buyers} unlocked</p>`
  } else if (mine || paid) {
    foot = `<p>${mine ? `Your call · ${c.buyers} unlocked · bond ${bnb(c.bond)}` : `You paid ${bnb(c.price)} · refunded if it never reaches the target`}</p>`
  } else {
    foot = `<p>${c.buyers} unlocked · price ${bnb(c.price)}</p>`
  }

  const who = hideCaller
    ? ""
    : `<div class="who"><a class="who-link" href="#caller/${c.caller}" title="See this caller's record">${avatar(c.caller, c.callerName)}<span class="who-text"><b>${esc(c.callerName || short(c.caller))}</b><span>${short(c.caller)}${mine ? " · you" : ""}</span></span></a>${recordHtml(c.callerRecord)}</div>`
  return `<article class="call">
    ${who}
    <div class="asset-line"><span class="asset">${esc(c.asset)}</span><span class="asset-now">${live ? `now ${usd(now_)}` : `ended ${when(c.expiry)}`}</span>${pill}</div>
    ${live ? `<div class="timebar" title="${Math.round(done * 100)}% of the call's time has passed"><i style="width:${(done * 100).toFixed(1)}%"></i></div>` : ""}
    ${contentHtml(c)}
    ${path}
    ${outcome}
    <div class="call-foot">${foot}</div>
  </article>`
}

function wireCards(root) {
  for (const b of root.querySelectorAll("[data-unlock]")) b.onclick = () => unlock(Number(b.dataset.unlock))
  for (const b of root.querySelectorAll("[data-reveal]")) b.onclick = () => reveal(Number(b.dataset.reveal))
}

function findCall(id) {
  return [...S.calls.items, ...S.profile.items].find((c) => c.id === id)
}

// ---------------------------------------------------------------- render: calls

const SORTS = {
  open: [["ending", "Ending soon"], ["best", "Most reliable callers"], ["newest", "Newest"], ["cheapest", "Cheapest"], ["popular", "Most unlocked"]],
  ended: [["recent", "Recently ended"], ["best", "Most reliable callers"]],
  mine: [["ending", "Open first"], ["newest", "Newest"], ["recent", "Recently ended"]],
  all: [["ending", "Open first"], ["newest", "Newest"], ["best", "Most reliable callers"]]
}

function renderCallsControls() {
  const v = S.calls
  for (const b of document.querySelectorAll("[data-status]")) b.classList.toggle("on", b.dataset.status === v.status)
  const opts = SORTS[v.status]
  if (!opts.some(([k]) => k === v.sort)) v.sort = opts[0][0]
  $("cSort").innerHTML = opts.map(([k, l]) => `<option value="${k}" ${k === v.sort ? "selected" : ""}>${l}</option>`).join("")
}

function renderCalls() {
  renderCallsControls()
  const v = S.calls
  const emptyText = {
    open: v.q || v.asset !== "all" ? "No open calls match." : "No open calls right now. Look at ended ones, or post the first.",
    ended: "Nothing has ended yet.",
    mine: S.account ? "You have not posted or unlocked any call yet." : "Connect your wallet to see your calls.",
    all: "No calls match."
  }[v.status]
  $("callsCount").textContent = v.total ? `Showing ${v.items.length} of ${v.total}` : ""
  $("callsGrid").innerHTML = v.items.length ? v.items.map((c) => callCard(c)).join("") : `<p class="empty">${emptyText}</p>`
  $("callsMore").hidden = v.items.length >= v.total
  wireCards($("callsGrid"))
}

// ---------------------------------------------------------------- render: callers and one caller

function renderCallers() {
  const v = S.callers
  for (const b of document.querySelectorAll("[data-min]")) b.classList.toggle("on", Number(b.dataset.min) === v.min)
  $("kSort").value = v.sort
  $("callersCount").textContent = v.total ? `Showing ${v.items.length} of ${v.total}` : ""
  $("callersList").innerHTML = v.items.length
    ? v.items
        .map(
          (c) => `<a class="caller-row" href="#caller/${c.address}">
        <span class="rank">${c.rank ? `#${c.rank}` : "—"}</span>
        <div class="who">${avatar(c.address, c.name)}<span class="who-text"><b>${esc(c.name || short(c.address))}</b><span>${short(c.address)}${same(c.address, S.account) ? " · you" : ""}</span></span></div>
        <div class="stat"><b><span style="color:var(--up)">${c.right}</span> – <span style="color:var(--down)">${c.wrong}</span></b><span>right – wrong</span></div>
        <div class="stat hide-sm"><b>${pct(c.lb)}</b><span>at least right (95%)</span><div class="bar"><i style="width:${(c.hitRate ?? 0) * 100}%"></i></div></div>
        <div class="stat hide-sm"><b>${c.avgMoveBps == null ? "—" : pctMove(c.avgMoveBps)}</b><span>average target</span></div>
        <span class="ghost">${c.open ? `${c.open} open` : "Record"}</span>
      </a>`
        )
        .join("")
    : `<p class="empty">${v.q || v.min ? "No callers match." : "No callers yet. Be the first: post a call."}</p>`
  $("callersMore").hidden = v.items.length >= v.total
}

function renderProfile() {
  const v = S.profile
  const c = v.info
  if (!c) return
  const n = c.settled || 0
  $("profile").innerHTML = `<div class="profile-head">${avatar(c.address, c.name)}<div><h2>${esc(c.name || short(c.address))}</h2><span><a href="${EXPLORER}/address/${c.address}">${c.address}</a>${same(c.address, S.account) ? " · you" : ""}</span></div></div>
    <div class="stats">
      <div><b>${c.rank ? `#${c.rank}` : "—"}</b><span>rank (most reliable)</span></div>
      <div><b><span style="color:var(--up)">${c.right ?? 0}</span> – <span style="color:var(--down)">${c.wrong ?? 0}</span></b><span>right – wrong</span></div>
      <div><b>${n ? pct(c.hitRate) : "—"}</b><span>hit rate</span></div>
      <div><b>${pct(c.lb)}</b><span>at least right (95%)</span></div>
      <div><b>${c.avgMoveBps == null ? "—" : pctMove(c.avgMoveBps)}</b><span>average target</span></div>
      <div><b>${bnb(c.earned ?? 0)}</b><span>earned from right calls</span></div>
      <div><b>${c.open ?? 0}</b><span>open now</span></div>
    </div>
    ${v.streak.length ? `<div class="streak">Last ${v.streak.length}, oldest first: ${v.streak.map((x) => `<i class="${x.status === "Right" ? "r" : x.status === "Wrong" ? "w" : "v"}" title="${esc(x.asset)} ${x.status} ${when(x.expiry)}"></i>`).join("")}</div>` : ""}`
  for (const b of document.querySelectorAll("[data-pstatus]")) b.classList.toggle("on", b.dataset.pstatus === v.status)
  $("profileCount").textContent = v.total ? `Showing ${v.items.length} of ${v.total}` : ""
  $("profileGrid").innerHTML = v.items.length ? v.items.map((x) => callCard(x, { hideCaller: true })).join("") : `<p class="empty">${v.status === "open" ? "No open calls from this caller right now." : "No past calls yet."}</p>`
  $("profileMore").hidden = v.items.length >= v.total
  wireCards($("profileGrid"))
}

// ---------------------------------------------------------------- post form

const formMove = () => Number($("fMove").value)
const formPrice = () => Number($("fPrice").value)

function renderPost() {
  if (!S.summary) return
  $("fAsset").innerHTML = Object.entries(FEEDS)
    .map(([a, n]) => `<button type="button" data-feed="${a}" class="${a === S.form.feed ? "on" : ""}">${n.split("/")[0]}<small>${usd(priceNow(n))}</small></button>`)
    .join("")
  for (const b of $("fAsset").querySelectorAll("button")) b.onclick = () => ((S.form.feed = b.dataset.feed), renderPost())
  $("nameNudge").innerHTML = S.account && !S.myName ? `<div class="nudge"><span>Buyers will see your name next to your record. You have not set one yet.</span><button class="ghost" id="nudgeName">Set my name</button></div>` : ""
  if ($("nudgeName")) $("nudgeName").onclick = editName
  updatePreview()
}

function updatePreview() {
  const asset = FEEDS[S.form.feed]
  const nowPrice = priceNow(asset)
  const move = Math.max(1, formMove() || 0)
  const price = formPrice() || 0
  const bond = Math.max(price, MIN_BOND_BNB)
  const target = nowPrice ? nowPrice * (1 + ((S.form.up ? 1 : -1) * move) / 100) : null
  const ends = now() + S.form.hours * 3600
  $("postPreview").innerHTML = `<h3>Your call, as buyers will read it</h3>
    <div class="open-call ${S.form.up ? "up" : "down"}">
      <div class="dir">${S.form.up ? "▲ UP" : "▼ DOWN"} AT LEAST ${move.toFixed(2)}%</div>
      <div class="target">≈ ${S.form.up ? "≥" : "≤"} ${usd(target)} <small>${esc(asset)}</small></div>
      <p>Right if ${esc(asset)} ${S.form.up ? "rises to" : "falls to"} the target at any Chainlink update before ${when(ends)}. The exact start is the first Chainlink price after you post (now ${usd(nowPrice)}). Everyone can read it once it settles.</p>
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

function wireLists() {
  const debounce = (fn, ms = 300) => {
    let t
    return (...a) => (clearTimeout(t), (t = setTimeout(() => fn(...a), ms)))
  }
  for (const b of document.querySelectorAll("[data-status]")) {
    b.onclick = async () => {
      S.calls.status = b.dataset.status
      S.calls.sort = SORTS[S.calls.status][0][0]
      if (S.calls.status === "mine" && !S.account && !(await connect())) return
      loadCalls()
    }
  }
  $("cAsset").innerHTML = `<option value="all">All assets</option>` + Object.values(FEEDS).map((n) => `<option value="${n}">${n}</option>`).join("")
  $("cAsset").onchange = () => ((S.calls.asset = $("cAsset").value), loadCalls())
  $("cSort").onchange = () => ((S.calls.sort = $("cSort").value), loadCalls())
  $("cSearch").oninput = debounce(() => ((S.calls.q = $("cSearch").value.trim()), loadCalls()))
  $("callsMore").onclick = () => loadCalls({ more: true })
  for (const b of document.querySelectorAll("[data-min]")) b.onclick = () => ((S.callers.min = Number(b.dataset.min)), loadCallers())
  $("kSort").onchange = () => ((S.callers.sort = $("kSort").value), loadCallers())
  $("kSearch").oninput = debounce(() => ((S.callers.q = $("kSearch").value.trim()), loadCallers()))
  $("callersMore").onclick = () => loadCallers({ more: true })
  for (const b of document.querySelectorAll("[data-pstatus]")) b.onclick = () => ((S.profile.status = b.dataset.pstatus), loadProfile())
  $("profileMore").onclick = () => loadProfile({ more: true })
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
    await refreshWallet()
    renderPost()
    await refreshVisible()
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
    <p><button class="primary" id="nameBtn">${S.myName ? "Change my name" : "Set my name"}</button> <button class="ghost" id="myCallsBtn">My calls</button> <a class="ghost" href="#caller/${S.account}" id="myRecordBtn">My record</a></p>
    <p class="msg">Need test BNB? <a href="${FAUCET}">BNB Chain faucet</a> (or the faucet bot in the BNB Chain Telegram).</p>`
  )
  $("nameBtn").onclick = editName
  $("myRecordBtn").onclick = () => ($("modal").hidden = true)
  $("myCallsBtn").onclick = () => {
    $("modal").hidden = true
    S.calls.status = "mine"
    S.calls.sort = SORTS.mine[0][0]
    go("#calls")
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
      const hash = await write({ functionName: "setName", args: [v] })
      job.step(1)
      await waitTx(hash)
      S.myName = v
      job.done(`<p class="msg good">Saved. Buyers now see “${esc(v)}”.</p>`)
      renderWallet()
      renderPost()
      setTimeout(refreshVisible, 16000)
    } catch (e) {
      job.fail(e)
    }
  }
}

async function withdraw() {
  const job = progress("Collecting your BNB", ["Confirm in your wallet", "Wait for the block"])
  try {
    job.step(0)
    const hash = await write({ functionName: "withdraw" })
    job.step(1)
    await waitTx(hash)
    job.done(`<p class="msg good">Sent to your wallet.</p>`)
    await refreshWallet()
  } catch (e) {
    job.fail(e)
  }
}

// BSC testnet RPCs sometimes report a fee of 0, and a 0-fee transaction is never mined. Suggest at least 0.1 gwei;
// the wallet shows it and the user can still change it.
const MIN_FEE = 100_000_000n
async function fees() {
  const reported = await publicClient.getGasPrice().catch(() => 0n)
  const fee = reported > MIN_FEE ? reported : MIN_FEE
  return { maxFeePerGas: fee * 2n, maxPriorityFeePerGas: fee }
}
async function write(args) {
  return S.wallet.writeContract({ address: S.market, abi, ...(await fees()), ...args })
}

async function waitTx(hash) {
  const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 300_000 })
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
  S.decrypted.set(c.id, { up, moveBps })
  return { up, moveBps }
}

function followHtml(c, r) {
  const t = targetOf(c, r.up, r.moveBps)
  const sign = r.up ? "≥" : "≤"
  return `<div class="open-call ${r.up ? "up" : "down"}" style="margin-top:8px">
    <div class="dir">${r.up ? "▲ UP" : "▼ DOWN"} AT LEAST ${pctMove(r.moveBps)}</div>
    <div class="target">${t ? `${t.estimated ? "≈ " : ""}${sign} ${usd(t.price)}` : "target set at the start price"} <small>${esc(c.asset)}</small></div>
    <p>Right if it ${r.up ? "rises to" : "falls to"} the target at any Chainlink update before ${when(c.expiry)}.${t?.estimated ? " Estimated from Chainlink now; fixed at the next update after posting." : ""}</p>
    <p><b>To follow it:</b> ${r.up ? "buy" : "sell or short"} ${esc(c.asset.split("/")[0])} on your own exchange before it ends. This site does not trade for you; it only sells the call.</p>
  </div>`
}

function rerenderCurrent() {
  const tab = currentTab()
  if (tab === "calls") renderCalls()
  if (tab === "caller") renderProfile()
}

async function reveal(id) {
  const c = findCall(id)
  const job = progress("Reading the call", ["Load decryption", "Sign a free message in your wallet", "Decrypt in this browser"])
  try {
    const r = await decryptCall(c, job, 0)
    job.done(followHtml(c, r))
    rerenderCurrent()
  } catch (e) {
    job.fail(e)
  }
}

async function unlock(id) {
  if (!S.account && !(await connect())) return
  const c = findCall(id)
  if (!c) return
  const rec = c.callerRecord || {}
  if (S.balance == null) await refreshWallet()
  const balance = S.balance ?? 0n
  const price = BigInt(c.priceWei)
  const tooLittle = balance < price + parseEther("0.0002")
  modal(
    "Unlock this call",
    `<div class="who">${avatar(c.caller, c.callerName)}<span class="who-text"><b>${esc(c.callerName || short(c.caller))}</b><span>${rec.right ?? 0} right · ${rec.wrong ?? 0} wrong${rec.settled ? ` · at least ${pct(rec.lb)} right` : ""}</span></span></div>
    <div class="bill">
      <span>${esc(c.asset)} call, ends ${when(c.expiry)}</span><span></span>
      <span class="sub">You pay</span><span class="total">${bnb(c.price)}</span>
      <span class="sub">Network fee</span><span class="sub">under 0.0001 tBNB</span>
    </div>
    <ul class="facts">
      <li><b>You get:</b> the direction (up or down) and the exact target price now, while it can still be traded. Everyone else sees it only after it settles.</li>
      <li><b>If it never reaches the target:</b> your ${bnb(c.price)} comes back to this wallet automatically, about an hour after the call ends.</li>
      <li><b>If it does:</b> the caller keeps it (10% goes to the platform).</li>
      <li>After paying, you sign one free message to read it. No second payment.</li>
    </ul>
    ${tooLittle ? `<p class="msg bad">This wallet has ${bnb(formatEther(balance))}. Get test BNB from the <a href="${FAUCET}">faucet</a> first.</p>` : ""}
    <button class="primary big" id="payBtn" ${tooLittle ? "disabled" : ""}>Pay ${bnb(c.price)} and unlock</button>`
  )
  $("payBtn").onclick = async () => {
    const job = progress("Unlocking the call", [`Pay ${bnb(c.price)} (confirm in your wallet)`, "Wait for the block", "Load decryption", "Sign a free message in your wallet", "Decrypt in this browser"])
    try {
      job.step(0)
      const hash = await write({ functionName: "buy", args: [BigInt(id)], value: price })
      job.step(1)
      await waitTx(hash)
      S.bought.add(id)
      const r = await decryptCall(c, job, 2)
      job.done(followHtml(c, r))
      rerenderCurrent()
      await refreshWallet()
    } catch (e) {
      job.fail(e)
      rerenderCurrent()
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
  const minBond = parseEther(String(MIN_BOND_BNB))
  const bond = price > minBond ? price : minBond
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
    const hash = await write({ functionName: "post", args: [S.form.feed, expiry, price, h(encryptedValues[0]), h(encryptedValues[1]), inputProof], value: bond })
    job.step(4)
    await waitTx(hash)
    job.done(`<p class="msg good">Posted. It is live now; the start price is the next Chainlink update.</p><button class="primary" id="seeMine">See my call</button>`)
    $("seeMine").onclick = () => {
      $("modal").hidden = true
      S.calls.status = "mine"
      S.calls.sort = SORTS.mine[0][0]
      go("#calls")
    }
    await refreshWallet()
    setTimeout(refreshVisible, 16000)
  } catch (e) {
    job.fail(e)
  }
}

// ---------------------------------------------------------------- routing and start

function currentTab() {
  const h = location.hash.replace("#", "")
  if (h.startsWith("caller/")) return "caller"
  return ["calls", "callers", "post", "how"].includes(h) ? h : "calls"
}

function go(hash) {
  if (location.hash === hash) route()
  else location.hash = hash
}

async function route() {
  const tab = currentTab()
  for (const v of document.querySelectorAll(".view")) v.hidden = v.id !== `view-${tab}`
  for (const a of document.querySelectorAll("[data-tab]")) a.classList.toggle("on", a.dataset.tab === tab || (tab === "caller" && a.dataset.tab === "callers"))
  window.scrollTo({ top: 0 })
  try {
    if (tab === "calls") await loadCalls()
    if (tab === "callers") await loadCallers()
    if (tab === "caller") {
      const addr = location.hash.slice("#caller/".length)
      if (!same(S.profile.address, addr)) Object.assign(S.profile, { address: addr, status: "open", items: [], total: 0, info: null, streak: [] })
      await loadProfile()
      if (!S.profile.total && S.profile.status === "open") {
        S.profile.status = "ended"
        await loadProfile()
      }
    }
  } catch (e) {
    const target = { calls: "callsGrid", callers: "callersList", caller: "profileGrid" }[tab]
    if (target) $(target).innerHTML = `<p class="empty err">${esc(e.message)}</p>`
  }
}

$("walletBtn").onclick = () => (S.account ? accountModal() : connect())
renderWallet()
window.addEventListener("hashchange", route)
wireForm()
wireLists()
await loadSummary().catch((e) => ($("callsGrid").innerHTML = `<p class="empty err">${esc(e.message)}</p>`))
await route()
// With nothing open, start on ended calls so a first visit sees results instead of an empty list.
if (currentTab() === "calls" && S.calls.status === "open" && !S.calls.total) {
  S.calls.status = "ended"
  S.calls.sort = "recent"
  await loadCalls()
}
setInterval(refreshVisible, 15000)
setInterval(() => currentTab() === "calls" && renderCalls(), 60000)
