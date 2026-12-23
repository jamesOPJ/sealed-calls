// Sealed Calls demo site: serves the built front-end and a paged, indexed read-only view of the contracts.
// The index lives in memory and is refreshed every 15 s: tokens (every token with a call, plus a few suggested ones,
// with mainnet metadata), calls (only unfinished ones are re-read), buyers, refunds and names from events, caller
// records computed from the calls, and a per-token cache of relayed price rounds from the PriceBook.
// MARKET_ADDRESS and PRICEBOOK_ADDRESS pick the contracts; START_BLOCK is their deployment block.
import { createServer } from 'node:http';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  createPublicClient,
  http,
  HttpRequestError,
  keccak256,
  parseAbi,
  parseAbiItem,
  parseEther,
  isAddress,
  getAddress,
  TimeoutError,
  verifyMessage,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bsc, bscTestnet } from 'viem/chains';
import { RPC, MAINNET_RPC, STATUS, movedBps } from './src/config.js';
import { priceReader, launchKind, OPENFOUR_PHASE, Unpriced } from '../scripts/fourmeme-price.mjs';
import { loadState, saveState } from '../scripts/state.mjs';
import { callMeta, callImage, siteImage, html } from './og.mjs';

const PORT = Number(process.env.PORT || 5058);
// The author's own wallets (demo caller, test callers, test buyer). The site marks them "demo" so nobody mistakes them
// for outside users.
const DEMO_ACCOUNTS = (process.env.DEMO_ACCOUNTS || '')
  .split(',')
  .map((a) => a.trim().toLowerCase())
  .filter(Boolean);
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://sealed-calls.kubrai.xyz').replace(/\/$/, ''); // for link previews
const MARKET = process.env.MARKET_ADDRESS;
const PRICEBOOK = process.env.PRICEBOOK_ADDRESS;
const START_BLOCK = BigInt(process.env.START_BLOCK || 0);
if (!process.env.DEMO_FAKE && (!MARKET || !PRICEBOOK)) throw new Error('Set MARKET_ADDRESS and PRICEBOOK_ADDRESS');
const DIST = new URL(`./${process.env.DIST_DIR || 'dist'}/`, import.meta.url).pathname; // DIST_DIR lets a test build run beside the live one
// Where the index cache and the faucet's list are kept: next to this file, or a folder of its own.
const STATE_DIR = process.env.STATE_DIR ? pathToFileURL(`${process.env.STATE_DIR}/`) : new URL('./', import.meta.url);
const artifact = (p) => JSON.parse(readFileSync(new URL(`../artifacts/contracts/${p}`, import.meta.url))).abi;
const abi = artifact('SealedCalls.sol/SealedCalls.json');
const bookAbi = artifact('feeds/PriceBook.sol/PriceBook.json');
// Shown in the post form before anyone has called them, so a visitor has something to pick. Any Four.meme token can be
// called by pasting its address.
const SUGGESTED = (
  process.env.SUGGESTED_TOKENS ||
  '0xb64228EBE88E610E7Ae284C04eE0803E53Dcffff,0x86Bb94DdD16Efc8bc58e6b056e8df71D9e666429,0x5C85D6C6825aB4032337F11Ee92a72DF936b46F6,0x6d5AD1592ed9D6D1dF9b93c793AB759573Ed6714,0x9dEAD401e93DcBeeeCf7052C5482ec369dA7fFff,0xd4fF7C3292AF3868c9C12077481FbB9F20aCFfFF'
)
  .split(',')
  .filter(isAddress);
const EVENTS = {
  bought: parseAbiItem('event Bought(uint256 indexed id, address indexed buyer)'),
  refunded: parseAbiItem('event Refunded(uint256 indexed id, address indexed buyer, uint256 amount)'),
  name: parseAbiItem('event NameSet(address indexed account, string name)'),
  posted: parseAbiItem(
    'event Posted(uint256 indexed id, address indexed caller, address indexed token, uint64 expiry, uint128 price, uint128 bond)',
  ),
  settling: parseAbiItem('event Settling(uint256 indexed id, int256 entryPrice, int256 exitPrice, bytes32 right)'),
  resolved: parseAbiItem('event Resolved(uint256 indexed id, uint8 status)'),
};
// Zama's access list on BNB Chain testnet: who may decrypt which ciphertext. Read to show, per call, who can read it.
const ACL = '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36';
const ACL_EVENTS = {
  allowed: parseAbiItem('event Allowed(address indexed caller, address indexed account, bytes32 handle)'),
  publicly: parseAbiItem('event AllowedForDecryption(address indexed caller, bytes32[] handlesList)'),
  delegated: parseAbiItem(
    'event DelegatedForUserDecryption(address indexed delegator, address indexed delegate, address contractAddress, uint64 delegationCounter, uint64 oldExpirationDate, uint64 newExpirationDate)',
  ),
};
const pushedEvent = parseAbiItem(
  'event Pushed(address indexed token, uint80 indexed roundId, int256 answer, uint64 sourceBlock)',
);
const HELPER3 = '0xF251F83e40a78868FcfA3FA4599Dad6494E46034';
const helperAbi = parseAbi([
  'function getTokenInfo(address token) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)',
]);
const erc20 = parseAbi([
  'function symbol() view returns (string)',
  'function name() view returns (string)',
  'function decimals() view returns (uint8)',
]);
const client = createPublicClient({ chain: bscTestnet, transport: http(RPC, { timeout: 20_000 }) });
const mainnet = createPublicClient({
  chain: bsc,
  batch: { multicall: true }, // reads made at the same moment go out as one request
  transport: http(MAINNET_RPC, { timeout: 20_000 }),
});
const mainnetPrice = priceReader(mainnet);
const FINAL = new Set(['Right', 'Wrong']);
const ZERO = '0x0000000000000000000000000000000000000000';
const wei = (v) => Number(v) / 1e18;
const lc = (a) => a.toLowerCase();

// ---------------------------------------------------------------- index

const idx = {
  tokens: new Map(), // lowercase token -> token info
  calls: new Map(), // id -> call
  buyers: new Map(), // id -> Set(lowercase buyer)
  refunded: new Set(), // `${id}:${buyer}`
  names: new Map(), // lowercase address -> name
  cursor: START_BLOCK,
  aclCursor: START_BLOCK,
  txs: new Map(), // id -> [{ kind, tx, block, account?, amount? }] from the market's events, in order
  access: new Map(), // lowercase handle -> [{ by, account, tx, block }] from the ACL's Allowed events
  pushes: new Map(), // lowercase token -> [{ round, answer, sourceBlock, tx, block }] from the PriceBook, by round
  publicAt: new Map(), // lowercase handle -> { tx, block } from AllowedForDecryption
  delegations: [], // decryption delegations for this market: [{ delegator, delegate, until, tx, block }]
  callers: [],
  totals: {},
  updatedAt: 0,
};
const rounds = new Map(); // lowercase token -> [{ id, at, price }] sorted by id

// Mainnet facts about a Four.meme token (classic, or launched through OpenFour). Name, symbol and quote never change
// and are read once; whether it has left its curve is re-read every 10 minutes. Not a Four.meme token: value null, and
// `notToken` says whether the address is a wallet (no code, or an EIP-7702 delegation) rather than another contract.
const mainnetCache = new Map();
const freshToken = (key) => {
  const hit = mainnetCache.get(key);
  return !!hit && Date.now() - hit.at < (hit.value === null ? 300_000 : 600_000);
};
// Requests for the same thing at the same moment share one read.
const inFlight = new Map();
function shared(key, read) {
  if (!inFlight.has(key))
    inFlight.set(
      key,
      read().finally(() => inFlight.delete(key)),
    );
  return inFlight.get(key);
}
const mainnetToken = (token) =>
  freshToken(lc(token)) ? mainnetCache.get(lc(token)) : shared(`token:${lc(token)}`, () => readMainnetToken(token));
async function readMainnetToken(token) {
  const key = lc(token);
  const hit = mainnetCache.get(key);
  let value = complete(hit?.value) ? hit.value : null; // a name that could not be read is asked for again
  let notToken = hit?.notToken ?? null;
  try {
    const launch = await launchKind(mainnet, token);
    if (!launch.kind) {
      value = null;
      const code = await mainnet.getCode({ address: token }).catch(() => undefined);
      notToken = !code || code === '0x' || code.startsWith('0xef0100') ? 'wallet' : 'contract';
    } else if (launch.kind === 'classic') {
      const info = launch.info;
      if (value) value = { ...value, graduated: info[11] };
      else {
        const [name, symbol] = await Promise.all([
          mainnet.readContract({ address: token, abi: erc20, functionName: 'name' }).catch(() => ''),
          mainnet.readContract({ address: token, abi: erc20, functionName: 'symbol' }).catch(() => ''),
        ]);
        const quoteSymbol =
          info[2] === ZERO
            ? 'BNB'
            : await mainnet.readContract({ address: info[2], abi: erc20, functionName: 'symbol' }).catch(() => '?');
        value = { source: 'classic', name, symbol, quote: info[2], quoteSymbol, graduated: info[11] };
      }
    } else {
      const { cfg, phase } = launch;
      const graduated = phase === OPENFOUR_PHASE.MIGRATED || phase === OPENFOUR_PHASE.MIGRATE_PENDING;
      if (value) value = { ...value, graduated, phase };
      else {
        const quoteSymbol = await mainnet
          .readContract({ address: cfg[9], abi: erc20, functionName: 'symbol' })
          .catch(() => '?');
        value = {
          source: 'openfour',
          name: cfg[4],
          symbol: cfg[5],
          quote: cfg[9],
          quoteSymbol: quoteSymbol === 'WBNB' ? 'BNB' : quoteSymbol,
          graduated,
          phase,
        };
      }
    }
  } catch {
    // A failed read says nothing about the token: keep what we had, or say that it could not be checked.
    return hit ?? { at: 0, value: null, notToken: null, failed: true };
  }
  // An incomplete answer is only good for a minute.
  const entry = { at: value && !complete(value) ? Date.now() - 540_000 : Date.now(), value, notToken };
  mainnetCache.delete(key); // so that the map stays ordered by age
  mainnetCache.set(key, entry);
  // Any address can be looked up: beyond MAX_LOOKUPS the oldest ones that no call uses are forgotten.
  if (mainnetCache.size > MAX_LOOKUPS)
    for (const old of mainnetCache.keys())
      if (!idx.tokens.has(old) && old !== key) {
        for (const cache of [mainnetCache, liveCache, unpriced]) cache.delete(old);
        break;
      }
  return entry;
}
const MAX_LOOKUPS = 2000;

// The live mainnet price, for display only (settlement uses the relayed rounds). Cached for a minute.
const liveCache = new Map();
const unpriced = new Map(); // lowercase token -> why the relay will not price it
const freshPrice = (key) => Date.now() - (liveCache.get(key)?.at ?? 0) < 60_000;
const livePrice = (token) =>
  freshPrice(lc(token)) ? liveCache.get(lc(token)).price : shared(`price:${lc(token)}`, () => readLivePrice(token));
async function readLivePrice(token) {
  const hit = liveCache.get(lc(token));
  try {
    const price = wei(await mainnetPrice(token));
    liveCache.set(lc(token), { at: Date.now(), price });
    unpriced.delete(lc(token));
    return price;
  } catch (e) {
    if (e instanceof Unpriced) {
      unpriced.set(lc(token), e.message);
      liveCache.set(lc(token), { at: Date.now(), price: null });
      return null;
    }
    return hit?.price ?? null;
  }
}

// Looking up a token that is not cached costs a few mainnet reads, so those lookups are limited: per visitor and
// in all, counted per minute. Everything else the site answers from memory.
const LOOKUPS_PER_VISITOR = 30;
const LOOKUPS_PER_MINUTE = 200;
const lookups = { minute: 0, total: 0, by: new Map() };
function mayLookUp(ip) {
  const minute = Math.floor(Date.now() / 60_000);
  if (lookups.minute !== minute) Object.assign(lookups, { minute, total: 0, by: new Map() });
  const who = visitorNet(ip);
  const n = lookups.by.get(who) ?? 0;
  if (n >= LOOKUPS_PER_VISITOR || lookups.total >= LOOKUPS_PER_MINUTE) return false;
  lookups.by.set(who, n + 1);
  lookups.total++;
  return true;
}
// One visitor for the limits: an IPv4 address, or an IPv6 /56, which is what one home connection usually gets.
function visitorNet(ip) {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? [] : Array(Math.max(0, 8 - left.length - right.length)).fill('0');
  const groups = [...left, ...zeros, ...right].slice(0, 4).map((g) => g.padStart(4, '0'));
  return groups.join(':').slice(0, 17) + '::/56';
}

// Runs fn over items, at most `limit` at a time.
async function eachLimited(items, limit, fn) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      while (queue.length) await fn(queue.shift());
    }),
  );
}

const tokenInfo = (token) => ({
  token,
  symbol: '',
  name: '',
  quoteSymbol: 'BNB',
  graduated: false,
  fourMeme: null,
  price: null,
  updatedAt: 0,
  roundId: 0,
});

// Puts what mainnet says about a token on its entry.
const describe = (t, m) =>
  Object.assign(t, {
    fourMeme: true,
    symbol: visible(m.symbol),
    name: visible(m.name),
    quoteSymbol: visible(m.quoteSymbol),
    graduated: m.graduated,
    quote: m.quote,
    source: m.source,
  });

async function refreshTokens() {
  for (const token of [...SUGGESTED, ...[...idx.calls.values()].map((c) => c.token)])
    if (!idx.tokens.has(lc(token))) idx.tokens.set(lc(token), tokenInfo(token));
  const list = [...idx.tokens.values()];
  if (!list.length) return;
  const latest = await client.multicall({
    contracts: list.map((t) => ({
      address: PRICEBOOK,
      abi: bookAbi,
      functionName: 'latestRoundData',
      args: [t.token],
    })),
    allowFailure: true,
  });
  list.forEach((t, k) => {
    if (latest[k].status === 'success' && latest[k].result[0] > 0n)
      Object.assign(t, {
        relayedPrice: wei(latest[k].result[1]),
        updatedAt: Number(latest[k].result[3]),
        roundId: Number(latest[k].result[0]),
      });
    t.price = t.livePrice ?? t.relayedPrice ?? null;
  });
}

// What only mainnet knows: names, symbols and live prices. Kept apart from the index: when mainnet's node does not
// answer, calls, records and receipts are still up to date.
async function readMainnet() {
  const list = [...idx.tokens.values()];
  await eachLimited(list, 5, async (t) => {
    const { value: m, failed } = await mainnetToken(t.token);
    if (failed) return; // unknown for now, asked again in the next round
    t.fourMeme = !!m;
    if (m) describe(t, m);
  });
  // Live prices for tokens with a running call, and for the first 50 tokens the post form lists.
  const now = Date.now() / 1000;
  const running = new Set(
    [...idx.calls.values()].filter((c) => c.status === 'Open' && c.expiry > now).map((c) => lc(c.token)),
  );
  const shown = new Set(tokenList(new URLSearchParams()).map((t) => lc(t.token)));
  await eachLimited(
    list.filter((t) => t.fourMeme && (running.has(lc(t.token)) || shown.has(lc(t.token)))),
    5,
    async (t) => {
      const p = await livePrice(t.token);
      if (p != null) t.livePrice = p;
      t.price = t.livePrice ?? t.relayedPrice ?? null;
    },
  );
}

function toCall(i, c) {
  const t = idx.tokens.get(lc(c.token)) || {};
  return {
    id: i,
    caller: c.caller,
    token: c.token,
    asset: t.symbol || c.token.slice(0, 8),
    quoteSymbol: t.quoteSymbol || 'BNB',
    postedAt: Number(c.postedAt),
    expiry: Number(c.expiry),
    price: wei(c.price),
    priceWei: c.price.toString(),
    bond: wei(c.bond),
    buyers: Number(c.buyers),
    status: STATUS[c.status],
    entryPrice: c.entryPrice ? wei(c.entryPrice) : null,
    exitPrice: c.exitPrice ? wei(c.exitPrice) : null,
    entryRaw: c.entryPrice ? String(c.entryPrice) : null,
    exitRaw: c.exitPrice ? String(c.exitPrice) : null,
    revealed: c.revealed ? { up: c.revealedUp, moveBps: Number(c.revealedMoveBps) } : null,
    handles: { up: c.up, moveBps: c.moveBps, right: c.right },
  };
}

async function refreshCalls() {
  const count = Number(await client.readContract({ address: MARKET, abi, functionName: 'callCount' }));
  const ids = [];
  for (let i = 0; i < count; i++) {
    const c = idx.calls.get(i);
    if (!c || !(FINAL.has(c.status) || (c.status === 'Void' && c.revealed))) ids.push(i);
  }
  for (let k = 0; k < ids.length; k += 200) {
    const batch = ids.slice(k, k + 200);
    const res = await client.multicall({
      contracts: batch.map((i) => ({ address: MARKET, abi, functionName: 'getCall', args: [BigInt(i)] })),
      allowFailure: false,
    });
    batch.forEach((i, j) => idx.calls.set(i, toCall(i, res[j])));
  }
}

// Every round reads the last few minutes again: a node that lags behind the head answers "no events" for blocks it has
// not seen yet, and those events would otherwise be skipped for good.
const OVERLAP = 500n;
const overlapFrom = (cursor) => (cursor - OVERLAP > START_BLOCK ? cursor - OVERLAP : START_BLOCK);
const seenLogs = new Set(); // `${tx}:${logIndex}`
const firstSight = (l) => {
  const key = `${l.transactionHash}:${l.logIndex}`;
  return !seenLogs.has(key) && !!seenLogs.add(key);
};
async function refreshEvents() {
  const head = await client.getBlockNumber();
  let from = overlapFrom(idx.cursor);
  while (from <= head) {
    const to = from + 4999n > head ? head : from + 4999n;
    const [b, r, n, p, st, rs, pushed] = (
      await Promise.all([
        ...Object.values(EVENTS).map((event) =>
          client.getLogs({ address: MARKET, event, fromBlock: from, toBlock: to }),
        ),
        client.getLogs({ address: PRICEBOOK, event: pushedEvent, fromBlock: from, toBlock: to }),
      ])
    ).map((logs) => logs.filter(firstSight));
    const note = (l, kind, extra = {}) => {
      const id = Number(l.args.id);
      if (!idx.txs.has(id)) idx.txs.set(id, []);
      idx.txs.get(id).push({ kind, tx: l.transactionHash, block: Number(l.blockNumber), ...extra });
    };
    for (const l of b) {
      const id = Number(l.args.id);
      if (!idx.buyers.has(id)) idx.buyers.set(id, new Set());
      idx.buyers.get(id).add(lc(l.args.buyer));
      note(l, 'bought', { account: l.args.buyer });
    }
    for (const l of r)
      (idx.refunded.add(`${Number(l.args.id)}:${lc(l.args.buyer)}`),
        note(l, 'refunded', { account: l.args.buyer, amount: wei(l.args.amount) }));
    for (const l of n) {
      idx.names.delete(lc(l.args.account)); // a new name counts from now
      idx.names.set(lc(l.args.account), l.args.name);
    }
    for (const l of p) note(l, 'posted');
    for (const l of st) note(l, 'settled');
    for (const l of rs) note(l, 'resolved', { status: STATUS[Number(l.args.status)] });
    for (const list of idx.txs.values()) list.sort((x, y) => x.block - y.block);
    for (const l of pushed) {
      const key = lc(l.args.token);
      if (!idx.pushes.has(key)) idx.pushes.set(key, []);
      idx.pushes.get(key).push({
        round: Number(l.args.roundId),
        answer: l.args.answer,
        sourceBlock: Number(l.args.sourceBlock),
        tx: l.transactionHash,
        block: Number(l.blockNumber),
      });
    }
    for (const key of new Set(pushed.map((l) => lc(l.args.token))))
      idx.pushes.get(key).sort((x, y) => x.round - y.round);
    from = to + 1n;
    if (from > idx.cursor) idx.cursor = from;
  }
}

// Access grants for this market's ciphertexts. Handles are not indexed in the ACL's events, so every Allowed event is
// read (about a thousand an hour on testnet) and only those for our calls' handles are kept. A handle exists only from
// its call's posting on, and calls are read before this runs, so no grant for a known call is missed.
async function refreshAccess(head) {
  const mine = new Set();
  for (const c of idx.calls.values()) for (const h of [c.handles.up, c.handles.moveBps]) mine.add(lc(h));
  let from = overlapFrom(idx.aclCursor);
  while (from <= head) {
    const to = from + 4999n > head ? head : from + 4999n;
    const [allowed, publicly, delegated] = await Promise.all(
      Object.values(ACL_EVENTS).map((event) => client.getLogs({ address: ACL, event, fromBlock: from, toBlock: to })),
    );
    for (const l of allowed) {
      const h = lc(l.args.handle);
      if (!mine.has(h) || !firstSight(l)) continue;
      if (!idx.access.has(h)) idx.access.set(h, []);
      idx.access
        .get(h)
        .push({ by: l.args.caller, account: l.args.account, tx: l.transactionHash, block: Number(l.blockNumber) });
    }
    for (const l of publicly)
      for (const h of l.args.handlesList)
        if (mine.has(lc(h)) && !idx.publicAt.has(lc(h)))
          idx.publicAt.set(lc(h), { tx: l.transactionHash, block: Number(l.blockNumber) });
    for (const l of delegated) {
      if (lc(l.args.contractAddress) !== lc(MARKET) || !firstSight(l)) continue;
      idx.delegations.push({
        delegator: l.args.delegator,
        delegate: l.args.delegate,
        until: Number(l.args.newExpirationDate),
        tx: l.transactionHash,
        block: Number(l.blockNumber),
      });
    }
    from = to + 1n;
    if (from > idx.aclCursor) idx.aclCursor = from;
  }
}

// The receipts of one call: every transaction in order, with the two price rounds it was judged on (matched by token
// and price in the PriceBook's Pushed events) and the access grants on its ciphertexts. All from the index: opening
// receipts reads nothing from the chain.
function proofOf(c) {
  const txs = idx.txs.get(c.id) || [];
  const postedBlock = txs.find((t) => t.kind === 'posted')?.block ?? 0;
  const pushes = idx.pushes.get(lc(c.token)) || [];
  const after = pushes.filter((p) => p.block > postedBlock);
  const entry = c.entryRaw ? after.find((p) => String(p.answer) === c.entryRaw) : after[0];
  const exit = c.exitRaw
    ? (after.find((p) => String(p.answer) === c.exitRaw && (!entry || p.block >= entry.block) && p !== entry) ??
      after.find((p) => String(p.answer) === c.exitRaw))
    : null;
  const timeline = [...txs];
  if (entry)
    timeline.push({
      kind: 'start price',
      tx: entry.tx,
      block: entry.block,
      sourceBlock: entry.sourceBlock,
      price: wei(entry.answer),
    });
  if (exit)
    timeline.push({
      kind: 'end price',
      tx: exit.tx,
      block: exit.block,
      sourceBlock: exit.sourceBlock,
      price: wei(exit.answer),
    });
  timeline.sort((x, y) => x.block - y.block);
  const handles = [c.handles.up, c.handles.moveBps].map(lc);
  const grants = new Map(); // account -> first grant
  for (const h of handles)
    for (const g of idx.access.get(h) || []) if (!grants.has(lc(g.account))) grants.set(lc(g.account), g);
  const role = (a) =>
    lc(a) === lc(MARKET)
      ? 'contract'
      : lc(a) === lc(c.caller)
        ? 'caller'
        : idx.buyers.get(c.id)?.has(lc(a))
          ? 'buyer'
          : 'other';
  const access = [...grants.values()].map((g) => ({
    account: g.account,
    role: role(g.account),
    grantedBy: role(g.by) === 'contract' ? 'contract' : g.by,
    tx: g.tx,
    block: g.block,
  }));
  const delegations = idx.delegations.filter((d) => access.some((a) => lc(a.account) === lc(d.delegator)));
  const pub = handles.every((h) => idx.publicAt.has(h)) ? idx.publicAt.get(handles[0]) : null;
  return {
    handles: { up: c.handles.up, moveBps: c.handles.moveBps },
    acl: ACL,
    access,
    delegations,
    public: pub,
    timeline,
  };
}

// Relayed rounds of each token that has an unsettled call, for the start price the contract will use.
async function refreshRounds() {
  const open = [...idx.calls.values()].filter((c) => c.status === 'Open');
  for (const t of idx.tokens.values()) {
    if (!open.some((c) => lc(c.token) === lc(t.token)) || !t.roundId) continue;
    const list = rounds.get(lc(t.token)) ?? [];
    const from = list.length ? list[list.length - 1].id + 1 : Math.max(1, t.roundId - 200);
    const ids = [];
    for (let r = from; r <= t.roundId; r++) ids.push(r);
    for (let k = 0; k < ids.length; k += 200) {
      const batch = ids.slice(k, k + 200);
      const res = await client.multicall({
        contracts: batch.map((id) => ({
          address: PRICEBOOK,
          abi: bookAbi,
          functionName: 'getRoundData',
          args: [t.token, BigInt(id)],
        })),
        allowFailure: true,
      });
      batch.forEach(
        (id, j) =>
          res[j].status === 'success' && list.push({ id, at: Number(res[j].result[3]), price: wei(res[j].result[1]) }),
      );
    }
    rounds.set(lc(t.token), list);
  }
}

// The start price the contract will use: the first relayed round after posting.
function livePath(c) {
  const list = rounds.get(lc(c.token));
  const first = list?.find((r) => r.at > c.postedAt);
  return first ? { startPreview: first.price } : {};
}

// Names and token symbols are free text from the chain. Characters nobody can see (zero width, direction marks, blank
// fillers) are left out, so they cannot make one name look like another.
const visible = (text) =>
  String(text ?? '')
    .replace(
      /[\p{C}\p{Zl}\p{Zp}\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\u{fe00}-\u{fe0f}\u{e0100}-\u{e01ef}]/gu,
      '',
    )
    .trim();
// The contract keeps names unique byte by byte. Where two still look the same here, the one taken later shows its
// address too.
const shownNames = new Map(); // lowercase address -> name as shown
function refreshNames() {
  shownNames.clear();
  const taken = new Set();
  for (const [addr, raw] of idx.names) {
    const name = visible(raw);
    const look = name.normalize('NFKC').toLowerCase();
    shownNames.set(addr, name && taken.has(look) ? `${name} (${addr.slice(0, 6)}…${addr.slice(-4)})` : name);
    taken.add(look);
  }
}
const nameOf = (addr) => shownNames.get(lc(addr)) || '';

function wilsonLower(right, n) {
  if (!n) return null;
  const z = 1.96;
  const p = right / n;
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
}

// How often a random direction would have been right with the same target, from the actual start and end prices.
// 0.5 = the token moved past the target one way (so one direction won), 0 = it did not move that far either way.
// (Both cannot win: the end price cannot be above and below the start by the target at once.)
function coinFlip(c) {
  if (!c.revealed || !c.entryRaw || !c.exitRaw) return null;
  return movedBps(BigInt(c.entryRaw), BigInt(c.exitRaw)) >= c.revealed.moveBps ? 0.5 : 0;
}

function derive() {
  const now = Date.now() / 1000;
  refreshNames();
  const by = new Map();
  for (const c of idx.calls.values()) {
    const key = lc(c.caller);
    if (!by.has(key))
      by.set(key, {
        address: c.caller,
        name: '',
        posted: 0,
        right: 0,
        wrong: 0,
        voided: 0,
        open: 0,
        earned: 0,
        moveSum: 0,
        moveN: 0,
        skill: 0,
        chance: 0,
        moved: 0,
        firstAt: c.postedAt,
        lastAt: c.postedAt,
      });
    const s = by.get(key);
    s.posted++;
    s.firstAt = Math.min(s.firstAt, c.postedAt);
    s.lastAt = Math.max(s.lastAt, c.postedAt);
    if (c.status === 'Right') (s.right++, (s.earned += c.price * c.buyers * 0.9));
    if (c.status === 'Wrong') s.wrong++;
    if (c.status === 'Void') s.voided++;
    if (c.status === 'Open' && c.expiry > now) s.open++;
    if (c.revealed) ((s.moveSum += c.revealed.moveBps), s.moveN++);
    const flip = FINAL.has(c.status) ? coinFlip(c) : null;
    if (flip != null)
      ((s.chance += flip), (s.moved += flip > 0 ? 1 : 0), (s.skill += (c.status === 'Right' ? 1 : 0) - flip));
  }
  idx.callers = [...by.values()].map((s) => {
    const n = s.right + s.wrong;
    return {
      ...s,
      name: nameOf(s.address),
      settled: n,
      hitRate: n ? s.right / n : null,
      lb: wilsonLower(s.right, n),
      avgMoveBps: s.moveN ? Math.round(s.moveSum / s.moveN) : null,
      skill: Math.round(s.skill * 10) / 10,
      chance: Math.round(s.chance * 10) / 10,
    };
  });
  const ranked = [...idx.callers].sort(byRank);
  // A rank needs a few settled calls; one lucky or unlucky call says little.
  ranked.filter((c) => c.settled >= MIN_RANKED).forEach((c, i) => (c.rank = i + 1));
  for (const c of ranked) if (c.settled < MIN_RANKED) c.rank = null;
  const calls = [...idx.calls.values()];
  const sum = (f) => calls.reduce((a, c) => a + f(c), 0);
  for (const t of idx.tokens.values())
    t.openCalls = calls.filter((c) => lc(c.token) === lc(t.token) && c.status === 'Open' && c.expiry > now).length;
  idx.totals = {
    calls: calls.length,
    open: sum((c) => (c.status === 'Open' && c.expiry > now ? 1 : 0)),
    right: sum((c) => (c.status === 'Right' ? 1 : 0)),
    wrong: sum((c) => (c.status === 'Wrong' ? 1 : 0)),
    callers: idx.callers.length,
    tokens: new Set(calls.map((c) => lc(c.token))).size,
    refunded: sum((c) => (c.status === 'Wrong' || c.status === 'Void' ? c.price * c.buyers : 0)),
    burned: sum((c) => (c.status === 'Wrong' && c.buyers > 0 ? c.bond : 0)), // an unsold wrong call gets its bond back
    paidToCallers: sum((c) => (c.status === 'Right' ? c.price * c.buyers * 0.9 : 0)),
  };
  idx.updatedAt = Date.now();
}

// Callers rank by how many more calls they got right than guessing the direction would have, then by a cautious hit
// rate. Only callers with MIN_RANKED settled calls get a rank.
const MIN_RANKED = 3;
const byRank = (a, b) =>
  (b.settled ? b.skill : -1e9) - (a.settled ? a.skill : -1e9) ||
  (b.lb ?? -1) - (a.lb ?? -1) ||
  b.settled - a.settled ||
  a.firstAt - b.firstAt;

let readingMainnet = null;
const refreshMainnet = () =>
  (readingMainnet ??= readMainnet()
    .catch((e) => console.error('mainnet refresh error', String(e.shortMessage || e.message).slice(0, 200)))
    .finally(() => (readingMainnet = null)));
const MAINNET_WAIT = 6000;

let refreshing = null;
async function refresh() {
  refreshing ??= (async () => {
    try {
      const head = await client.getBlockNumber(); // ACL events are scanned only up to the block the calls were read at
      await refreshEvents();
      await refreshCalls();
      await refreshAccess(head);
      await refreshTokens();
      await refreshRounds();
      await Promise.race([refreshMainnet(), new Promise((r) => setTimeout(r, MAINNET_WAIT))]);
      derive();
      saveIndex();
    } catch (e) {
      console.error(
        'refresh error',
        String(e.shortMessage || e.message)
          .split('\n')[0]
          .slice(0, 200),
      );
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// The first index after a start can take a few minutes (without the cache): requests then get an answer that says so instead of hanging.
const ready = () => Promise.race([refresh(), new Promise((r) => setTimeout(r, idx.updatedAt ? 20_000 : 1500))]);

// Sort orders come from the query string: only the names listed here count, never inherited ones such as __proto__.
const pick = (sorts, name, fallback) => (Object.hasOwn(sorts, name ?? '') ? sorts[name] : sorts[fallback]);

// ---------------------------------------------------------------- index cache

// What has been read from the chain so far, saved every few minutes, so a restart reads only the blocks since then
// instead of everything from START_BLOCK. Only a cache: delete the file and the index is built again.
const CACHE = new URL('index-cache.json', STATE_DIR);
const CACHE_EVERY = Number(process.env.CACHE_EVERY_MS || 120_000);
const cacheId = [2, lc(MARKET || ''), lc(PRICEBOOK || ''), String(START_BLOCK)].join(':'); // 2: the format
const pack = (k, v) =>
  typeof v === 'bigint'
    ? { $big: String(v) }
    : v instanceof Map
      ? { $map: [...v] }
      : v instanceof Set
        ? { $set: [...v] }
        : v;
const unpack = (k, v) =>
  v?.$big !== undefined ? BigInt(v.$big) : v?.$map ? new Map(v.$map) : v?.$set ? new Set(v.$set) : v;
const complete = (v) => !!(v?.symbol && v.name && v.quoteSymbol && v.quoteSymbol !== '?');
const CACHED = [
  'calls',
  'buyers',
  'refunded',
  'names',
  'cursor',
  'aclCursor',
  'txs',
  'access',
  'publicAt',
  'pushes',
  'delegations',
];
let savedAt = Date.now();
function saveIndex(force = false) {
  if (!idx.updatedAt || (!force && Date.now() - savedAt < CACHE_EVERY)) return;
  savedAt = Date.now();
  const index = Object.fromEntries(CACHED.map((k) => [k, idx[k]]));
  const tokens = [...mainnetCache]
    .filter(([t, e]) => complete(e.value) && idx.tokens.has(t))
    .map(([t, e]) => [t, e.value]);
  try {
    saveState(CACHE, { id: cacheId, data: JSON.stringify({ index, seenLogs, tokens }, pack) });
  } catch (e) {
    console.error('index cache not saved', String(e.message).slice(0, 200));
  }
}
function loadIndex() {
  const file = loadState(CACHE, (s) => typeof s.id === 'string' && typeof s.data === 'string');
  if (!file || file.id !== cacheId) return;
  const { index, seenLogs: seen, tokens } = JSON.parse(file.data, unpack);
  for (const k of CACHED) idx[k] = index[k];
  for (const x of seen) seenLogs.add(x);
  // Known names until mainnet answers; read again right away (at: 0).
  for (const [t, value] of tokens) {
    mainnetCache.set(t, { at: 0, value, notToken: null });
    idx.tokens.set(t, describe(tokenInfo(getAddress(t)), value));
  }
  console.log('index cache: from block', String(idx.cursor));
}

// ---------------------------------------------------------------- queries

const callerSummary = (addr) =>
  idx.callers.find((c) => lc(c.address) === lc(addr)) || {
    address: addr,
    name: nameOf(addr),
    posted: 0,
    right: 0,
    wrong: 0,
    settled: 0,
    lb: null,
    hitRate: null,
    rank: null,
    skill: 0,
    chance: 0,
    moved: 0,
  };

function present(c, viewer) {
  const s = callerSummary(c.caller);
  const t = idx.tokens.get(lc(c.token)) || {};
  const out = {
    ...c,
    asset: t.symbol || c.asset,
    quoteSymbol: t.quoteSymbol || c.quoteSymbol,
    fourMeme: t.fourMeme ?? null,
    tokenName: t.name || '',
    graduated: !!t.graduated,
    source: t.source || null, // "classic" or "openfour"
    priceNow: t.price ?? null,
    priceAt: t.updatedAt || null,
    coinFlip: FINAL.has(c.status) ? coinFlip(c) : null,
    callerName: s.name,
    callerRecord: {
      right: s.right,
      wrong: s.wrong,
      settled: s.settled,
      lb: s.lb,
      rank: s.rank,
      skill: s.skill,
      chance: s.chance,
      moved: s.moved,
      avgMoveBps: s.avgMoveBps,
    },
  };
  if (c.status === 'Open') {
    Object.assign(out, livePath(c));
    // Anyone who may read a ciphertext can also make it public in Zama's access list: then the call has nothing to sell.
    const open = [c.handles.up, c.handles.moveBps].filter((h) => idx.publicAt.has(lc(h))).length;
    if (open) out.madePublic = open === 2 ? 'all' : 'part';
  }
  if (viewer) {
    out.paid = idx.buyers.get(c.id)?.has(viewer) || false;
    out.refundSent = idx.refunded.has(`${c.id}:${viewer}`);
  }
  return out;
}

function queryCalls(p) {
  const now = Date.now() / 1000;
  const viewer = isAddress(p.get('viewer') || '') ? lc(p.get('viewer')) : null;
  const status = p.get('status') || 'open';
  const token = p.get('token');
  const caller = p.get('caller');
  const mine = isAddress(p.get('mine') || '') ? lc(p.get('mine')) : null;
  const q = (p.get('q') || '').trim().toLowerCase();
  let list = [...idx.calls.values()];
  const live = (c) => c.status === 'Open' && c.expiry > now;
  if (status === 'open') list = list.filter(live);
  else if (status === 'ended') list = list.filter((c) => !live(c));
  if (token && isAddress(token)) list = list.filter((c) => lc(c.token) === lc(token));
  if (caller && isAddress(caller)) list = list.filter((c) => lc(c.caller) === lc(caller));
  if (mine) list = list.filter((c) => lc(c.caller) === mine || idx.buyers.get(c.id)?.has(mine));
  if (q) {
    list = list.filter((c) => {
      const t = idx.tokens.get(lc(c.token)) || {};
      const name = nameOf(c.caller);
      return (
        lc(c.caller).startsWith(q) ||
        name.toLowerCase().includes(q) ||
        (t.symbol || '').toLowerCase().includes(q) ||
        (t.name || '').toLowerCase().includes(q) ||
        lc(c.token).startsWith(q)
      );
    });
  }
  const rankOf = (c) => callerSummary(c.caller).skill ?? 0;
  const sorts = {
    ending: (a, b) => (live(a) === live(b) ? (live(a) ? a.expiry - b.expiry : b.expiry - a.expiry) : live(a) ? -1 : 1),
    newest: (a, b) => b.postedAt - a.postedAt,
    best: (a, b) => rankOf(b) - rankOf(a) || a.expiry - b.expiry,
    cheapest: (a, b) => a.price - b.price || a.expiry - b.expiry,
    popular: (a, b) => b.buyers - a.buyers || a.expiry - b.expiry,
    recent: (a, b) => b.expiry - a.expiry,
  };
  list.sort(pick(sorts, p.get('sort'), 'ending'));
  const offset = Math.max(0, Number(p.get('offset')) || 0);
  const limit = Math.min(60, Math.max(1, Number(p.get('limit')) || 24));
  return { total: list.length, offset, items: list.slice(offset, offset + limit).map((c) => present(c, viewer)) };
}

function queryCallers(p) {
  const q = (p.get('q') || '').trim().toLowerCase();
  const min = Number(p.get('min')) || 0;
  let list = idx.callers.filter((c) => c.settled >= min);
  if (q) list = list.filter((c) => lc(c.address).startsWith(q) || c.name.toLowerCase().includes(q));
  const sorts = {
    rank: byRank,
    hit: (a, b) => (b.hitRate ?? -1) - (a.hitRate ?? -1) || b.settled - a.settled,
    bold: (a, b) => (b.avgMoveBps ?? -1) - (a.avgMoveBps ?? -1) || byRank(a, b),
    calls: (a, b) => b.posted - a.posted || byRank(a, b),
    earned: (a, b) => b.earned - a.earned || byRank(a, b),
    new: (a, b) => b.firstAt - a.firstAt,
  };
  list = [...list].sort(pick(sorts, p.get('sort'), 'rank'));
  const offset = Math.max(0, Number(p.get('offset')) || 0);
  const limit = Math.min(100, Math.max(1, Number(p.get('limit')) || 30));
  return { total: list.length, offset, items: list.slice(offset, offset + limit) };
}

function tokenList(p) {
  const q = (p.get('q') || '').trim().toLowerCase();
  let list = [...idx.tokens.values()].filter((t) => t.fourMeme && !unpriced.has(lc(t.token)));
  if (q)
    list = list.filter(
      (t) =>
        t.symbol.toLowerCase().includes(q) || (t.name || '').toLowerCase().includes(q) || lc(t.token).startsWith(q),
    );
  return list.sort((a, b) => (b.openCalls || 0) - (a.openCalls || 0) || a.symbol.localeCompare(b.symbol)).slice(0, 50);
}

// ---------------------------------------------------------------- link previews

// The page served for a shared link, with the meta that Telegram, X and LINE read. The app itself then opens the call.
function pageWithMeta(meta) {
  let page = readFileSync(join(DIST, 'index.html'), 'utf8');
  const tags = [
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', 'Sealed Calls'],
    ['property', 'og:title', meta.title],
    ['property', 'og:description', meta.description],
    ['property', 'og:url', meta.url],
    ['property', 'og:image', meta.image],
    ['property', 'og:image:width', '1200'],
    ['property', 'og:image:height', '630'],
    ['name', 'twitter:card', 'summary_large_image'],
    ['name', 'twitter:title', meta.title],
    ['name', 'twitter:description', meta.description],
    ['name', 'twitter:image', meta.image],
  ].map(([k, n, v]) => `<meta ${k}="${n}" content="${html(v)}">`);
  if (meta.title !== SITE_META.title)
    page = page.replace(/<title>[^<]*<\/title>/, () => `<title>${html(meta.title)} · Sealed Calls</title>`);
  page = page.replace(
    /<meta name="description" content="[^"]*">/,
    () => `<meta name="description" content="${html(meta.description)}">`,
  );
  return page.replace('</head>', () => `${tags.join('\n')}\n</head>`);
}
const SITE_META = {
  title: 'Sealed Calls · Four.meme calls you pay for only when they are right',
  description:
    'Encrypted memecoin calls for Four.meme tokens on BNB Chain, with Zama FHE. Unlock a call for a small BNB price; if it is not at its target when it ends, you get your BNB back automatically.',
  url: PUBLIC_URL + '/',
  image: PUBLIC_URL + '/og/site.png',
};

// A call shared seconds after posting may be newer than the index: read the chain once more before answering, so the
// first link preview (which Telegram and X keep) is the call's and not the site's.
// A number the contract has not reached yet is answered from its call count, read at most every 3 seconds.
let counted = { at: 0, count: null };
function callCount() {
  if (Date.now() - counted.at > 3000)
    counted = {
      at: Date.now(),
      count: client.readContract({ address: MARKET, abi, functionName: 'callCount' }).then(Number, () => 0),
    };
  return counted.count;
}
async function callNow(id) {
  if (!idx.calls.has(id) && !process.env.DEMO_FAKE && id < (await callCount())) await ready();
  return idx.calls.get(id);
}

// Preview images, cached by what they show. A changed status gives a new image URL, so shared links update.
const imageCache = new Map();
const previewKey = (c) =>
  [
    c.id,
    c.status,
    c.revealed ? 1 : 0,
    c.callerName,
    c.callerRecord?.right,
    c.callerRecord?.wrong,
    c.expiry > Date.now() / 1000 ? 1 : 0,
  ].join(':');
async function previewImage(key, make) {
  if (!imageCache.has(key)) {
    imageCache.set(
      key,
      make().catch((e) => (imageCache.delete(key), Promise.reject(e))),
    );
    if (imageCache.size > 300) imageCache.delete(imageCache.keys().next().value);
  }
  return imageCache.get(key);
}

// ---------------------------------------------------------------- http

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};
const HEADERS = {
  // Cross-origin isolation lets the FHE library use worker threads in the browser.
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
  // Only this site's own code runs, and no other site can put this one in a frame. The FHE library is WebAssembly in
  // worker threads started from blobs. Connections are open to any https address: Zama's relayer names the place of its
  // public keys at run time, and a wallet extension may use its own node.
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval' blob:",
    "worker-src 'self' blob:",
    "connect-src 'self' data: blob: https:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
};

function sendJson(req, res, status, body) {
  let data = Buffer.from(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  const headers = { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (data.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    data = gzipSync(data);
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(status, headers);
  res.end(data);
}

// ---------------------------------------------------------------- test-wallet faucet (testnet only)

// A visitor without a wallet can make one in the browser; this sends it a little test BNB, once per address, a few per
// IP a day and FAUCET_DAILY a day in all, from a wallet that only ever holds test BNB. Off when FAUCET_KEY_FILE is unset.
const FAUCET_AMOUNT = parseEther(process.env.FAUCET_AMOUNT || '0.005');
const FAUCET_DAILY = Number(process.env.FAUCET_DAILY || 30);
const FAUCET_PER_IP = Number(process.env.FAUCET_PER_IP || 3);
const FAUCET_HOURLY = Number(process.env.FAUCET_HOURLY || 12); // so that a burst cannot use up a whole day
const FAUCET_STATE = new URL('faucet-state.json', STATE_DIR);
let faucetAccount = null;
if (process.env.FAUCET_KEY_FILE) {
  const name = process.env.FAUCET_KEY_NAME || 'PRIVATE_KEY';
  const line = readFileSync(process.env.FAUCET_KEY_FILE, 'utf8')
    .split('\n')
    .find((l) => l.startsWith(name + '='));
  let k = line
    .slice(name.length + 1)
    .trim()
    .replace(/^["']|["']$/g, '');
  faucetAccount = privateKeyToAccount(k.startsWith('0x') ? k : '0x' + k);
}
const faucet = loadState(FAUCET_STATE, (s) => s.funded && typeof s.funded === 'object' && Array.isArray(s.log)) ?? {
  funded: {},
  log: [],
};
// Without the list of who was funded, the limits are gone too: only the faucet stops, the site runs on. It stays off,
// also after a restart, until the unreadable file kept by loadState is repaired or removed.
if (readdirSync(STATE_DIR).some((f) => f.startsWith('faucet-state.json.bad-'))) {
  faucetAccount = null;
  console.error('faucet off: its state file was unreadable, see web/faucet-state.json.bad-*');
}
let faucetQueue = Promise.resolve();
// The request is signed by the test wallet itself, so nobody can have someone else's address funded or tagged "trial".
const faucetMessage = (address) => `Sealed Calls test wallet ${address.toLowerCase()}`;
async function drip(address, signature, visitor) {
  const ip = visitorNet(visitor);
  if (!faucetAccount) return [503, 'Test wallets are not available right now.'];
  if (!isAddress(address, { strict: false })) return [400, 'Not an address.'];
  const to = getAddress(address.toLowerCase());
  const signed = await verifyMessage({ address: to, message: faucetMessage(to), signature }).catch(() => false);
  if (!signed) return [400, 'The request was not signed by this wallet.'];
  // One at a time: every check runs again inside the queue, so two requests for one address cannot both pass.
  const run = faucetQueue.then(async () => {
    if (faucet.funded[lc(to)]) return [409, 'This test wallet has had its test BNB already.'];
    const day = Date.now() - 86_400_000;
    faucet.log = faucet.log.filter(([t]) => t > day);
    if (faucet.log.length >= FAUCET_DAILY)
      return [429, "Today's test BNB for trial wallets is used up. Try again tomorrow."];
    if (faucet.log.filter(([t]) => t > Date.now() - 3_600_000).length >= FAUCET_HOURLY)
      return [429, 'Many test wallets were made in the last hour. Try again in an hour.'];
    if (faucet.log.filter(([, who]) => who === ip).length >= FAUCET_PER_IP)
      return [429, 'This network has made enough test wallets today.'];
    if ((await client.getBalance({ address: to })) >= parseEther('0.003'))
      return [409, 'This wallet already has test BNB.'];
    if ((await client.getBalance({ address: faucetAccount.address })) < FAUCET_AMOUNT + parseEther('0.0002'))
      return [503, 'Test wallets have run out of test BNB for now. Use a browser wallet, or try again later.'];
    const reported = await client.getGasPrice().catch(() => 0n);
    const fee = reported > 100_000_000n ? reported : 100_000_000n; // 0.1 gwei floor, as everywhere
    const nonce = await client.getTransactionCount({ address: faucetAccount.address, blockTag: 'pending' });
    const serializedTransaction = await faucetAccount.signTransaction({
      type: 'eip1559',
      chainId: bscTestnet.id,
      to,
      value: FAUCET_AMOUNT,
      gas: 21_000n,
      nonce,
      maxFeePerGas: fee * 2n,
      maxPriorityFeePerGas: fee,
    });
    const hash = keccak256(serializedTransaction);
    // Counted before it is sent: when the node's answer gets lost, the coins may be on their way all the same.
    const entry = [Date.now(), ip];
    faucet.funded[lc(to)] = Date.now();
    faucet.log.push(entry);
    saveState(FAUCET_STATE, faucet);
    try {
      await client.sendRawTransaction({ serializedTransaction });
    } catch (e) {
      const unclear = e.walk?.((x) => x instanceof HttpRequestError || x instanceof TimeoutError);
      if (!unclear && !/already known|known transaction/i.test(`${e.details} ${e.message}`)) {
        delete faucet.funded[lc(to)]; // refused: nothing was sent
        faucet.log = faucet.log.filter((x) => x !== entry);
        saveState(FAUCET_STATE, faucet);
        throw e;
      }
    }
    return [200, null, hash];
  });
  faucetQueue = run.catch(() => {});
  try {
    return await run;
  } catch (e) {
    console.error(
      'faucet error',
      String(e.shortMessage || e.message)
        .split('\n')[0]
        .slice(0, 160),
    );
    return [503, 'The test-BNB faucet could not send right now. Try again in a minute.'];
  }
}
// Networks that asked for test BNB are kept for a day, for the limits above, and then deleted.
setInterval(() => {
  const kept = faucet.log.filter(([t]) => t > Date.now() - 86_400_000);
  if (kept.length === faucet.log.length) return;
  faucet.log = kept;
  try {
    saveState(FAUCET_STATE, faucet);
  } catch (e) {
    console.error('faucet list not saved', String(e.message).slice(0, 200));
  }
}, 3_600_000).unref();

const readBody = (req) =>
  new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b.length < 2048 ? (b += c) : req.destroy()));
    req.on('end', () => resolve(b));
  });

const visitorIp = (req) => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');

const NOT_FOUND = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not found · Sealed Calls</title>
<body style="margin:15vh auto;max-width:30em;padding:0 20px;background:#1b1917;color:#ece6dc;font:17px/1.6 system-ui,sans-serif"><h1 style="font-size:24px">There is no page at this address.</h1><p><a style="color:#e0b45c" href="/">See the open calls</a></p></body></html>`;

async function handle(req, res) {
  let url, pathname;
  try {
    url = new URL(req.url, 'http://x');
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, HEADERS);
    return res.end('bad request');
  }
  // Cloudflare says how the visitor came; behind it everything is http.
  if (req.headers['x-forwarded-proto'] === 'http' && !url.pathname.startsWith('/api/')) {
    res.writeHead(301, { ...HEADERS, Location: PUBLIC_URL + url.pathname + url.search });
    return res.end();
  }
  if (url.pathname === '/api/faucet' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse(await readBody(req)) || {};
    } catch {}
    const ip = visitorIp(req);
    const [status, error, hash] = await drip(String(body.address || ''), String(body.signature || ''), ip);
    return sendJson(req, res, status, error ? { error } : { ok: true, hash, amount: Number(FAUCET_AMOUNT) / 1e18 });
  }
  if (url.pathname.startsWith('/api/')) {
    if (!idx.updatedAt && !process.env.DEMO_FAKE) await ready();
    if (!idx.updatedAt)
      return sendJson(req, res, 503, {
        error:
          'The site has just restarted and is reading BNB Chain testnet. This page fills in by itself, usually within a minute.',
      });
    const base = {
      market: MARKET,
      priceBook: PRICEBOOK,
      demoAccounts: DEMO_ACCOUNTS,
      trialAccounts: Object.keys(faucet.funded),
      now: Math.floor(Date.now() / 1000),
      updatedAt: idx.updatedAt,
    };
    if (url.pathname === '/api/summary')
      return sendJson(req, res, 200, { ...base, totals: idx.totals, tokens: tokenList(new URLSearchParams()) });
    if (url.pathname === '/api/calls') return sendJson(req, res, 200, { ...base, ...queryCalls(url.searchParams) });
    if (url.pathname === '/api/callers') return sendJson(req, res, 200, { ...base, ...queryCallers(url.searchParams) });
    if (url.pathname === '/api/tokens') return sendJson(req, res, 200, { ...base, items: tokenList(url.searchParams) });
    let m = url.pathname.match(/^\/api\/caller\/(0x[0-9a-fA-F]{40})$/);
    if (m) return sendJson(req, res, 200, { ...base, caller: callerSummary(m[1]) });
    m = url.pathname.match(/^\/api\/call\/(\d{1,9})\/proof$/);
    if (m) {
      const c = await callNow(Number(m[1]));
      if (!c) return sendJson(req, res, 404, { ...base, error: 'No call with this number yet.' });
      return sendJson(req, res, 200, { ...base, proof: proofOf(c) });
    }
    m = url.pathname.match(/^\/api\/call\/(\d{1,9})$/);
    if (m) {
      const c = await callNow(Number(m[1]));
      const viewer = isAddress(url.searchParams.get('viewer') || '') ? lc(url.searchParams.get('viewer')) : null;
      return c
        ? sendJson(req, res, 200, { ...base, call: present(c, viewer) })
        : sendJson(req, res, 404, { ...base, error: 'No call with this number yet.' });
    }
    m = url.pathname.match(/^\/api\/token\/(0x[0-9a-fA-F]{40})$/);
    if (m) {
      // Any address: says whether the relay will price it (a Four.meme token on mainnet) and its live price.
      const token = m[1].toLowerCase(); // any letter case; viem rejects a mixed-case address with a wrong checksum
      const cached = freshToken(token) && (!mainnetCache.get(token).value || freshPrice(token));
      if (!cached && !process.env.DEMO_FAKE && !mayLookUp(visitorIp(req)))
        return sendJson(req, res, 429, { ...base, error: 'Too many token lookups right now. Try again in a minute.' });
      const found = process.env.DEMO_FAKE ? { value: null, notToken: null } : await mainnetToken(token);
      if (found.failed)
        return sendJson(req, res, 503, {
          ...base,
          error: 'Could not check this address on BNB Chain mainnet right now. Try again in a moment.',
        });
      const price = found.value ? await livePrice(token) : null;
      return sendJson(req, res, 200, {
        ...base,
        token: m[1],
        fourMeme: found.value && {
          ...found.value,
          symbol: visible(found.value.symbol),
          name: visible(found.value.name),
          quoteSymbol: visible(found.value.quoteSymbol),
        },
        notToken: found.notToken,
        price,
        unpriced: unpriced.get(token) ?? null,
        openCalls: idx.tokens.get(lc(m[1]))?.openCalls || 0,
      });
    }
    return sendJson(req, res, 404, { error: 'unknown endpoint' });
  }
  const share = url.pathname.match(/^\/c\/(\d{1,9})\/?$/);
  const og = url.pathname.match(/^\/og\/(\d{1,9}|site)\.png$/);
  if (share || og || url.pathname === '/' || url.pathname === '/index.html') {
    const id = (share || og)?.[1];
    // Before the first index is complete a call's name, record and result are unknown. Chat apps keep the first preview
    // they get, so say "come back later" (with the app itself as the page) rather than show a wrong one.
    if (id && id !== 'site' && !idx.updatedAt && !process.env.DEMO_FAKE) {
      res.writeHead(503, {
        ...HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'Retry-After': '180',
      });
      return res.end(og ? 'starting' : pageWithMeta(SITE_META));
    }
    const c = id && id !== 'site' ? await callNow(Number(id)) : null;
    if (og) {
      if (og[1] !== 'site' && !c) {
        res.writeHead(404, HEADERS);
        return res.end('not found');
      }
      try {
        const png = await (c
          ? previewImage(previewKey(present(c)), () => callImage(present(c)))
          : previewImage('site', siteImage));
        res.writeHead(200, {
          ...HEADERS,
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=300',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        });
        return res.end(png);
      } catch (e) {
        console.error('preview image error', String(e.message).slice(0, 200));
        res.writeHead(500, HEADERS);
        return res.end('preview failed');
      }
    }
    const meta = c
      ? {
          ...callMeta(present(c)),
          url: `${PUBLIC_URL}/c/${c.id}`,
          image: `${PUBLIC_URL}/og/${c.id}.png?v=${encodeURIComponent(previewKey(present(c)).split(':').slice(1).join('-'))}`,
        }
      : SITE_META;
    // no-transform keeps the CDN from adding its analytics script to the page: the site says it has none.
    res.writeHead(200, {
      ...HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    });
    return res.end(pageWithMeta(meta));
  }
  let path = normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  if (path === '/' || path === '') path = '/index.html';
  const file = join(DIST, path);
  if (!file.startsWith(DIST) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, {
      ...HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    });
    return res.end(NOT_FOUND);
  }
  const immutable = path.startsWith('/assets/');
  res.writeHead(200, {
    ...HEADERS,
    'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  res.end(readFileSync(file));
}

// One request must never stop the site: an unexpected error is logged and answered with a 500.
createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('request error', req.method, String(req.url).slice(0, 120), String(e?.message || e).slice(0, 200));
    if (!res.headersSent) res.writeHead(500, HEADERS);
    res.end();
  });
}).listen(PORT, '127.0.0.1', () =>
  console.log('sealed calls site on', PORT, 'market', MARKET, 'price book', PRICEBOOK),
);

// DEMO_FAKE=N fills the index with N synthetic calls instead of reading the chain, to check paging, sorting and search
// at a scale the testnet demo does not have. Never set it on the public site.
if (process.env.DEMO_FAKE) {
  const n = Number(process.env.DEMO_FAKE);
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const t0 = Math.floor(Date.now() / 1000);
  const syms = ['BLIQ', 'OPBNB', '太羊', 'RoboClaw', 'PEPE4', '吉祥羊', 'MOONCAT', 'BR'];
  syms.forEach((s, i) => {
    const token = `0x${(i + 1).toString(16).padStart(4, '0')}${'aa'.repeat(16)}4444`;
    idx.tokens.set(lc(token), {
      token,
      symbol: s,
      name: `${s} token`,
      quoteSymbol: i % 3 === 2 ? 'USDT' : 'BNB',
      graduated: i % 4 === 3,
      fourMeme: true,
      price: 1e-8 * (1 + i),
      updatedAt: t0,
    });
  });
  const feeds = [...idx.tokens.values()];
  const callers = Array.from(
    { length: Math.max(5, Math.round(n / 8)) },
    (_, i) => `0x${(i + 1).toString(16).padStart(4, '0')}${'ab'.repeat(18)}`,
  );
  const skill = callers.map(() => 0.2 + rnd() * 0.6);
  callers.forEach(
    (a, i) =>
      i % 3 !== 2 &&
      idx.names.set(lc(a), ['Moon', 'Candle', 'Whale', '月線', 'Kai', 'Lin', 'Delta', 'Sigma'][i % 8] + (i + 1)),
  );
  for (let i = 0; i < n; i++) {
    const k = Math.floor(rnd() ** 1.6 * callers.length);
    const t = feeds[i % feeds.length];
    const postedAt = t0 - Math.floor(rnd() * 20 * 86400);
    const expiry = postedAt + [3600, 6 * 3600, 86400, 3 * 86400][Math.floor(rnd() * 4)];
    const live = expiry > t0;
    const up = rnd() < 0.5;
    const moveBps = 500 + Math.floor(rnd() * 4000);
    const entry = t.price * (0.6 + rnd() * 0.8);
    const right = rnd() < skill[k];
    const sign = (up ? 1 : -1) * (right ? 1 : -1);
    const exit = live ? null : entry * (1 + sign * (moveBps / 10000) * (right ? 1.2 : rnd() * 0.9));
    const price = [0.002, 0.003, 0.005, 0.01][Math.floor(rnd() * 4)];
    idx.calls.set(i, {
      id: i,
      caller: callers[k],
      token: t.token,
      asset: t.symbol,
      quoteSymbol: t.quoteSymbol,
      postedAt,
      expiry,
      price,
      priceWei: String(BigInt(Math.round(price * 1e6)) * 10n ** 12n),
      bond: Math.max(price, 0.002),
      buyers: Math.floor(rnd() * 12),
      status: live ? 'Open' : rnd() < 0.03 ? 'Void' : right ? 'Right' : 'Wrong',
      entryPrice: entry,
      exitPrice: exit,
      entryRaw: String(BigInt(Math.round(entry * 1e18))),
      exitRaw: exit == null ? null : String(BigInt(Math.round(exit * 1e18))),
      revealed: live ? null : { up, moveBps },
      handles: { up: '0x' + '0'.repeat(64), moveBps: '0x' + '0'.repeat(64), right: '0x' + '0'.repeat(64) },
    });
  }
  derive();
  console.log('demo index:', n, 'calls,', callers.length, 'callers');
} else {
  try {
    loadIndex();
  } catch (e) {
    console.error('index cache not used', String(e.message).slice(0, 200));
  }
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => {
      saveIndex(true);
      process.exit(0);
    });
  await refresh();
  setInterval(refresh, 15_000);
}
