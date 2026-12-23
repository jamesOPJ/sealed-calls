import {
  createPublicClient,
  createWalletClient,
  custom,
  http,
  formatEther,
  parseEther,
  keccak256,
  toBytes,
  isAddress,
  getAddress,
  parseAbi,
  parseEventLogs,
  BaseError,
  ContractFunctionRevertedError,
} from 'viem';
import { bscTestnet as chain, bsc, sepolia as viemSepolia } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mountReplay } from './replay.js';
import artifact from '../../artifacts/contracts/SealedCalls.sol/SealedCalls.json';
import {
  RPC,
  SEPOLIA_RPC,
  EXPLORER,
  SOURCIFY,
  REPO,
  VIDEO,
  FAUCET,
  MIN_BOND_BNB,
  POST_FEE_BNB,
  MAINNET_RPC,
  MAINNET_EXPLORER,
  FOURMEME_HELPER3,
  FOURMEME_MANAGER2,
  fourMemeTokenUrl,
  pancakeSwapUrl,
  movedBps,
} from './config.js';

const abi = artifact.abi;
const helperAbi = parseAbi([
  'function tryBuy(address token, uint256 amount, uint256 funds) view returns (address tokenManager, address quote, uint256 estimatedAmount, uint256 estimatedCost, uint256 estimatedFee, uint256 amountMsgValue, uint256 amountApproval, uint256 amountFunds)',
]);
const managerAbi = parseAbi([
  'function buyTokenAMAP(address token, address to, uint256 funds, uint256 minAmount) payable',
]);
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
// BNB amount to wei; null for text the chain cannot take (empty, negative, 1e-7).
const toWei = (v) => {
  try {
    const wei = parseEther(String(v).trim());
    return wei > 0n ? wei : null;
  } catch {
    return null;
  }
};
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const publicClient = createPublicClient({ chain, transport: http(RPC) });
const mainnetClient = createPublicClient({ chain: bsc, transport: http(MAINNET_RPC) });
const PAGE = 24;
const ZERO = '0x0000000000000000000000000000000000000000';

const S = {
  summary: null,
  market: null,
  priceBook: null,
  account: null,
  trial: null, // the test wallet kept in this browser, when that is the one in use
  balance: null,
  myName: '',
  owed: 0n,
  bought: new Set(), // paid in this session, before the server has indexed it
  refunded: new Set(), // refunds collected by hand in this session, before the server has indexed them
  decrypted: new Map(), // call id -> { up, moveBps } read in this browser tab (kept across a wallet switch, see rememberRead)
  calls: { status: 'open', token: 'all', sort: 'ending', q: '', items: [], total: 0 },
  callers: { min: 0, sort: 'rank', q: '', items: [], total: 0 },
  profile: { address: null, status: 'open', items: [], total: 0, info: null, streak: [] },
  single: { id: null, call: null },
  form: { token: null, up: true, hours: 24 },
};

// ---------------------------------------------------------------- formatting

const now = () => Date.now() / 1000;
const bnb = (v) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 4 })} tBNB`;
const SUB = '₀₁₂₃₄₅₆₇₈₉';
// Memecoin prices are tiny: 0.00000001311 is shown as 0.0₇1311 (seven zeros after the point).
function fmtP(p) {
  if (p == null || !Number.isFinite(p)) return '—';
  if (p >= 1) return p.toLocaleString('en-US', { maximumFractionDigits: 4 });
  if (p >= 0.001) return p.toPrecision(4);
  const s = p.toExponential(3); // e.g. 1.311e-8
  const [m, e] = s.split('e');
  const zeros = -Number(e) - 1;
  const digits = m.replace('.', '').replace(/0+$/, '') || '0';
  return `0.0${String(zeros)
    .split('')
    .map((d) => SUB[d])
    .join('')}${digits}`;
}
const priceText = (p, quote) => `${fmtP(p)} ${esc(quote || 'BNB')}`;
const when = (ts) =>
  new Date(ts * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const pctMove = (bps) => `${(bps / 100).toFixed(bps % 100 ? 2 : 0)}%`;
function span(sec) {
  const m = Math.max(1, Math.round(Math.abs(sec) / 60));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const signed = (x) => (x > 0 ? `+${x}` : `${x}`);
const hue = (addr, i) => parseInt(addr.slice(2 + i * 6, 8 + i * 6), 16) % 360;
// The author's own wallets carry a "demo" tag wherever a name is shown.
const demoTag = (addr) =>
  S.demo?.has(String(addr).toLowerCase())
    ? ` <span class="tag demo" title="A demo account run by the author, to keep calls on the site">demo</span>`
    : S.trialSet?.has(String(addr).toLowerCase())
      ? ` <span class="tag trial" title="A test wallet made on this site by a visitor">trial</span>`
      : '';

function avatar(addr, name, cls = '') {
  const letter = [...(name || '').trim()][0] || addr.slice(2, 3);
  return `<span class="avatar ${cls}" style="--h1:${hue(addr, 0)};--h2:${hue(addr, 1)}">${esc(letter.toUpperCase())}</span>`;
}
const isLive = (c) => c.status === 'Open' && c.expiry > now();
const startOf = (c) => c.entryPrice ?? c.startPreview ?? null;

function errText(e) {
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError);
    const name = revert?.data?.errorName;
    const friendly = {
      CallRunning: 'You already have a running call on this token. One at a time per token.',
      Expired: 'This call has ended; it can no longer be unlocked.',
      AlreadyBought: 'You already unlocked this call.',
      OwnCall: 'This is your own call.',
      NameTaken: 'Someone already uses that name.',
      BadName: 'Names are 3 to 32 characters: letters, digits, _ - . or non-English characters, no spaces.',
      WrongAmount: 'The amount sent does not match the price. Reload the page and try again.',
      NoToken: 'Pick a token first.',
      NothingToRefund: 'Nothing left to refund to this wallet for this call. It may already have been sent.',
    }[name];
    if (friendly) return friendly;
    if (name) return `The contract refused: ${name}`;
    if (/insufficient funds/i.test(e.message))
      return 'Not enough BNB in this wallet for the amount plus the network fee.';
    if (/User rejected|denied/i.test(e.message)) return 'You cancelled it in your wallet.';
    return e.shortMessage || e.message;
  }
  return String(e?.message || e).split('\n')[0];
}

// Target price: exact once the start price exists; before that, estimated from the latest relayed price.
function targetOf(c, up, moveBps) {
  const start = startOf(c);
  const base = start ?? c.priceNow;
  return base ? { price: base * (1 + ((up ? 1 : -1) * moveBps) / 10000), estimated: start == null, base } : null;
}

// ---------------------------------------------------------------- api

async function api(path, params = {}) {
  const u = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  let r, d;
  try {
    r = await fetch(u);
    d = await r.json();
  } catch {
    throw new Error('Could not reach the site right now. This page tries again by itself.');
  }
  if (!r.ok) throw new Error(d.error || `The site answered with an error (${r.status}).`);
  S.updatedAt = d.updatedAt;
  S.serverAhead = d.now - Date.now() / 1000; // this device's clock may be off
  renderStale();
  S.market = d.market;
  S.priceBook = d.priceBook;
  S.demo = new Set(d.demoAccounts || []);
  S.trialSet = new Set(d.trialAccounts || []);
  return d;
}

// When the site cannot read the chain, the page still answers, with what it knew: say so.
function renderStale() {
  const age = Date.now() / 1000 + S.serverAhead - S.updatedAt / 1000;
  $('stale').hidden = !(age > 300);
  $('stale').textContent =
    `This page is ${span(age)} behind: the site cannot read BNB Chain testnet right now. Calls and payments on the chain are not affected.`;
}

// Lists are loaded again on every click and every 15 s (keep). An answer that arrives after a newer question is
// dropped, and the 15 s refresh never overtakes something the visitor asked for. True when the answer was used.
const asked = { calls: 0, callers: 0, profile: 0, single: 0 };
const pending = {};
const latest = (what) => {
  const mine = ++asked[what];
  return () => mine === asked[what];
};
async function loading(what, keep, read) {
  if (keep && pending[what]) return false;
  const newest = latest(what);
  if (!keep) pending[what] = newest;
  try {
    return (await read(newest)) === true;
  } finally {
    if (pending[what] === newest) delete pending[what];
  }
}

const viewer = () => (S.account ? S.account.toLowerCase() : undefined);

// Calls read in this tab survive a reload, so a buyer can switch to another wallet to trade (the page reloads on an
// account change) without the call disappearing. Kept in sessionStorage: this tab only, gone when it is closed.
const READ_KEY = 'sealedcalls:read';
function restoreRead() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(READ_KEY) || 'null');
    if (saved && same(saved.market, S.market))
      for (const [id, r] of Object.entries(saved.calls)) S.decrypted.set(Number(id), r);
  } catch {}
}
function rememberRead() {
  try {
    sessionStorage.setItem(READ_KEY, JSON.stringify({ market: S.market, calls: Object.fromEntries(S.decrypted) }));
  } catch {}
}

async function loadSummary() {
  S.summary = await api('/api/summary');
  if (!S.decrypted.size) restoreRead();
  renderKpis();
  renderTokenFilter();
  renderPost();
  renderLinks();
}

const loadCalls = (o = {}) => loading('calls', o.keep, (newest) => readCalls(o, newest));
async function readCalls({ more = false, keep = false }, newest) {
  const v = S.calls;
  if (v.status === 'mine' && !S.account) {
    v.items = [];
    v.total = 0;
    renderCalls();
    return true;
  }
  const offset = more ? v.items.length : 0;
  const limit = keep ? Math.max(PAGE, v.items.length) : PAGE;
  const d = await api('/api/calls', {
    status: v.status === 'mine' ? 'all' : v.status,
    token: v.token === 'all' ? undefined : v.token,
    sort: v.sort,
    q: v.q,
    mine: v.status === 'mine' ? viewer() : undefined,
    viewer: viewer(),
    offset,
    limit,
  });
  if (!newest()) return;
  v.items = more ? [...v.items, ...d.items] : d.items;
  v.total = d.total;
  renderCalls();
  return true;
}

const loadCallers = (o = {}) => loading('callers', o.keep, (newest) => readCallers(o, newest));
async function readCallers({ more = false, keep = false }, newest) {
  const v = S.callers;
  const offset = more ? v.items.length : 0;
  const limit = keep ? Math.max(30, v.items.length) : 30;
  const d = await api('/api/callers', { min: v.min, sort: v.sort, q: v.q, offset, limit });
  if (!newest()) return;
  v.items = more ? [...v.items, ...d.items] : d.items;
  v.total = d.total;
  renderCallers();
  return true;
}

const loadProfile = (o = {}) => loading('profile', o.keep, (newest) => readProfile(o, newest));
async function readProfile({ more = false, keep = false }, newest) {
  const v = S.profile;
  if (!v.address) return;
  const offset = more ? v.items.length : 0;
  const limit = keep ? Math.max(PAGE, v.items.length) : PAGE;
  const [info, calls, streak] = await Promise.all([
    api(`/api/caller/${v.address}`),
    api('/api/calls', {
      caller: v.address,
      status: v.status,
      sort: v.status === 'open' ? 'ending' : 'recent',
      viewer: viewer(),
      offset,
      limit,
    }),
    api('/api/calls', { caller: v.address, status: 'ended', sort: 'recent', limit: 40 }),
  ]);
  if (!newest()) return;
  v.info = info.caller;
  v.items = more ? [...v.items, ...calls.items] : calls.items;
  v.total = calls.total;
  v.streak = streak.items.filter((c) => c.status !== 'Open' && c.status !== 'Settling').reverse();
  renderProfile();
  return true;
}

async function refreshWallet() {
  if (!S.account || !S.market) return;
  const [res, balance] = await Promise.all([
    publicClient.multicall({
      contracts: [
        { address: S.market, abi, functionName: 'nameOf', args: [S.account] },
        { address: S.market, abi, functionName: 'owed', args: [S.account] },
      ],
      allowFailure: true,
    }),
    publicClient.getBalance({ address: S.account }),
  ]);
  if (res[0].status === 'success') S.myName = res[0].result;
  if (res[1].status === 'success') S.owed = res[1].result;
  S.balance = balance;
  renderWallet();
}

async function refreshVisible() {
  const tab = currentTab();
  await loadSummary().catch(() => {});
  if (tab === 'calls') await loadCalls({ keep: true }).catch(() => {});
  if (tab === 'callers') await loadCallers({ keep: true }).catch(() => {});
  if (tab === 'caller') await loadProfile({ keep: true }).catch(() => {});
  if (tab === 'call') await loadSingle().catch(() => {});
}

// ---------------------------------------------------------------- modal

function modal(title, html) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  $('modal').hidden = false;
  const close = () => ($('modal').hidden = true);
  $('modalX').onclick = close;
  $('modal').onclick = (e) => e.target === $('modal') && close();
  return close;
}

// A test wallet signs by itself, so the steps that say "in your wallet" lose those words.
const ask = (s) =>
  S.trial
    ? s
        .replace(/^Confirm in your wallet$/, 'Sign and send')
        .replace(/ \(confirm in your wallet\)$/, '')
        .replace(/ in your wallet$/, '')
    : s;

function progress(title, steps) {
  steps = steps.map(ask);
  modal(
    title,
    `<ul class="progress">${steps.map((s, i) => `<li id="ps${i}"><i></i><div>${esc(s)}<small></small></div></li>`).join('')}</ul><div class="msg" id="psMsg"></div><div id="psAfter"></div>`,
  );
  // This job's own elements: another window may replace them while a wallet prompt is up.
  const items = steps.map((_, i) => $(`ps${i}`));
  const msg = $('psMsg');
  const after = $('psAfter');
  let cur = -1;
  const set = (i, cls, note) => {
    const li = items[i];
    li.className = cls;
    if (note !== undefined) li.querySelector('small').textContent = note;
  };
  return {
    step(i, note) {
      if (cur >= 0 && cur !== i) set(cur, 'done');
      cur = i;
      set(i, 'active', note);
    },
    note(text) {
      if (cur >= 0) set(cur, 'active', text);
    },
    // The transaction is out: its link stays on screen whatever happens next.
    sent(hash, explorer = EXPLORER) {
      const link = `<p class="msg"><a href="${explorer}/tx/${hash}" target="_blank" rel="noopener">Sent. Follow it on BscScan</a></p>`;
      if (after.isConnected) after.innerHTML = link;
      else modal(title, link);
    },
    done(html) {
      if (cur >= 0) set(cur, 'done');
      after.innerHTML = html || '';
      return after.isConnected;
    },
    fail(e) {
      if (cur >= 0) set(cur, e?.pending ? 'active' : 'fail');
      msg.className = e?.pending ? 'msg' : 'msg bad';
      msg.textContent = errText(e);
    },
  };
}

// ---------------------------------------------------------------- render: shared

function renderLinks() {
  if (!S.market) return;
  const links = [
    `<a href="${EXPLORER}/address/${S.market}">Contract on BscScan</a>`,
    `<a href="${SOURCIFY}${S.market}">Verified source</a>`,
  ];
  if (REPO) links.push(`<a href="${REPO}">Code</a>`);
  if (VIDEO) links.push(`<a href="${VIDEO}">Video</a>`);
  $('footLinks').innerHTML = links.join(' · ');
  $('howLinks').innerHTML = links.join(' · ');
}

mountReplay($('replay'));

function renderWallet() {
  const b = $('walletBtn');
  $('trialHome').hidden = !!S.account;
  if (!S.account) {
    b.className = 'wallet-btn disconnected';
    b.innerHTML = 'Connect wallet';
    return;
  }
  b.className = 'wallet-btn';
  const bal = S.balance == null ? '' : `<small>${Number(formatEther(S.balance)).toFixed(3)} tBNB</small>`;
  b.innerHTML = `${avatar(S.account, S.myName, 'sm')}<span>${esc(S.myName || short(S.account))}${S.trial ? ' <em class="trial-mark">test</em>' : ''}</span>${bal}`;
}

function renderKpis() {
  const t = S.summary.totals;
  $('kpis').innerHTML = [
    [t.open, 'open calls'],
    [t.tokens, 'Four.meme tokens'],
    [`${t.right} / ${t.wrong}`, 'settled right / wrong'],
    [bnb(t.refunded), 'refunded to buyers'],
  ]
    .map(([v, l]) => `<div class="kpi"><b>${esc(v)}</b><span>${l}</span></div>`)
    .join('');
}

// A record splits into two questions a buyer can judge: did the token move as far as the target (either way), and when
// it did, did the caller pick the right direction (a coin would pick it half the time). A right call needs both.
const MIN_RANKED = 3;
const pct0 = (x) => `${Math.round(x * 100)}%`;
const rightRate = (r) => pct0(r.right / r.settled);

function recordHtml(r) {
  if (!r || !r.settled) return `<div class="record"><b>New</b>no settled calls</div>`;
  return `<div class="record"><b><span class="r">${r.right}</span> – <span class="w">${r.wrong}</span></b>${rightRate(r)} right${r.rank ? ` · #${r.rank}` : ''}</div>`;
}

function tokenLine(c) {
  const link = c.token
    ? `<a class="token-link" href="${fourMemeTokenUrl(c.token)}" target="_blank" rel="noopener" title="${esc(c.tokenName)} on four.meme">${esc(c.asset)}</a>`
    : esc(c.asset);
  return `<span class="asset">${link}</span><span class="quote">/ ${esc(c.quoteSymbol)}</span>${c.source === 'openfour' ? `<span class="tag" title="Launched through OpenFour, Four.meme's launch contracts">OpenFour</span>` : ''}${c.graduated ? `<span class="tag">${c.source === 'openfour' ? 'left its curve' : 'on PancakeSwap'}</span>` : ''}`;
}

// The call's content: decrypted by this wallet, published after settlement, or still sealed.
function contentHtml(c) {
  const pub = c.revealed;
  const r = pub || S.decrypted.get(c.id);
  const live = isLive(c);
  if (!r)
    return `<div class="sealed" aria-label="Direction and target are encrypted"><div><span>Direction</span><b aria-hidden="true">•••</b></div><div><span>Target</span><b aria-hidden="true">••••••</b></div><div class="lock"><em>🔒 sealed${live ? '' : ' until settled'}</em></div></div>`;
  const t = targetOf(c, r.up, r.moveBps);
  const sign = r.up ? '≥' : '≤';
  if (pub && (c.status === 'Right' || c.status === 'Wrong' || c.status === 'Void')) {
    const start = startOf(c);
    let verdict = '';
    if (t && !t.estimated && c.exitPrice) {
      const move = ((c.exitPrice - start) / start) * 100;
      verdict = `It ended at ${priceText(c.exitPrice, c.quoteSymbol)} (${move >= 0 ? '+' : ''}${move.toFixed(2)}%).`;
    }
    const flip =
      c.coinFlip == null
        ? ''
        : c.coinFlip > 0
          ? ' The token moved past the target, so the direction decided it.'
          : ' The token did not move as far as the target either way.';
    return `<div class="called ${r.up ? 'up' : 'down'}">
      <div class="dir">CALLED ${r.up ? '▲ UP' : '▼ DOWN'} AT LEAST ${pctMove(r.moveBps)}</div>
      <b>${t && !t.estimated ? `${sign} ${priceText(t.price, c.quoteSymbol)}` : '—'}</b>
      <p>${start ? `From the start price ${priceText(start, c.quoteSymbol)}. ` : ''}${verdict}${flip} Published when the call settled.</p>
    </div>`;
  }
  const startNote = !t
    ? 'The start price is the first relayed price after posting.'
    : t.estimated
      ? `Estimated from the latest price (${priceText(t.base, c.quoteSymbol)}); the exact target is fixed by the first relayed price after posting.`
      : `Measured from the start price ${priceText(t.base, c.quoteSymbol)}.`;
  return `<div class="open-call ${r.up ? 'up' : 'down'}">
    <div class="dir">${r.up ? '▲ UP' : '▼ DOWN'} AT LEAST ${pctMove(r.moveBps)}</div>
    <div class="target">${t ? `${t.estimated ? '≈ ' : ''}${sign} ${priceText(t.price, c.quoteSymbol)}` : 'target set at the start price'}</div>
    <p>Right if ${esc(c.asset)} is ${r.up ? 'at or above' : 'at or below'} the target at the end, ${when(c.expiry)}. ${startNote}</p>
  </div>`;
}

const mineKey = (id, account = S.account) => `${id}:${(account || '').toLowerCase()}`; // for S.bought and S.refunded

function callCard(c, { hideCaller = false } = {}) {
  const mine = same(c.caller, S.account);
  const paid = c.paid || S.bought.has(mineKey(c.id));
  const refundSent = c.refundSent || S.refunded.has(mineKey(c.id));
  const live = isLive(c);
  const done = Math.min(1, Math.max(0, (now() - c.postedAt) / (c.expiry - c.postedAt)));
  const decrypted = S.decrypted.has(c.id);

  let pill;
  if (live) pill = `<span class="pill open">${span(c.expiry - now())} left</span>`;
  else if (c.status === 'Open' || c.status === 'Settling') pill = `<span class="pill">Checking result</span>`;
  else
    pill = `<span class="pill ${c.status.toLowerCase()}">${{ Right: 'Right', Wrong: 'Wrong', Void: 'Void' }[c.status]}</span>`;

  const start = startOf(c);
  let path = '';
  if (live && start) {
    const move = c.priceNow ? ((c.priceNow - start) / start) * 100 : null;
    path = `<div class="range two"><div>Start<b>${fmtP(start)}</b></div><div>Now<b>${fmtP(c.priceNow)}${move == null ? '' : ` <small>${move >= 0 ? '+' : ''}${move.toFixed(1)}%</small>`}</b></div></div>`;
  } else if (!live && start && c.exitPrice) {
    path = `<div class="range two"><div>Start<b>${fmtP(start)}</b></div><div>End<b>${fmtP(c.exitPrice)}</b></div></div>`;
  }
  let outcome = '';
  if (c.status === 'Right')
    outcome = `<div class="result right">✓ At the target when it ended<small>The caller earned ${bnb(c.price * c.buyers * 0.9)} and got the bond back.</small></div>`;
  if (c.status === 'Wrong')
    outcome = `<div class="result wrong">✗ Not at the target when it ended<small>${c.buyers ? `${c.buyers} buyer${c.buyers === 1 ? '' : 's'} refunded, ${bnb(c.bond)} bond burned.` : 'Nobody had bought it, so the bond went back to the caller. It still counts as wrong.'}${paid ? ` ${refundSent ? 'You got' : 'You get'} your ${bnb(c.price)} back${refundSent ? '.' : ' (sending).'}` : ''}</small></div>`;
  if (c.status === 'Void')
    outcome = `<div class="result void">No price in time: everyone gets their money back<small>This call does not count.</small></div>`;
  if (c.paid && !refundSent && (c.status === 'Wrong' || c.status === 'Void'))
    outcome += `<div class="row"><button class="ghost" data-refund="${c.id}">Get my refund now</button></div><p class="msg">It is sent to your wallet automatically within a few minutes. If it has not arrived, collect it yourself here.</p>`;
  if (!live && (c.status === 'Open' || c.status === 'Settling'))
    outcome = `<div class="result wait">Ended. Result in a few minutes<small>Waiting for the first price after the end, then the result and the call are published.</small></div>`;

  let foot;
  if (live && !mine && !paid && !decrypted && c.madePublic === 'all') {
    foot = `<button class="primary unlock" data-free="${c.id}"><span>Read this call</span><span>free</span></button>
      <p>Someone who could read this call has made it public on Zama's access list, so it is no longer for sale here. ${c.buyers} unlocked.</p>`;
  } else if (live && !mine && !paid && !decrypted) {
    foot = `<button class="primary unlock" data-unlock="${c.id}"><span>Unlock this call</span><span>${bnb(c.price)}</span></button>
      <p>Full refund if it is not at its target when it ends · ${c.buyers} unlocked · caller's bond ${bnb(c.bond)}</p>${c.madePublic ? '<p>Part of this call has been made public by someone who could read it.</p>' : ''}`;
  } else if ((mine || paid) && live && !decrypted) {
    foot = `<div class="row"><button class="ghost" data-reveal="${c.id}">${mine ? 'Show my call' : 'Show the call'}</button></div><p>${mine ? 'Your call' : `You paid ${bnb(c.price)}`} · ${c.buyers} unlocked</p>`;
  } else if (live && decrypted) {
    // Also for a wallet that did not pay, when the call was read in this tab: the buyer switched wallets to trade.
    foot = `<div class="row"><button class="ghost" data-trade="${c.id}">Trade it on Four.meme</button></div><p>${mine ? `Your call · ${c.buyers} unlocked` : paid ? `You paid ${bnb(c.price)} · refunded if it misses` : 'Read in this tab with another wallet · trade from this one'}</p>`;
  } else {
    foot = `<p>${c.buyers} unlocked · price ${bnb(c.price)}</p>`;
  }
  // Every card leads to its own page, where the access list and the receipts can be checked.
  const onPage = currentTab() === 'call';
  foot += `<div class="card-links">${onPage ? '' : `<a class="card-link" href="#call/${c.id}">Details · check it yourself →</a>`}<button type="button" class="share-btn" data-share="${c.id}">Share ↗</button></div>`;

  const who = hideCaller
    ? ''
    : `<div class="who"><a class="who-link" href="#caller/${c.caller}" title="See this caller's record">${avatar(c.caller, c.callerName)}<span class="who-text"><b>${esc(c.callerName || short(c.caller))}${demoTag(c.caller)}</b><span>${short(c.caller)}${mine ? ' · you' : ''}</span></span></a>${recordHtml(c.callerRecord)}</div>`;
  return `<article class="call">
    ${who}
    <div class="asset-line">${tokenLine(c)}${pill}</div>
    <div class="asset-now">${live ? `now ${priceText(c.priceNow, c.quoteSymbol)}` : `ended ${when(c.expiry)}`}</div>
    ${live ? `<div class="timebar" title="${Math.round(done * 100)}% of the call's time has passed"><i style="width:${(done * 100).toFixed(1)}%"></i></div>` : ''}
    ${contentHtml(c)}
    ${path}
    ${outcome}
    <div class="call-foot">${foot}</div>
  </article>`;
}

function wireCards(root) {
  for (const b of root.querySelectorAll('[data-unlock]')) b.onclick = () => unlock(Number(b.dataset.unlock));
  for (const b of root.querySelectorAll('[data-free]')) b.onclick = () => readFree(Number(b.dataset.free));
  for (const b of root.querySelectorAll('[data-reveal]')) b.onclick = () => reveal(Number(b.dataset.reveal));
  for (const b of root.querySelectorAll('[data-refund]')) b.onclick = () => collectRefund(Number(b.dataset.refund));
  for (const b of root.querySelectorAll('[data-trade]'))
    b.onclick = () => tradeModal(findCall(Number(b.dataset.trade)));
  for (const b of root.querySelectorAll('[data-share]')) b.onclick = () => shareCall(findCall(Number(b.dataset.share)));
}

const findCall = (id) =>
  [...S.calls.items, ...S.profile.items, ...(S.single.call ? [S.single.call] : [])].find((c) => c.id === id);

// ---------------------------------------------------------------- sharing

const shareUrl = (c) => `${location.origin}/c/${c.id}`;

const utc = (t) =>
  new Date(t * 1000).toLocaleString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }) + ' UTC';

// What a shared link says. An open call never gives away its direction or target, even when its caller shares it.
// Times are in UTC: the people reading it may be anywhere.
function shareText(c) {
  const name = c.callerName || short(c.caller);
  const mine = same(c.caller, S.account);
  if (c.status === 'Open' && c.expiry > now()) {
    return mine
      ? `My sealed call on ${c.asset}: direction and target stay encrypted until it ends, ${utc(c.expiry)}. Unlock it for ${bnb(c.price)}; full refund if I'm wrong.`
      : `${name}'s sealed call on ${c.asset}, ends ${utc(c.expiry)}. Unlock it for ${bnb(c.price)}; full refund if it misses.`;
  }
  if (c.status === 'Void') return `${name}'s call on ${c.asset} was void: no price in time, everyone refunded.`;
  if (c.revealed && (c.status === 'Right' || c.status === 'Wrong')) {
    const move = c.entryPrice && c.exitPrice ? ((c.exitPrice - c.entryPrice) / c.entryPrice) * 100 : null;
    return `${name} called ${c.asset} ${c.revealed.up ? 'up' : 'down'} at least ${pctMove(c.revealed.moveBps)}${move == null ? '' : `; it moved ${move >= 0 ? '+' : ''}${move.toFixed(1)}%`}. ${c.status === 'Right' ? 'Right' : 'Wrong, buyers refunded'}, judged on-chain on the encrypted call.`;
  }
  return `${name}'s call on ${c.asset} has ended; the result is being published.`;
}

async function shareCall(c) {
  if (!c) return;
  const url = shareUrl(c);
  const text = shareText(c);
  // Phones: the system share sheet (Telegram, LINE, X, ...). Elsewhere, or if it is unavailable: links and copy.
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try {
      return await navigator.share({ title: 'Sealed Calls', text, url });
    } catch (e) {
      if (e?.name === 'AbortError') return;
    }
  }
  const u = encodeURIComponent(url);
  const t = encodeURIComponent(text);
  modal(
    'Share this call',
    `<div class="share-box">
    <div class="share-link"><input id="shareUrl" value="${esc(url)}" readonly aria-label="Link to this call"><button class="primary" id="shareCopy">Copy link</button></div>
    <div class="share-to">
      <a class="ghost" href="https://x.com/intent/post?text=${t}&url=${u}" target="_blank" rel="noopener">Post on X</a>
      <a class="ghost" href="https://t.me/share/url?url=${u}&text=${t}" target="_blank" rel="noopener">Telegram</a>
      <a class="ghost" href="https://social-plugins.line.me/lineit/share?url=${u}" target="_blank" rel="noopener">LINE</a>
    </div>
    <p class="msg">${esc(text)}</p>
    <p class="msg">${c.status === 'Open' ? "The preview below is what people see: the token, the caller's record, the price and the end time. The direction and target stay sealed." : 'The preview below is what people see: the published call and the result.'}</p>
    <p class="msg" id="shareImgNote">Loading the preview…</p>
    <img class="share-img" id="shareImg" src="/og/${c.id}.png?v=${encodeURIComponent(c.status)}" alt="Link preview: ${esc(c.asset)}, ${c.status === 'Open' ? 'direction and target sealed' : esc(c.status)}">
  </div>`,
  );
  // Right after posting, the server may need a few seconds to see the call.
  let retries = 0;
  $('shareImg').onload = () => $('shareImgNote') && ($('shareImgNote').hidden = true);
  $('shareImg').onerror = () =>
    retries++ < 5 &&
    setTimeout(
      () => $('shareImg') && ($('shareImg').src = `/og/${c.id}.png?v=${encodeURIComponent(c.status)}&r=${retries}`),
      3000,
    );
  $('shareCopy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      $('shareUrl').select();
      document.execCommand('copy');
    }
    $('shareCopy').textContent = 'Copied';
  };
}

// wait: give a call posted seconds ago time to appear. The refresh every 15 s does not wait, and leaves a wait alone.
async function loadSingle({ wait = false } = {}) {
  const v = S.single;
  if (v.id == null || (!wait && v.waiting)) return;
  const newest = latest('single');
  v.waiting = wait;
  for (let tries = 0; ; tries++) {
    try {
      const { call } = await api(`/api/call/${v.id}`, { viewer: viewer() });
      if (!newest()) return;
      v.call = call;
      v.waiting = false;
      break;
    } catch (e) {
      // A call posted seconds ago may not be indexed yet.
      if (!newest()) return;
      if (!wait || tries >= 5 || !/No call/.test(e.message)) {
        v.waiting = false;
        throw e;
      }
      $('callView').innerHTML = `<p class="empty">Looking for call #${v.id}…</p>`;
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
  renderSingle();
}

function renderSingle() {
  const c = S.single.call;
  if (!c) return;
  const name = c.callerName || short(c.caller);
  // The page refreshes every 15 s. Refresh only the card, and the receipts only when the call's state changed, so an
  // address someone is typing into the check panel (and its answer) is not wiped.
  const view = $('callView');
  const state = `${c.id}:${c.status}:${c.buyers}:${c.revealed ? 1 : 0}`;
  if (view.dataset.id === String(c.id) && $('proof')) {
    view.querySelector('.grid-one').innerHTML = callCard(c);
    wireCards(view.querySelector('.grid-one'));
    if (view.dataset.state !== state) {
      view.dataset.state = state;
      loadProof(c);
    }
    return;
  }
  view.dataset.id = String(c.id);
  view.dataset.state = state;
  $('callView').innerHTML = `<div class="grid-one">${callCard(c)}</div>
    <div class="side">
      <button class="primary" id="singleShare">Share this call</button>
      <a class="ghost" href="#caller/${c.caller}">All calls by ${esc(name)}</a>
      <a class="ghost" href="#calls">More open calls</a>
      <section class="proof" id="proof" aria-live="polite"><h3>Check it yourself</h3><p class="msg">Reading the receipts from BNB Chain…</p></section>
    </div>`;
  $('singleShare').onclick = () => shareCall(c);
  wireCards($('callView'));
  loadProof(c);
}

// ---------------------------------------------------------------- "check it yourself": access list and receipts

const aclAbi = parseAbi([
  'function isAllowed(bytes32 handle, address account) view returns (bool)',
  'function isAllowedForDecryption(bytes32 handle) view returns (bool)',
]);
const txLink = (tx, text = 'tx') => `<a href="${EXPLORER}/tx/${tx}" target="_blank" rel="noopener">${text}</a>`;
const addrLink = (a) =>
  `<a href="${EXPLORER}/address/${a}" target="_blank" rel="noopener">${short(a)}</a>${demoTag(a)}`;

async function loadProof(c) {
  let d;
  try {
    d = (await api(`/api/call/${c.id}/proof`)).proof;
  } catch (e) {
    if ($('proof')) $('proof').innerHTML = `<h3>Check it yourself</h3><p class="msg bad">${esc(e.message)}</p>`;
    return;
  }
  if (!$('proof') || S.single.call?.id !== c.id) return;
  const roleText = {
    caller: 'caller',
    buyer: 'paid to read it',
    contract: 'the Sealed Calls contract',
    other: 'added by someone who could read it',
  };
  const access = d.access
    .map(
      (a) =>
        `<li>${addrLink(a.account)} <span class="role">${roleText[a.role]}${a.role === 'other' ? ` (${addrLink(a.grantedBy)})` : ''}</span> ${txLink(a.tx, 'grant')}</li>`,
    )
    .join('');
  const delegations = d.delegations
    .map(
      (x) =>
        `<li>${addrLink(x.delegate)} <span class="role">decryption delegated by ${addrLink(x.delegator)} until ${when(x.until)}</span> ${txLink(x.tx)}</li>`,
    )
    .join('');
  const status = d.public
    ? `<p><b>Public now.</b> Since ${txLink(d.public.tx, 'this transaction')} anyone can decrypt it through Zama's public decryption${c.revealed ? ', and the contract has stored it in the clear' : c.status === 'Open' ? '. A reader of the call opened it before its end; it is still judged and refunded as usual' : ''}.</p>`
    : `<p><b>Not public.</b> Only the addresses below are on Zama's access list for its two ciphertexts. Anyone on the list can add others (as a buyer can pass on a screenshot); such additions show up here too.</p>`;
  const kinds = {
    posted: 'Posted, encrypted',
    'start price': 'Start price relayed',
    'end price': 'End price relayed',
    bought: 'Unlocked by',
    settled: 'Judged on the encrypted call',
    resolved: 'Result and call published',
    refunded: 'Refunded to',
  };
  const timeline = d.timeline
    .map((t) => {
      let what = kinds[t.kind] || t.kind;
      if (t.kind === 'bought' || t.kind === 'refunded')
        what += ` ${addrLink(t.account)}${t.amount ? ` (${bnb(t.amount)})` : ''}`;
      if (t.kind === 'resolved')
        what = t.status === 'Void' ? 'Voided: everyone refunded' : `Result published: ${t.status.toUpperCase()}`;
      if (t.price != null)
        what += ` ${priceText(t.price, c.quoteSymbol)} (mainnet block <a href="${MAINNET_EXPLORER}/block/${t.sourceBlock}" target="_blank" rel="noopener">${t.sourceBlock}</a>)`;
      return `<li>${what} · ${txLink(t.tx)}</li>`;
    })
    .join('');
  let verdict = '';
  if (c.revealed && c.entryPrice && c.exitPrice) {
    const m = c.revealed.moveBps / 10000;
    const target = c.entryPrice * (1 + (c.revealed.up ? m : -m));
    const [entry, exit] = [BigInt(c.entryRaw), BigInt(c.exitRaw)];
    const ok = (c.revealed.up ? exit > entry : exit < entry) && movedBps(entry, exit) >= c.revealed.moveBps;
    verdict = `<p class="verdict">Called ${c.revealed.up ? 'up' : 'down'} at least ${pctMove(c.revealed.moveBps)} from ${priceText(c.entryPrice, c.quoteSymbol)}: target ${c.revealed.up ? '≥' : '≤'} ${priceText(target, c.quoteSymbol)}. End ${priceText(c.exitPrice, c.quoteSymbol)} → ${ok ? 'right' : 'wrong'}.</p>`;
  }
  const typed = $('aclAddr')?.value; // keep an address being checked across a refresh
  $('proof').innerHTML = `<h3>Check it yourself</h3>
    <h4>Who can read this call</h4>
    ${status}
    <ul class="proof-list">${access || '<li>No grants found yet.</li>'}${delegations}</ul>
    <div class="proof-try">
      <label class="field">Is this address allowed? <input id="aclAddr" placeholder="0x… any address" value="${esc(S.account || '')}" autocomplete="off" spellcheck="false"></label>
      <button class="ghost" id="aclCheck">Ask the access list on BNB Chain</button>
      <div class="msg" id="aclOut"></div>
    </div>
    ${c.revealed && d.public ? `<div class="proof-try"><button class="ghost" id="pubDecrypt">Decrypt it publicly yourself</button><div class="msg" id="pubOut">Asks Zama's key holders in this browser, no wallet needed, and compares with what the contract stored.</div></div>` : ''}
    <h4>Receipts</h4>
    <ol class="proof-list">${timeline}</ol>
    ${verdict}
    <p class="msg">Ciphertexts: direction <code>${short(d.handles.up)}</code>, move <code>${short(d.handles.moveBps)}</code>. Access list: ${addrLink(d.acl)}.</p>`;
  if (typed) $('aclAddr').value = typed;
  $('aclCheck').onclick = async () => {
    const who = $('aclAddr').value.trim();
    const out = $('aclOut');
    if (!isAddress(who, { strict: false }))
      return (out.textContent = 'Enter an address (0x followed by 40 hex characters).');
    const addr = getAddress(who.toLowerCase());
    out.textContent = 'Reading the access list on BNB Chain testnet…';
    try {
      const [up, move, pub] = await publicClient.multicall({
        contracts: [
          { address: d.acl, abi: aclAbi, functionName: 'isAllowed', args: [d.handles.up, addr] },
          { address: d.acl, abi: aclAbi, functionName: 'isAllowed', args: [d.handles.moveBps, addr] },
          { address: d.acl, abi: aclAbi, functionName: 'isAllowedForDecryption', args: [d.handles.up] },
        ],
        allowFailure: false,
      });
      out.innerHTML = pub
        ? `Public: anyone can decrypt it now.`
        : up && move
          ? `<b>Allowed.</b> ${short(addr)} is on the access list for both ciphertexts and can decrypt the call with a signed permit.`
          : `<b>Not allowed.</b> ${short(addr)} is not on the access list${up || move ? ' for both ciphertexts' : ''}, and the call is not public: Zama's key holders will not decrypt it for this address.`;
    } catch (e) {
      out.textContent = errText(e);
    }
  };
  if ($('pubDecrypt'))
    $('pubDecrypt').onclick = async () => {
      const out = $('pubOut');
      out.textContent = 'Loading decryption (first time only, a few seconds)…';
      try {
        const f = await getFhevm();
        out.textContent = "Asking Zama's key holders…";
        const res = await f.decryptPublicValuesWithSignatures({ encryptedValues: [d.handles.up, d.handles.moveBps] });
        const [up, move] = res.clearValues.map((v) => v.value);
        const same2 = Boolean(up) === c.revealed.up && Number(move) === c.revealed.moveBps;
        out.innerHTML = `Decrypted: <b>${up ? 'up' : 'down'} at least ${pctMove(Number(move))}</b>, signed by Zama's key holders. ${same2 ? 'Matches what the contract stored.' : 'Does not match what the contract stored.'}`;
      } catch (e) {
        out.textContent = errText(e);
      }
    };
}

// ---------------------------------------------------------------- render: calls

const SORTS = {
  open: [
    ['ending', 'Ending soon'],
    ['best', 'Best callers'],
    ['newest', 'Newest'],
    ['cheapest', 'Cheapest'],
    ['popular', 'Most unlocked'],
  ],
  ended: [
    ['recent', 'Recently ended'],
    ['best', 'Best callers'],
  ],
  mine: [
    ['ending', 'Open first'],
    ['newest', 'Newest'],
    ['recent', 'Recently ended'],
  ],
  all: [
    ['ending', 'Open first'],
    ['newest', 'Newest'],
    ['best', 'Best callers'],
  ],
};

function renderTokenFilter() {
  const sel = $('cAsset');
  const cur = S.calls.token;
  sel.innerHTML =
    `<option value="all">All tokens</option>` +
    S.summary.tokens
      .map(
        (t) =>
          `<option value="${t.token}" ${same(t.token, cur) ? 'selected' : ''}>${esc(t.symbol)}${t.openCalls ? ` (${t.openCalls})` : ''}</option>`,
      )
      .join('');
}

function renderCalls() {
  const v = S.calls;
  for (const b of document.querySelectorAll('[data-status]')) b.classList.toggle('on', b.dataset.status === v.status);
  const opts = SORTS[v.status];
  if (!opts.some(([k]) => k === v.sort)) v.sort = opts[0][0];
  $('cSort').innerHTML = opts
    .map(([k, l]) => `<option value="${k}" ${k === v.sort ? 'selected' : ''}>${l}</option>`)
    .join('');
  const emptyText = {
    open:
      v.q || v.token !== 'all'
        ? 'No open calls match.'
        : 'No open calls right now. Look at ended ones, or post the first.',
    ended: 'Nothing has ended yet.',
    mine: S.account ? 'You have not posted or unlocked any call yet.' : 'Connect your wallet to see your calls.',
    all: 'No calls match.',
  }[v.status];
  $('callsCount').textContent = v.total ? `Showing ${v.items.length} of ${v.total}` : '';
  $('callsGrid').innerHTML = v.items.length
    ? v.items.map((c) => callCard(c)).join('')
    : `<p class="empty">${emptyText}</p>`;
  $('callsMore').hidden = v.items.length >= v.total;
  wireCards($('callsGrid'));
}

// ---------------------------------------------------------------- render: callers and one caller

function renderCallers() {
  const v = S.callers;
  for (const b of document.querySelectorAll('[data-min]')) b.classList.toggle('on', Number(b.dataset.min) === v.min);
  $('kSort').value = v.sort;
  $('callersCount').textContent = v.total ? `Showing ${v.items.length} of ${v.total}` : '';
  $('callersList').innerHTML = v.items.length
    ? v.items
        .map(
          (c) => `<a class="caller-row" href="#caller/${c.address}">
        <span class="rank" title="${c.rank ? '' : `Ranked after ${MIN_RANKED} settled calls`}">${c.rank ? `#${c.rank}` : '—'}</span>
        <div class="who">${avatar(c.address, c.name)}<span class="who-text"><b>${esc(c.name || short(c.address))}${demoTag(c.address)}</b><span>${short(c.address)}${same(c.address, S.account) ? ' · you' : ''}</span></span></div>
        <div class="stat"><b><span style="color:var(--up)">${c.right}</span> – <span style="color:var(--down)">${c.wrong}</span></b><span>right – wrong</span></div>
        <div class="stat hide-sm"><b>${c.settled ? rightRate(c) : '—'}</b><span>of calls right</span><div class="bar"><i style="width:${(c.hitRate ?? 0) * 100}%"></i></div></div>
        <div class="stat hide-sm"><b>${c.avgMoveBps == null ? '—' : pctMove(c.avgMoveBps)}</b><span>average target</span></div>
        <span class="ghost">${c.open ? `${c.open} open` : 'Record'}</span>
      </a>`,
        )
        .join('')
    : `<p class="empty">${v.q || v.min ? 'No callers match.' : 'No callers yet. Be the first: post a call.'}</p>`;
  $('callersMore').hidden = v.items.length >= v.total;
}

function renderProfile() {
  const v = S.profile;
  const c = v.info;
  if (!c) return;
  const n = c.settled || 0;
  $('profile').innerHTML =
    `<div class="profile-head">${avatar(c.address, c.name)}<div><h2>${esc(c.name || short(c.address))}${demoTag(c.address)}</h2><span><a href="${EXPLORER}/address/${c.address}">${c.address}</a>${same(c.address, S.account) ? ' · you' : ''}</span></div></div>
    <div class="stats">
      <div><b>${c.rank ? `#${c.rank}` : '—'}</b><span>${c.rank ? 'rank' : `ranked after ${MIN_RANKED} settled calls`}</span></div>
      <div><b><span style="color:var(--up)">${c.right ?? 0}</span> – <span style="color:var(--down)">${c.wrong ?? 0}</span></b><span>right – wrong</span></div>
      <div><b>${n ? rightRate(c) : '—'}</b><span>of settled calls right</span></div>
      <div title="Of the calls where the token moved as far as the target, how many went the way this caller said. A coin gets about half."><b>${c.moved ? `${pct0(c.right / c.moved)} <small>(${c.right} of ${c.moved})</small>` : '—'}</b><span>direction right, when the token moved that far</span></div>
      <div title="How often the token moved as far as the target, up or down. Low means the targets are too far."><b>${n ? `${pct0((c.moved ?? 0) / n)} <small>(${c.moved ?? 0} of ${n})</small>` : '—'}</b><span>targets the token reached, either way</span></div>
      <div><b>${c.avgMoveBps == null ? '—' : pctMove(c.avgMoveBps)}</b><span>average target</span></div>
      <div><b>${bnb(c.earned ?? 0)}</b><span>earned from right calls</span></div>
      <div><b>${c.open ?? 0}</b><span>open now</span></div>
    </div>
    ${v.streak.length ? `<div class="streak">Last ${v.streak.length}, oldest first: ${v.streak.map((x) => `<i class="${x.status === 'Right' ? 'r' : x.status === 'Wrong' ? 'w' : 'v'}" title="${esc(x.asset)} ${x.status} ${when(x.expiry)}"></i>`).join('')}</div>` : ''}`;
  for (const b of document.querySelectorAll('[data-pstatus]')) b.classList.toggle('on', b.dataset.pstatus === v.status);
  $('profileCount').textContent = v.total ? `Showing ${v.items.length} of ${v.total}` : '';
  $('profileGrid').innerHTML = v.items.length
    ? v.items.map((x) => callCard(x, { hideCaller: true })).join('')
    : `<p class="empty">${v.status === 'open' ? 'No open calls from this caller right now.' : 'No past calls yet.'}</p>`;
  $('profileMore').hidden = v.items.length >= v.total;
  wireCards($('profileGrid'));
}

// ---------------------------------------------------------------- post form

const formMove = () => Number($('fMove').value);
const formPrice = () => Number($('fPrice').value);
const MAX_DOWN = 99; // percent: a price cannot fall by 100% or more, so such a call could never be right
const DOWN_LIMIT = `A down call can be at most ${MAX_DOWN}%: a price cannot fall by 100% or more, so the call could never be right.`;

function renderPost() {
  if (!S.summary) return;
  const t = S.form.token;
  $('fTokenPicked').innerHTML = t
    ? `<div class="picked"><b>${esc(t.symbol)}</b> <span>/ ${esc(t.quoteSymbol)}</span> <small>${esc(t.name || '')} · ${short(t.token)} · now ${priceText(t.price, t.quoteSymbol)}</small> <button type="button" class="ghost" id="fTokenClear">Change</button></div>`
    : '';
  $('fTokenSearchWrap').hidden = !!t;
  if ($('fTokenClear'))
    $('fTokenClear').onclick = () => ((S.form.token = null), renderPost(), $('fTokenSearch').focus());
  $('nameNudge').innerHTML =
    S.account && !S.myName
      ? `<div class="nudge"><span>Buyers will see your name next to your record. You have not set one yet.</span><button class="ghost" id="nudgeName">Set my name</button></div>`
      : '';
  if ($('nudgeName')) $('nudgeName').onclick = editName;
  updatePreview();
}

async function searchTokens() {
  const q = $('fTokenSearch').value.trim();
  const box = $('fTokenResults');
  const list = S.summary.tokens.filter(
    (t) =>
      !q ||
      t.symbol.toLowerCase().includes(q.toLowerCase()) ||
      (t.name || '').toLowerCase().includes(q.toLowerCase()) ||
      t.token.toLowerCase().startsWith(q.toLowerCase()),
  );
  let html = list
    .slice(0, 8)
    .map(
      (t) =>
        `<button type="button" class="token-opt" data-token="${t.token}"><b>${esc(t.symbol)}</b> <span>/ ${esc(t.quoteSymbol)}</span> <small>${esc(t.name || '')}${t.source === 'openfour' ? ' · OpenFour' : ''} · now ${priceText(t.price, t.quoteSymbol)}${t.openCalls ? ` · ${t.openCalls} open` : ''}</small></button>`,
    )
    .join('');
  let pasted = null;
  if (isAddress(q, { strict: false }) && !list.some((t) => same(t.token, q))) {
    box.innerHTML = `<div class="msg">Checking this address on Four.meme…</div>`;
    try {
      const d = await api(`/api/token/${q.toLowerCase()}`); // any letter case: checksums are not checked here
      if ($('fTokenSearch').value.trim() !== q) return;
      if (!d.fourMeme && d.notToken === 'wallet')
        html = `<div class="msg bad">This is a wallet address, not a token. On four.meme, open the token's page and copy its contract address (CA), or the address after <code>four.meme/token/</code> in the page's link.</div>`;
      else if (!d.fourMeme)
        html = `<div class="msg bad">This contract is not a Four.meme token on BNB Chain mainnet (classic or OpenFour), so the price relay will not price it.</div>`;
      else if (d.unpriced)
        html = `<div class="msg bad">${esc(d.fourMeme.symbol)} has left Four.meme's curve and cannot be priced safely: ${esc(d.unpriced)}. A call on it would be void, so pick another token.</div>`;
      else {
        pasted = {
          token: getAddress(q.toLowerCase()),
          symbol: d.fourMeme.symbol,
          name: d.fourMeme.name,
          quoteSymbol: d.fourMeme.quoteSymbol,
          graduated: d.fourMeme.graduated,
          source: d.fourMeme.source,
          price: d.price,
          openCalls: d.openCalls,
        };
        const where =
          pasted.source === 'openfour'
            ? pasted.graduated
              ? 'OpenFour, left its curve'
              : 'OpenFour, on its curve'
            : pasted.graduated
              ? 'on PancakeSwap'
              : 'on the bonding curve';
        html = `<button type="button" class="token-opt" data-token="${q}"><b>${esc(pasted.symbol)}</b> <span>/ ${esc(pasted.quoteSymbol)}</span> <small>${esc(pasted.name)} · ${where} · now ${priceText(pasted.price, pasted.quoteSymbol)}</small></button>`;
      }
    } catch (e) {
      html = `<div class="msg bad">${esc(e.message)}</div>`;
    }
  } else if (!list.length) {
    html = `<div class="msg">No token here matches. Paste any Four.meme token address (copy it from <a href="https://four.meme" target="_blank" rel="noopener">four.meme</a>).</div>`;
  }
  box.innerHTML = html;
  for (const b of box.querySelectorAll('[data-token]')) {
    b.onclick = () => {
      S.form.token =
        pasted && same(pasted.token, b.dataset.token)
          ? pasted
          : S.summary.tokens.find((t) => same(t.token, b.dataset.token));
      box.innerHTML = '';
      $('fTokenSearch').value = '';
      renderPost();
    };
  }
}

function updatePreview() {
  const t = S.form.token;
  const move = Math.max(1, formMove() || 0);
  const price = formPrice() || 0;
  const bond = Math.max(price, MIN_BOND_BNB);
  const total = bond + POST_FEE_BNB;
  const tooFar = !S.form.up && move > MAX_DOWN;
  const ends = now() + S.form.hours * 3600;
  const target = t?.price ? t.price * (1 + ((S.form.up ? 1 : -1) * move) / 100) : null;
  $('postPreview').innerHTML = `<h3>Your call, as buyers will read it</h3>
    <div class="open-call ${S.form.up ? 'up' : 'down'}">
      <div class="dir">${S.form.up ? '▲ UP' : '▼ DOWN'} AT LEAST ${move.toFixed(move % 1 ? 1 : 0)}%</div>
      <div class="target">${tooFar ? 'Not possible' : t ? `≈ ${S.form.up ? '≥' : '≤'} ${priceText(target, t.quoteSymbol)}` : 'Pick a token'} </div>
      <p>${tooFar ? DOWN_LIMIT : t ? `Right if ${esc(t.symbol)} is ${S.form.up ? 'at or above' : 'at or below'} the target at the end, ${when(ends)}. The exact start is the first relayed price after you post. Everyone can read the call once it settles.` : 'Search for a Four.meme token above.'}</p>
    </div>`;
  $('postCosts').innerHTML = `<h3>Money</h3>
    <dl>
      <dt>You send now</dt><dd><b>${bnb(total)}</b><br><small>bond ${bnb(bond)} + posting fee ${bnb(POST_FEE_BNB)}</small></dd>
      <dt>Each buyer pays</dt><dd>${bnb(price)}</dd>
      <dt>If you are right</dt><dd>bond back + 90% of sales</dd>
      <dt>Wrong, nobody bought</dt><dd>bond back</dd>
      <dt>Wrong, someone bought</dt><dd>bond burned, buyers refunded</dd>
      <dt>Posting fee</dt><dd>kept, right or wrong</dd>
      <dt>Network fee</dt><dd>under 0.0001 tBNB</dd>
    </dl>`;
  const b = $('postBtn');
  if (!S.account) {
    b.textContent = 'Connect wallet to post';
    b.disabled = false;
    b.onclick = () => connect();
  } else {
    b.textContent = !t
      ? 'Pick a token first'
      : tooFar
        ? `Down is at most ${MAX_DOWN}%`
        : `Encrypt and post · ${bnb(total)}`;
    b.disabled = !t || tooFar;
    b.onclick = post;
  }
}

function wireForm() {
  $('postForm').onsubmit = (e) => e.preventDefault();
  for (const b of document.querySelectorAll('[data-dir]')) {
    b.onclick = () => {
      S.form.up = b.dataset.dir === 'up';
      for (const x of document.querySelectorAll('[data-dir]')) x.classList.toggle('on', x === b);
      updatePreview();
    };
  }
  for (const b of $('fHours').querySelectorAll('button')) {
    b.onclick = () => {
      S.form.hours = Number(b.dataset.h);
      for (const x of $('fHours').querySelectorAll('button')) x.classList.toggle('on', x === b);
      updatePreview();
    };
  }
  for (const q of document.querySelectorAll('.quick')) {
    for (const b of q.querySelectorAll('button')) {
      b.onclick = () => {
        $(q.dataset.for).value = b.dataset.v;
        updatePreview();
      };
    }
  }
  $('fMove').oninput = updatePreview;
  $('fPrice').oninput = updatePreview;
  let timer;
  $('fTokenSearch').oninput = () => (clearTimeout(timer), (timer = setTimeout(searchTokens, 250)));
  $('fTokenSearch').onfocus = searchTokens;
}

function wireLists() {
  const debounce = (fn, ms = 300) => {
    let t;
    return (...a) => (clearTimeout(t), (t = setTimeout(() => fn(...a), ms)));
  };
  for (const b of document.querySelectorAll('[data-status]')) {
    b.onclick = async () => {
      S.calls.status = b.dataset.status;
      S.calls.sort = SORTS[S.calls.status][0][0];
      if (S.calls.status === 'mine' && !S.account && !(await connect())) return;
      loadCalls();
    };
  }
  $('cAsset').onchange = () => ((S.calls.token = $('cAsset').value), loadCalls());
  $('cSort').onchange = () => ((S.calls.sort = $('cSort').value), loadCalls());
  $('cSearch').oninput = debounce(() => ((S.calls.q = $('cSearch').value.trim()), loadCalls()));
  $('callsMore').onclick = () => loadCalls({ more: true });
  for (const b of document.querySelectorAll('[data-min]'))
    b.onclick = () => ((S.callers.min = Number(b.dataset.min)), loadCallers());
  $('kSort').onchange = () => ((S.callers.sort = $('kSort').value), loadCallers());
  $('kSearch').oninput = debounce(() => ((S.callers.q = $('kSearch').value.trim()), loadCallers()));
  $('callersMore').onclick = () => loadCallers({ more: true });
  for (const b of document.querySelectorAll('[data-pstatus]'))
    b.onclick = () => ((S.profile.status = b.dataset.pstatus), loadProfile());
  $('profileMore').onclick = () => loadProfile({ more: true });
}

// ---------------------------------------------------------------- wallet and networks

async function switchTo(chainId, params) {
  try {
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  } catch (e) {
    if (e.code !== 4902) throw e;
    await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [params] });
  }
}
const toTestnet = () =>
  switchTo('0x61', {
    chainId: '0x61',
    chainName: 'BNB Smart Chain Testnet',
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: [RPC],
    blockExplorerUrls: [EXPLORER],
  });
const toMainnet = () =>
  switchTo('0x38', {
    chainId: '0x38',
    chainName: 'BNB Smart Chain',
    nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
    rpcUrls: [MAINNET_RPC],
    blockExplorerUrls: [MAINNET_EXPLORER],
  });

// Connecting offers two ways: the visitor's browser wallet, or a test wallet made in this browser.
function connect() {
  return new Promise((resolve) => {
    const hasWallet = !!window.ethereum;
    const again = !!trialKey();
    modal(
      'Connect a wallet',
      `<div class="choices">
        <div class="choice">
          ${hasWallet ? `<button class="primary big" id="useBrowser">Use my browser wallet</button>` : `<a class="ghost big" href="https://metamask.io/download/" target="_blank" rel="noopener">Install MetaMask</a>`}
          <p class="msg">${hasWallet ? 'MetaMask or another wallet, switched to BNB Chain testnet.' : 'No browser wallet found. On a phone, open this page in the MetaMask app.'}</p>
        </div>
        <div class="choice">
          <button class="${hasWallet ? 'ghost' : 'primary'} big" id="useTrial">${again ? 'Use my test wallet again' : 'No wallet? Use a test wallet'}</button>
          <p class="msg">${again ? 'The test wallet this browser made before.' : `Made in this browser in one click, with ${TRIAL_BNB} test BNB from this site: enough to unlock a call and post one.`} Testnet only: test BNB is worth nothing.</p>
        </div>
      </div>
      <p class="msg">Without a wallet you can still read every call, record and result on this page.</p>`,
    );
    const close = (v) => {
      $('modal').hidden = true;
      resolve(v);
    };
    $('modalX').onclick = () => close(false);
    $('modal').onclick = (e) => e.target === $('modal') && close(false);
    if (hasWallet) $('useBrowser').onclick = () => connectBrowser().then(resolve);
    $('useTrial').onclick = () => connectTrial().then(resolve);
  });
}

async function connectBrowser() {
  try {
    const [addr] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    await toTestnet();
    $('modal').hidden = true;
    S.trial = null;
    forgetTrialMode();
    S.account = addr;
    window.ethereum.on?.('accountsChanged', () => location.reload());
    await connected();
    return true;
  } catch (e) {
    modal('Could not connect', `<p class="err">${esc(errText(e))}</p>`);
    return false;
  }
}

async function connected() {
  setTimeout(() => warmDecryption().catch(() => {}), 1500); // ready before the first unlock
  await refreshWallet();
  renderPost();
  await refreshVisible();
}

// ---------------------------------------------------------------- test wallet

// A visitor without a browser wallet can use a test wallet made in this browser. Its key is kept in this browser's storage
// (testnet only), and the site sends it a little test BNB once (web/server.mjs, /api/faucet).
const TRIAL_KEY = 'sealedcalls:trial';
const TRIAL_MODE = 'sealedcalls:trial-on';
const TRIAL_BNB = 0.006;
const store = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
  del: (k) => {
    try {
      localStorage.removeItem(k);
    } catch {}
  },
};
const trialKey = () => store.get(TRIAL_KEY);
const forgetTrialMode = () => store.del(TRIAL_MODE);

function useTrial() {
  let key = trialKey();
  if (!key) {
    key = generatePrivateKey();
    store.set(TRIAL_KEY, key);
  }
  S.trial = privateKeyToAccount(key);
  S.account = S.trial.address;
  store.set(TRIAL_MODE, '1');
}

async function connectTrial() {
  const fresh = !trialKey();
  useTrial();
  await refreshWallet().catch(() => {});
  // Test BNB only for a wallet the site has not funded before.
  const funded = S.trialSet?.has(S.account.toLowerCase());
  if (!fresh && (funded || (S.balance ?? 0n) >= parseEther('0.001'))) {
    $('modal').hidden = true;
    await connected();
    return true;
  }
  const job = progress('Setting up your test wallet', [
    'Make a wallet in this browser',
    `Get ${TRIAL_BNB} test BNB from this site`,
    'Wait for the block',
  ]);
  try {
    job.step(0);
    job.note(short(S.account));
    job.step(1);
    const signature = await S.trial.signMessage({ message: `Sealed Calls test wallet ${S.account.toLowerCase()}` });
    const r = await fetch('/api/faucet', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: S.account, signature }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `The faucet answered ${r.status}.`);
    job.step(2);
    await waitTx(d.hash);
    S.trialSet?.add(S.account.toLowerCase());
    await connected();
    job.done(
      `<p class="msg good">Ready: ${bnb(formatEther(S.balance ?? 0n))} in your test wallet. Unlock a call, or post your own.</p><p class="msg">It lives in this browser only. The wallet button at the top shows it, and lets you stop using it.</p>`,
    );
    return true;
  } catch (e) {
    job.fail(e);
    await connected().catch(() => {});
    return false;
  }
}

function stopTrial() {
  S.trial = null;
  S.account = null;
  S.balance = null;
  S.myName = '';
  S.owed = 0n;
  forgetTrialMode();
  $('modal').hidden = true;
  renderWallet();
  renderPost();
  refreshVisible();
}

function accountModal() {
  const owed =
    S.owed > 0n
      ? `<p>The contract holds <b>${bnb(formatEther(S.owed))}</b> for you that could not be sent directly. <button class="ghost" id="wdBtn">Collect it</button></p>`
      : '';
  modal(
    S.myName || 'Your wallet',
    `<div class="who" style="margin-bottom:12px">${avatar(S.account, S.myName)}<span class="who-text"><b>${esc(S.myName || 'No name yet')}</b><span>${S.account}</span></span></div>
    <div class="bill"><span class="sub">Balance (testnet)</span><span>${bnb(formatEther(S.balance ?? 0n))}</span></div>
    ${owed}
    <p><button class="primary" id="nameBtn">${S.myName ? 'Change my name' : 'Set my name'}</button> <button class="ghost" id="myCallsBtn">My calls</button> <a class="ghost" href="#caller/${S.account}" id="myRecordBtn">My record</a></p>
    ${
      S.trial
        ? `<p class="msg"><b>Test wallet, made in this browser.</b> Its key is kept in this browser's storage: clearing the site's data deletes it. Testnet only.</p>
    <p><button class="ghost" id="stopTrial">Stop using the test wallet</button></p>`
        : `<p class="msg">Need test BNB? <a href="${FAUCET}">BNB Chain faucet</a> (or the faucet bot in the BNB Chain Telegram).</p>`
    }`,
  );
  if ($('stopTrial')) $('stopTrial').onclick = stopTrial;
  $('nameBtn').onclick = editName;
  $('myRecordBtn').onclick = () => ($('modal').hidden = true);
  $('myCallsBtn').onclick = () => {
    $('modal').hidden = true;
    S.calls.status = 'mine';
    S.calls.sort = SORTS.mine[0][0];
    go('#calls');
  };
  if ($('wdBtn')) $('wdBtn').onclick = withdraw;
}

function nameProblem(name) {
  const b = toBytes(name);
  if (/[\p{C}\p{Zl}\p{Zp}\u115f\u1160\u2800\u3164\uffa0]/u.test(name))
    return 'This name contains a character nobody can see. Type it again without it.';
  if (b.length < 3) return 'At least 3 characters.';
  if (b.length > 32) return 'Too long (32 bytes at most; a Chinese character takes 3).';
  for (const x of b)
    if (!(
      (x >= 0x41 && x <= 0x5a) ||
      (x >= 0x61 && x <= 0x7a) ||
      (x >= 0x30 && x <= 0x39) ||
      x === 0x5f ||
      x === 0x2d ||
      x === 0x2e ||
      x >= 0x80
    ))
      return 'Only letters, digits, _ - . or non-English characters. No spaces.';
  return null;
}
const nameKey = (name) => keccak256(toBytes(name).map((x) => (x >= 0x41 && x <= 0x5a ? x + 32 : x)));

function editName() {
  modal(
    'Your caller name',
    `<p class="msg">Shown next to your address and record. One name per wallet; nobody else can take it while you hold it. It is stored on-chain (one small transaction).</p>
    <label class="field"><input id="nameInput" maxlength="32" value="${esc(S.myName)}" placeholder="e.g. MoonLady or 月亮姐" autocomplete="off"></label>
    <div class="msg" id="nameMsg"></div>
    <button class="primary big" id="nameSave">Save name</button>`,
  );
  const input = $('nameInput');
  input.focus();
  let timer;
  input.oninput = () => {
    clearTimeout(timer);
    const v = input.value.trim();
    const p = nameProblem(v);
    $('nameMsg').className = p ? 'msg bad' : 'msg';
    $('nameMsg').textContent = p || 'Checking…';
    if (p) return;
    timer = setTimeout(async () => {
      const holder = await publicClient.readContract({
        address: S.market,
        abi,
        functionName: 'nameOwner',
        args: [nameKey(v)],
      });
      if (input.value.trim() !== v) return;
      const free = holder === ZERO || same(holder, S.account);
      $('nameMsg').className = free ? 'msg good' : 'msg bad';
      $('nameMsg').textContent = free ? 'Available.' : 'Someone already uses this name.';
    }, 350);
  };
  $('nameSave').onclick = async () => {
    const v = input.value.trim();
    const p = nameProblem(v);
    if (p) return (($('nameMsg').className = 'msg bad'), ($('nameMsg').textContent = p));
    const job = progress('Saving your name', ['Confirm in your wallet', 'Wait for the block']);
    try {
      job.step(0);
      const hash = await write({ functionName: 'setName', args: [v] });
      job.step(1);
      await waitTx(hash);
      S.myName = v;
      job.done(`<p class="msg good">Saved. Buyers now see “${esc(v)}”.</p>`);
      renderWallet();
      renderPost();
      setTimeout(refreshVisible, 16000);
    } catch (e) {
      job.fail(e);
    }
  };
}

async function withdraw() {
  const job = progress('Collecting your BNB', ['Confirm in your wallet', 'Wait for the block']);
  try {
    job.step(0);
    const hash = await write({ functionName: 'withdraw' });
    job.step(1);
    await waitTx(hash);
    job.done(`<p class="msg good">Sent to your wallet.</p>`);
    await refreshWallet();
  } catch (e) {
    job.fail(e);
  }
}

// BNB Chain RPCs sometimes report a fee of 0, and a 0-fee transaction is never mined. Suggest at least 0.1 gwei;
// the wallet shows it and the user can still change it.
const MIN_FEE = 100_000_000n;
async function feesOn(client) {
  const reported = await client.getGasPrice().catch(() => 0n);
  const fee = reported > MIN_FEE ? reported : MIN_FEE;
  return { maxFeePerGas: fee * 2n, maxPriorityFeePerGas: fee };
}

// Every Sealed Calls write goes to testnet; switch back first if a trade left the wallet on mainnet.
async function write(args) {
  return (await testnetSigner()).writeContract({ address: S.market, abi, ...(await feesOn(publicClient)), ...args });
}
// The test wallet signs in the page and sends through the testnet RPC; a browser wallet is switched to testnet first.
async function testnetSigner() {
  if (S.trial) return createWalletClient({ account: S.trial, chain, transport: http(RPC) });
  await toTestnet();
  return createWalletClient({ account: S.account, chain, transport: custom(window.ethereum) });
}

async function waitTx(hash, client = publicClient, explorer = EXPLORER) {
  let replaced = null;
  const onReplaced = (x) => (replaced = x.reason);
  const r = await client.waitForTransactionReceipt({ hash, timeout: 300_000, onReplaced }).catch(() => {
    const e = new Error('Sent, but not confirmed yet. It can still go through: check it before sending again.');
    throw Object.assign(e, { pending: true });
  });
  // "Speed up" in a wallet sends the same transaction again (repriced); anything else means ours never ran.
  if (replaced && replaced !== 'repriced')
    throw new Error('This transaction was cancelled or replaced in your wallet, so it did not go through.');
  if (r.status !== 'success') throw new Error(`The transaction failed: ${explorer}/tx/${hash}`);
  return r;
}

// ---------------------------------------------------------------- trading on Four.meme (mainnet, real BNB)

function tradeModal(c) {
  const r = c.revealed || S.decrypted.get(c.id);
  const up = r ? r.up : true;
  const links = `<a class="ghost" href="${fourMemeTokenUrl(c.token)}" target="_blank" rel="noopener">Open on four.meme</a>${c.graduated ? ` <a class="ghost" href="${pancakeSwapUrl(c.token)}" target="_blank" rel="noopener">Swap on PancakeSwap</a>` : ''}`;
  const warning = `<p class="warn"><b>Mainnet, real BNB.</b> This trades on BNB Chain mainnet, not the testnet the calls run on. <b>Use a different wallet</b> from the one that unlocked this call: buyers' addresses are public, so a buy right after unlocking tells anyone watching which way the call goes. To switch, change the account in your wallet: this tab keeps the call you read until you close it.</p>`;
  // In-app buys only through classic Four.meme's TokenManager2; OpenFour tokens open on four.meme.
  // A test wallet holds test BNB only, so it never buys on mainnet.
  const inApp = up && !c.graduated && c.quoteSymbol === 'BNB' && c.source !== 'openfour' && !S.trial;
  modal(
    `Trade ${c.asset} on Four.meme`,
    `${S.trial ? `<p class="warn"><b>Mainnet, real BNB.</b> Your test wallet holds test BNB only, so it cannot buy here. Trading needs your own wallet on BNB Chain mainnet.</p>` : warning}
    ${
      inApp
        ? `<label class="field">Spend (BNB, mainnet)<input id="tAmount" type="number" min="0.001" step="0.001" value="0.01" inputmode="decimal"></label>
      <div class="msg" id="tEstimate">Estimating…</div>
      <button class="primary big" id="tBuy">Buy ${esc(c.asset)} on Four.meme</button>
      <p class="msg">Buys on the token's bonding curve through Four.meme's own contract, with at most 5% slippage.</p>`
        : `<p>${up ? (c.source === 'openfour' ? `${esc(c.asset)} was launched through OpenFour; trade it on four.meme.` : c.graduated ? `${esc(c.asset)} has left the bonding curve and trades on PancakeSwap.` : `${esc(c.asset)} is priced in ${esc(c.quoteSymbol)}; trade it on four.meme.`) : `This is a down call. Four.meme has no short selling: holders can sell there.`}</p>`
    }
    <p>${links}</p>`,
  );
  if (!inApp) return;
  if (!S.account) {
    $('tBuy').textContent = 'Connect wallet to buy';
    $('tBuy').onclick = async () => (await connect()) && tradeModal(findCall(c.id) || c);
  }
  const input = $('tAmount');
  const note = $('tEstimate');
  const buyBtn = $('tBuy');
  // The buy uses exactly the amount in the box: a change drops the old estimate and blocks the button until the
  // estimate for the new amount is in. `seq` drops answers that arrive after a newer question.
  let quote = null; // { funds, value, spend, tokens, fee }
  // The numbers come from a public RPC; the BNB goes only to Four.meme's known contract and never above the amount.
  const priceFor = async (funds) => {
    const [manager, currency, tokens, cost, fee, value, , spend] = await mainnetClient.readContract({
      address: FOURMEME_HELPER3,
      abi: helperAbi,
      functionName: 'tryBuy',
      args: [c.token, 0n, funds],
    });
    if (!same(manager, FOURMEME_MANAGER2) || BigInt(currency) !== 0n || value > funds || spend > funds)
      throw new Error('the answer does not match Four.meme. Buy on four.meme instead.');
    if (!(tokens > 0n)) throw new Error('nothing to buy here now. The token may have left its bonding curve.');
    // Near the end of the curve only part of the amount can be spent.
    if (cost + fee < (funds * 98n) / 100n)
      throw new Error(
        `only about ${Number(formatEther(cost + fee)).toFixed(4)} BNB of this token is left on the curve. Enter less.`,
      );
    return { funds, value, spend, tokens, fee };
  };
  let seq = 0;
  const estimate = async () => {
    const mine = ++seq;
    quote = null;
    buyBtn.disabled = !!S.account;
    const funds = toWei(input.value);
    if (!funds) return (note.textContent = 'Enter an amount.');
    note.textContent = 'Estimating…';
    try {
      const q = await priceFor(funds);
      if (mine !== seq) return;
      quote = q;
      buyBtn.disabled = false;
      note.textContent = `≈ ${Number(formatEther(q.tokens)).toLocaleString('en-US', { maximumFractionDigits: 0 })} ${c.asset} for ${formatEther(funds)} BNB (Four.meme fee ${Number(formatEther(q.fee)).toFixed(5)} BNB)`;
    } catch (e) {
      if (mine === seq) note.textContent = `Could not estimate: ${errText(e)}`;
    }
  };
  input.oninput = estimate;
  estimate();
  if (!S.account) return;
  buyBtn.onclick = async () => {
    const shown = quote;
    if (!shown || toWei(input.value) !== shown.funds) return;
    const account = S.account;
    const job = progress(`Buying ${c.asset} on mainnet`, [
      'Switch your wallet to BNB Chain mainnet',
      'Confirm the buy in your wallet (real BNB)',
      'Wait for the block',
    ]);
    try {
      job.step(0);
      await toMainnet();
      // The window may have been open for a while: price it again, and stop if it now gives clearly less than shown.
      const q = await priceFor(shown.funds);
      if (q.tokens < (shown.tokens * 98n) / 100n)
        throw new Error('The price moved since the estimate, so nothing was sent. Open the trade window again.');
      const wallet = createWalletClient({ account, chain: bsc, transport: custom(window.ethereum) });
      job.step(1);
      const hash = await wallet.writeContract({
        address: FOURMEME_MANAGER2,
        abi: managerAbi,
        functionName: 'buyTokenAMAP',
        args: [c.token, account, q.spend, (q.tokens * 95n) / 100n],
        value: q.value,
        ...(await feesOn(mainnetClient)),
      });
      job.step(2);
      job.sent(hash, MAINNET_EXPLORER);
      await waitTx(hash, mainnetClient, MAINNET_EXPLORER);
      job.done(
        `<p class="msg good">Bought. <a href="${MAINNET_EXPLORER}/tx/${hash}" target="_blank" rel="noopener">See it on BscScan</a></p>`,
      );
    } catch (e) {
      job.fail(e);
    }
  };
}

// ---------------------------------------------------------------- FHE

let fhevmPromise = null;
function getFhevm() {
  fhevmPromise ??= (async () => {
    const [{ bscTestnet, sepolia }, { createFhevmClient, setFhevmRuntimeConfig }] = await Promise.all([
      import('@fhevm/sdk/chains'),
      import('@fhevm/sdk/viem'),
    ]);
    setFhevmRuntimeConfig(window.crossOriginIsolated ? {} : { singleThread: true });
    const sepoliaClient = createPublicClient({ chain: viemSepolia, transport: http(SEPOLIA_RPC) });
    return createFhevmClient({
      publicClient,
      chain: bscTestnet,
      options: { keyVerification: { chain: sepolia, client: sepoliaClient } },
    });
  })();
  fhevmPromise.catch(() => (fhevmPromise = null));
  return fhevmPromise;
}

// The key this browser receives decrypted values with. Making it takes several seconds, so it starts in the background
// as soon as a wallet is connected (the page stays responsive), and is ready by the time someone reads a call.
let transportKeyPromise = null;
function warmDecryption() {
  transportKeyPromise ??= getFhevm().then((f) => f.generateTransportKeyPair());
  transportKeyPromise.catch(() => (transportKeyPromise = null));
  return transportKeyPromise;
}

let permit = null;
async function getPermit(f) {
  if (permit && same(permit.account, S.account) && permit.until > now() + 60) return permit;
  // The test wallet's key object signs in the page; a wallet client would send the request to the RPC, which cannot sign.
  const signer = S.trial ?? (await testnetSigner());
  const transportKeyPair = await warmDecryption();
  const startTimestamp = Math.floor(now());
  const signedPermit = await f.signDecryptionPermit({
    contractAddresses: [S.market],
    startTimestamp,
    durationSeconds: 86400,
    signerAddress: S.account,
    signer,
    transportKeyPair,
  });
  permit = { account: S.account, until: startTimestamp + 86400, transportKeyPair, signedPermit };
  return permit;
}

async function decryptCall(c, job, base) {
  job.step(base, 'First time only: loads the decryption library and makes a key for this browser, a few seconds.');
  const f = await getFhevm();
  await warmDecryption();
  const signed = permit && same(permit.account, S.account) && permit.until > now() + 60;
  job.step(
    base + 1,
    signed
      ? 'Already signed in this session.'
      : S.trial
        ? "Your test wallet signs it now. Free: it proves to Zama's key holders that this wallet may read the call."
        : "Your wallet asks now. Free: it proves to Zama's key holders that this wallet may read the call. No transaction.",
  );
  const p = await getPermit(f);
  job.step(base + 2, "About 5 seconds: Zama's key holders send the call to this browser, encrypted for its key.");
  // Both values in one request.
  const [upV, moveV] = await f.decryptValues({
    encryptedValues: [c.handles.up, c.handles.moveBps],
    contractAddress: S.market,
    transportKeyPair: p.transportKeyPair,
    signedPermit: p.signedPermit,
  });
  const up = Boolean(upV.value);
  const moveBps = Number(moveV.value);
  S.decrypted.set(c.id, { up, moveBps });
  rememberRead();
  return { up, moveBps };
}

function followHtml(c, r) {
  const t = targetOf(c, r.up, r.moveBps);
  const sign = r.up ? '≥' : '≤';
  return `<div class="open-call ${r.up ? 'up' : 'down'}" style="margin-top:8px">
    <div class="dir">${r.up ? '▲ UP' : '▼ DOWN'} AT LEAST ${pctMove(r.moveBps)}</div>
    <div class="target">${t ? `${t.estimated ? '≈ ' : ''}${sign} ${priceText(t.price, c.quoteSymbol)}` : 'target set at the start price'}</div>
    <p>Right if ${esc(c.asset)} is ${r.up ? 'at or above' : 'at or below'} the target at the end, ${when(c.expiry)}.${t?.estimated ? ' Estimated from the latest price; fixed by the first relayed price after posting.' : ''}</p>
  </div>
  <button class="primary" id="followTrade">Trade it on Four.meme</button>`;
}

function rerenderCurrent() {
  const tab = currentTab();
  if (tab === 'calls') renderCalls();
  if (tab === 'caller') renderProfile();
  if (tab === 'call') renderSingle();
}

async function reveal(id) {
  const c = findCall(id);
  const job = progress('Reading the call', [
    'Prepare decryption',
    'Sign a free message in your wallet',
    'Decrypt in this browser',
  ]);
  try {
    const r = await decryptCall(c, job, 0);
    if (job.done(followHtml(c, r))) $('followTrade').onclick = () => tradeModal(c);
    rerenderCurrent();
  } catch (e) {
    job.fail(e);
  }
}

// A call that was made public early can be read without paying and without a wallet.
async function readFree(id) {
  const c = findCall(id);
  const job = progress('Reading the call', ['Prepare decryption', "Ask Zama's key holders"]);
  try {
    job.step(0, 'First time only: loads the decryption library, a few seconds.');
    const f = await getFhevm();
    job.step(1);
    const res = await f.decryptPublicValuesWithSignatures({ encryptedValues: [c.handles.up, c.handles.moveBps] });
    const r = { up: Boolean(res.clearValues[0].value), moveBps: Number(res.clearValues[1].value) };
    S.decrypted.set(c.id, r);
    rememberRead();
    if (job.done(followHtml(c, r))) $('followTrade').onclick = () => tradeModal(c);
    rerenderCurrent();
  } catch (e) {
    job.fail(e);
  }
}

async function unlock(id) {
  if (!S.account && !(await connect())) return;
  const c = findCall(id);
  if (!c) return;
  const rec = c.callerRecord || {};
  if (S.balance == null) await refreshWallet();
  const balance = S.balance ?? 0n;
  const price = BigInt(c.priceWei);
  const tooLittle = balance < price + parseEther('0.0002');
  modal(
    'Unlock this call',
    `<div class="who">${avatar(c.caller, c.callerName)}<span class="who-text"><b>${esc(c.callerName || short(c.caller))}</b><span>${rec.right ?? 0} right · ${rec.wrong ?? 0} wrong${rec.settled ? ` · ${rightRate(rec)} right` : ''}</span></span></div>
    <div class="bill">
      <span>${esc(c.asset)} call, ends ${when(c.expiry)}</span><span></span>
      <span class="sub">You pay</span><span class="total">${bnb(c.price)}</span>
      <span class="sub">Network fee</span><span class="sub">under 0.0001 tBNB</span>
    </div>
    <ul class="facts">
      <li><b>You get:</b> the direction (up or down) and the exact target price now, while it can still be traded. Everyone else sees it only once it settles.</li>
      <li><b>If it is not at the target when it ends:</b> your ${bnb(c.price)} comes back to this wallet a few minutes after the end.</li>
      <li><b>If it is:</b> the caller keeps it (10% goes to the platform).</li>
      <li>After paying, you sign one free message to read it. No second payment.</li>
    </ul>
    ${tooLittle ? `<p class="msg bad">This wallet has ${bnb(formatEther(balance))}. Get test BNB from the <a href="${FAUCET}">faucet</a> first.</p>` : ''}
    <button class="primary big" id="payBtn" ${tooLittle ? 'disabled' : ''}>Pay ${bnb(c.price)} and unlock</button>`,
  );
  $('payBtn').onclick = async () => {
    const job = progress('Unlocking the call', [
      `Pay ${bnb(c.price)} (confirm in your wallet)`,
      'Wait for the block',
      'Prepare decryption',
      'Sign a free message in your wallet',
      'Decrypt in this browser',
    ]);
    warmDecryption(); // in parallel with the payment
    const account = S.account;
    try {
      job.step(0);
      const hash = await write({ functionName: 'buy', args: [BigInt(id)], value: price });
      job.sent(hash);
      job.step(1);
      await waitTx(hash);
      S.bought.add(mineKey(id, account));
      const r = await decryptCall(c, job, 2);
      if (job.done(followHtml(c, r))) $('followTrade').onclick = () => tradeModal(c);
      rerenderCurrent();
      await refreshWallet();
    } catch (e) {
      job.fail(e);
      rerenderCurrent();
    }
  };
}

// Refunds are sent by the keeper; the contract also lets anyone send one, so a buyer never depends on it.
async function collectRefund(id) {
  const account = S.account;
  const job = progress('Getting your refund', ['Confirm in your wallet', 'Wait for the block']);
  try {
    job.step(0);
    const hash = await write({ functionName: 'refund', args: [BigInt(id), account] });
    job.sent(hash);
    job.step(1);
    await waitTx(hash);
    S.refunded.add(mineKey(id, account));
    job.done(
      `<p class="msg good">Refunded. <a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noopener">See it on BscScan</a></p>`,
    );
    rerenderCurrent();
    await refreshWallet();
  } catch (e) {
    job.fail(e);
  }
}

async function post() {
  // Everything that goes on-chain is read here, once. Encrypting takes a while and the form can be edited meanwhile.
  const { token: t, up, hours } = S.form;
  const account = S.account;
  if (!t) return;
  const moveBps = Math.round(formMove() * 100);
  const priceNum = formPrice();
  if (!(moveBps >= 1 && moveBps <= 65000))
    return modal('Check the move', `<p>Use a move between 0.01% and 650%. Anything under 1% counts as 1%.</p>`);
  if (!up && moveBps > MAX_DOWN * 100) return modal('Check the move', `<p>${DOWN_LIMIT}</p>`);
  const price = toWei(priceNum);
  if (!price) return modal('Check the price', `<p>Enter a price in BNB above 0, for example 0.002.</p>`);
  const minBond = parseEther(String(MIN_BOND_BNB));
  const bond = price > minBond ? price : minBond;
  const shownTotal = bond + parseEther(String(POST_FEE_BNB));
  const job = progress('Posting your call', [
    'Check the rules',
    'Load encryption (first time only)',
    'Encrypt your call in this browser',
    `Send it with ${bnb(formatEther(shownTotal))}: bond + posting fee (confirm in your wallet)`,
    'Wait for the block',
  ]);
  try {
    job.step(0);
    const total = bond + (await publicClient.readContract({ address: S.market, abi, functionName: 'postFee' }));
    const until = await publicClient.readContract({
      address: S.market,
      abi,
      functionName: 'runningUntil',
      args: [account, t.token],
    });
    if (Number(until) > now())
      throw new Error(
        `You already have a running ${t.symbol} call until ${when(Number(until))}. One at a time per token.`,
      );
    if ((S.balance ?? 0n) < total + parseEther('0.0003'))
      throw new Error(
        `This wallet needs ${bnb(formatEther(total))} plus a small network fee. Get test BNB from ${FAUCET}`,
      );
    job.step(1);
    const f = await getFhevm();
    job.step(2, '10 to 40 seconds. Only the encrypted value and a proof leave this browser.');
    const t0 = performance.now();
    const { encryptedValues, inputProof } = await f.encryptValues({
      values: [
        { type: 'bool', value: up },
        { type: 'uint16', value: moveBps },
      ],
      contractAddress: S.market,
      userAddress: account,
    });
    job.note(`Encrypted in ${((performance.now() - t0) / 1000).toFixed(1)} s.`);
    const h = (v) => (typeof v === 'string' ? v : (v.bytes32Hex ?? v.handle));
    const block = await publicClient.getBlock();
    const expiry = block.timestamp + BigInt(hours * 3600) + 180n;
    if (!same(S.account, account))
      throw new Error('The wallet changed while encrypting. Nothing was sent; post again.');
    job.step(3);
    const hash = await write({
      functionName: 'post',
      args: [t.token, expiry, price, h(encryptedValues[0]), h(encryptedValues[1]), inputProof],
      value: total,
    });
    job.sent(hash);
    job.step(4);
    const receipt = await waitTx(hash);
    const id = Number(parseEventLogs({ abi, logs: receipt.logs, eventName: 'Posted' })[0].args.id);
    const posted = {
      id,
      caller: account,
      callerName: S.myName,
      asset: t.symbol,
      status: 'Open',
      expiry: Number(expiry),
      price: priceNum,
    };
    const shown = job.done(`<p class="msg good">Posted. It is live now; the start price is the next relayed price.</p>
      <p class="msg">Share the link so people can unlock it. It shows the token, your record, the price and the end time; your direction and target stay sealed.</p>
      <div class="row"><button class="primary" id="shareMine">Share my call</button><button class="ghost" id="seeMine">See my call</button></div>`);
    if (shown) {
      $('shareMine').onclick = () => shareCall(posted);
      $('seeMine').onclick = () => {
        $('modal').hidden = true;
        go(`#call/${id}`);
      };
    }
    await refreshWallet();
    setTimeout(refreshVisible, 16000);
  } catch (e) {
    job.fail(e);
  }
}

// ---------------------------------------------------------------- routing and start

function currentTab() {
  const h = location.hash.replace('#', '');
  if (h.startsWith('caller/')) return 'caller';
  if (h.startsWith('call/')) return 'call';
  return ['calls', 'callers', 'post', 'how'].includes(h) ? h : 'calls';
}

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

async function route() {
  const tab = currentTab();
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== `view-${tab}`;
  for (const a of document.querySelectorAll('[data-tab]'))
    a.classList.toggle(
      'on',
      a.dataset.tab === tab ||
        (tab === 'caller' && a.dataset.tab === 'callers') ||
        (tab === 'call' && a.dataset.tab === 'calls'),
    );
  window.scrollTo({ top: 0 });
  try {
    if (tab === 'calls') await loadCalls();
    if (tab === 'callers') await loadCallers();
    if (tab === 'call') {
      const text = location.hash.slice('#call/'.length);
      if (!/^\d{1,9}$/.test(text)) {
        latest('single');
        Object.assign(S.single, { id: null, call: null, waiting: false });
        throw new Error('This link has no call number. Look at the open calls instead.');
      }
      const id = Number(text);
      if (S.single.id !== id) {
        Object.assign(S.single, { id, call: null });
        $('callView').innerHTML = `<p class="empty">Loading call #${id}…</p>`;
        delete $('callView').dataset.id;
      }
      await loadSingle({ wait: true });
    }
    if (tab === 'caller') {
      const addr = location.hash.slice('#caller/'.length);
      if (!isAddress(addr, { strict: false })) {
        latest('profile'); // drops an answer still on its way
        S.profile.address = null;
        $('profile').innerHTML = '';
        throw new Error(
          'This link is not a caller: an address is 0x followed by 40 characters. Open the list of callers instead.',
        );
      }
      if (!same(S.profile.address, addr))
        Object.assign(S.profile, { address: addr, status: 'open', items: [], total: 0, info: null, streak: [] });
      if ((await loadProfile()) && !S.profile.total && S.profile.status === 'open') {
        S.profile.status = 'ended';
        await loadProfile();
      }
    }
  } catch (e) {
    const target = { calls: 'callsGrid', callers: 'callersList', caller: 'profileGrid', call: 'callView' }[tab];
    if (target) $(target).innerHTML = `<p class="empty err">${esc(e.message)}</p>`;
  }
}

// A shared link (/c/12) opens that call in the app.
const sharedPath = location.pathname.match(/^\/c\/(\d+)\/?$/);
if (sharedPath) history.replaceState(null, '', `/#call/${sharedPath[1]}`);
$('walletBtn').onclick = () => (S.account ? accountModal() : connect());
$('trialLink').onclick = (e) => {
  e.preventDefault();
  connectTrial();
};
if (store.get(TRIAL_MODE) && trialKey()) {
  useTrial();
  setTimeout(() => warmDecryption().catch(() => {}), 1500);
}
renderWallet();
window.addEventListener('hashchange', route);
wireForm();
wireLists();
// Set before the first load, so the page fills in by itself when that load fails (the site restarting, no network).
setInterval(refreshVisible, 15000);
setInterval(() => S.summary && currentTab() === 'calls' && renderCalls(), 60000);
await loadSummary().catch((e) => ($('callsGrid').innerHTML = `<p class="empty err">${esc(e.message)}</p>`));
if (S.trial) refreshWallet().catch(() => {}); // needs the contract address from the summary
await route();
// With nothing open, start on ended calls so a first visit sees results instead of an empty list.
if (S.summary && currentTab() === 'calls' && S.calls.status === 'open' && !S.calls.total) {
  S.calls.status = 'ended';
  S.calls.sort = 'recent';
  await loadCalls().catch(() => {});
}
