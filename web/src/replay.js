// "See it as": a replay of two settled testnet calls, so a visitor can check who sees what without a wallet.
// The data is a fixed copy of calls #4 and #5 (see /api/call/4/proof and /api/call/5/proof); every step links to its transaction.
import { EXPLORER } from './config.js';

const TOKEN = '币安股票';
const CALLS = [
  {
    id: 4,
    caller: 'moonwatch',
    up: true,
    cipher: '0x54f6bf9e…',
    result: '+5.2%',
    right: true,
    paid: '<strong class="up">Right</strong>: caller got 0.0018 plus the 0.002 bond',
    receipts: [
      [
        ['posted', '0x10258f7efe0c2cd94ca36169d4afaa41ab8674538cc262fcd12fcf48bfe470eb'],
        ['start price', '0x2726c23e5b3f8fc61266bb611019589aa1c1864617a7a4faf6a61a042681ce88'],
      ],
      [['payment and access', '0xdcb4c7f0ebaa8eba645552b8b98e8cb79eb4cfb4378ccb99d5dbdf13876ed2fa']],
      [
        ['end price', '0xbef7a6fb325277aac19e65cdbfbe4eef1c7679219677c8947aa4bf5a8c1d9eb1'],
        ['encrypted comparison', '0xa85eb7034c88e0b41678a55b4610f5ad2eee33b5c98d42985bcf265e3e4e2fe9'],
      ],
      [['verdict and payout', '0x036feaf349b4a25b0c5572f432e4ec5cbd8b77ea583d4111aa0ae4f8e1d4289c']],
    ],
  },
  {
    id: 5,
    caller: '月線哥',
    up: false,
    cipher: '0x9ba00062…',
    result: '+5.4%',
    right: false,
    paid: '<strong class="down">Wrong</strong>: buyer got 0.002 back, bond burned',
    receipts: [
      [
        ['posted', '0xac31a8ab37ee415cb749f2c6558076ee2f3d8a6f02b5282f6c907f53036835d0'],
        ['start price', '0xb78410eacb391368289655b0bd28df72a81ced953f859f5ab49b67ee86c6be0a'],
      ],
      [['payment and access', '0x5c6d465d0c326ef3745d2c4643387e11d87e882d8c98dd86fb7e3fe3a70d3ff6']],
      [
        ['end price', '0xaef4713a7309d9c27b712e5d13112612ffdf539592f4a465c19d3187f0da3013'],
        ['encrypted comparison', '0x23c020b276dc088586b0970941db1e85bdc2b63a60dd60d47d541c9ef847d539'],
      ],
      [
        ['verdict and burn', '0x1ea846a47c2d2a326d9bd106eee30152a497b335299e7f6b6fb537aa00d36564'],
        ['refund', '0xe4de5b987ceb0f4c8116b897a6920a6e314d2f85f1ae5180a478956dafe298c0'],
      ],
    ],
  },
];
const STEPS = ['Posted', 'Unlocked', 'Ended', 'Paid'];
const VIEWERS = [
  ['everyone', 'Everyone else'],
  ['buyer', 'Buyer'],
  ['caller', 'Caller'],
  ['server', "This site's server"],
];
const NOTES = {
  everyone: [
    'The token, the caller and the price are public. The direction and target are encrypted.',
    'Everyone sees that a buyer paid. The direction and target stay encrypted.',
  ],
  buyer: [
    'Not paid yet, so the buyer sees what everyone sees.',
    'Paying put the buyer on the access list in the same transaction, so that wallet can decrypt the call in its own browser.',
  ],
  caller: [
    'Each card as its own caller: they wrote it, so they can read it. They cannot read the other one.',
    'A sale changes nothing for the caller: they still read only their own call.',
  ],
  server: [
    "Encrypted in the caller's browser. The server only indexes the chain and is not on the access list.",
    'Still not on the access list. The server cannot decrypt the calls it lists.',
  ],
};
const PUBLIC_NOTES = [
  'The contract compared each call with the price without decrypting it. Then the call and its verdict were opened to everyone.',
  'The contract paid by its own verdict. Both calls stay public, so the wrong one cannot be deleted.',
];

const state = { step: 1, viewer: 'everyone' };

export const canRead = (viewer, step) => step >= 2 || viewer === 'caller' || (viewer === 'buyer' && step === 1);

function card(c) {
  const { step, viewer } = state;
  const open = canRead(viewer, step);
  const call = open
    ? `<div class="rp-call ${c.up ? 'up' : 'down'}"><b>${c.up ? '▲ Up' : '▼ Down'}</b><span>at least 1%</span></div>`
    : `<div class="rp-call locked"><b>🔒 Sealed</b><span>${c.cipher}</span></div>`;
  const status = [
    'For sale: 0.002 tBNB',
    'Running · 1 buyer paid 0.002',
    `<strong class="${c.right ? 'up' : 'down'}">${c.right ? 'Right' : 'Wrong'}</strong> · the token moved ${c.result}`,
    c.paid,
  ][step];
  const links = c.receipts[step]
    .map(([name, tx]) => `<a href="${EXPLORER}/tx/${tx}" target="_blank" rel="noopener">${name}</a>`)
    .join(' · ');
  return `<article class="rp-card"><header><b>${TOKEN}</b><span>${c.caller}</span></header>${call}<p>${status}</p><footer>${links}</footer></article>`;
}

function render(root) {
  const { step, viewer } = state;
  root
    .querySelectorAll('[data-rp-step]')
    .forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.rpStep === step)));
  root
    .querySelectorAll('[data-rp-viewer]')
    .forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.rpViewer === viewer)));
  root.querySelector('.rp-cards').innerHTML = CALLS.map(card).join('');
  root.querySelector('.rp-note').textContent = step >= 2 ? PUBLIC_NOTES[step - 2] : NOTES[viewer][step];
}

export function mountReplay(root) {
  root.innerHTML = `
    <h2>Replay of two settled testnet calls <span>(demo wallets)</span></h2>
    <div class="rp-steps" role="group" aria-label="Moment">${STEPS.map((s, i) => `<button type="button" data-rp-step="${i}">${s}</button>`).join('')}</div>
    <div class="rp-viewers" role="group" aria-label="See it as"><span>See it as</span>${VIEWERS.map(([k, name]) => `<button type="button" data-rp-viewer="${k}">${name}</button>`).join('')}</div>
    <div class="rp-cards"></div>
    <p class="rp-note" aria-live="polite"></p>`;
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.rpStep) state.step = +b.dataset.rpStep;
    if (b.dataset.rpViewer) state.viewer = b.dataset.rpViewer;
    render(root);
  });
  render(root);
}
