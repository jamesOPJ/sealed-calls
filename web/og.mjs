// Link previews for shared calls: the page meta (title, description, image) that Telegram, X and LINE read, and the
// 1200x630 preview image. An open call's preview never shows its direction or target, only what is public anyway.
import { renderAsync } from "@resvg/resvg-js"
import { existsSync } from "node:fs"

const FONT_FILES = ["/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"].filter((f) => existsSync(f))
const FONT = "Noto Sans CJK TC"
const C = { bg: "#1b1917", card: "#25221f", line: "#3a352f", text: "#ece6dc", muted: "#a59c8f", gold: "#e0b45c", up: "#7fc48a", down: "#e07b6f" }

// Text that came from a token contract or a name can contain anything; keep printable characters only, and escape.
const clean = (s, max = 40) => [...String(s ?? "")].filter((ch) => ch.codePointAt(0) >= 0x20 && ch.codePointAt(0) !== 0x7f).slice(0, max).join("")
const xml = (s) => clean(s, 600).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
export const html = xml

// Prices of memecoins are tiny; show four significant digits without exponent notation.
export function plainPrice(p) {
  if (p == null || !isFinite(p)) return "?"
  if (p >= 1) return p.toLocaleString("en-US", { maximumFractionDigits: 4 })
  const digits = Math.max(4, -Math.floor(Math.log10(p)) + 3)
  return p.toFixed(Math.min(digits, 20)).replace(/0+$/, "").replace(/\.$/, "")
}
const bnb = (v) => `${Number(v.toFixed(6))} tBNB` // testnet BNB, as on the site
const pct = (bps) => `${Number((bps / 100).toFixed(2))}%`
const utc = (t) => new Date(t * 1000).toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) + " UTC"
const who = (c) => clean(c.callerName, 32) || `${c.caller.slice(0, 6)}…${c.caller.slice(-4)}`
const record = (r) => (r && r.settled ? `${r.right} right, ${r.wrong} wrong` : "no settled calls yet")
const change = (c) => (c.entryPrice && c.exitPrice ? ((c.exitPrice - c.entryPrice) / c.entryPrice) * 100 : null)
const signed = (x) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`

/** Title and description for the page meta of one call. */
export function callMeta(c) {
  const name = who(c)
  const asset = clean(c.asset, 32)
  const live = c.status === "Open" && c.expiry > Date.now() / 1000
  if (live || c.status === "Open" || c.status === "Settling") {
    return {
      title: `Sealed call on ${asset} by ${name}`,
      description: `Direction and target stay encrypted until it ends (${utc(c.expiry)}). Unlock for ${bnb(c.price)}; full refund if it misses. ${name}: ${record(c.callerRecord)}.`
    }
  }
  if (c.status === "Void") return { title: `${name}'s call on ${asset}: void`, description: "No price arrived in time, so everyone was refunded and the call does not count." }
  const r = c.revealed
  const move = change(c)
  const verdict = c.status === "Right" ? "right" : "wrong"
  return {
    title: `${name} called ${asset} ${r?.up ? "up" : "down"} at least ${r ? pct(r.moveBps) : "?"}: ${verdict}`,
    description: `Start ${plainPrice(c.entryPrice)}, end ${plainPrice(c.exitPrice)} ${clean(c.quoteSymbol, 8)}${move == null ? "" : ` (${signed(move)})`}. Judged on-chain on the encrypted call with Zama FHE, then published.`
  }
}

function lock(x, y, s, color) {
  // A padlock drawn with shapes (the fonts have no emoji).
  return `<g transform="translate(${x} ${y}) scale(${s})" fill="none" stroke="${color}" stroke-width="3.2" stroke-linecap="round">
    <path d="M7 14 V9 a7 7 0 0 1 14 0 V14"/><rect x="3" y="14" width="22" height="16" rx="3" fill="${color}" stroke="none"/></g>`
}

const render = async (svg) => (await renderAsync(svg, { font: { fontFiles: FONT_FILES, loadSystemFonts: FONT_FILES.length === 0, defaultFontFamily: FONT } })).asPng()

/** The 1200x630 preview image of the site, as PNG bytes. */
export function siteImage() {
  const t = (x, y, size, color, text, weight = 400) => `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${color}">${text}</text>`
  return render(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
    <rect width="1200" height="630" fill="${C.bg}"/>
    ${lock(96, 92, 1.6, C.gold)}${t(150, 132, 36, C.gold, "Sealed Calls", 700)}
    ${t(96, 270, 68, C.text, "Follow memecoin calls.", 700)}
    ${t(96, 356, 68, C.gold, "Pay only when they are right.", 700)}
    ${t(96, 446, 29, C.muted, "Calls on Four.meme tokens stay encrypted while they are for sale. If a call")}
    ${t(96, 488, 29, C.muted, "misses its target, every buyer gets their BNB back. Judged with Zama FHE.")}
    ${t(96, 572, 26, C.muted, "Four.meme · Zama FHE · BNB Chain")}
  </svg>`)
}

/** The 1200x630 preview image of one call, as PNG bytes. */
export function callImage(c) {
  const live = c.status === "Open" && c.expiry > Date.now() / 1000
  const asset = xml(clean(c.asset, 18))
  const quote = xml(clean(c.quoteSymbol, 8))
  const name = xml(who(c))
  const t = (x, y, size, color, text, weight = 400, anchor = "start") =>
    `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${color}" text-anchor="${anchor}">${text}</text>`
  let box
  if (live || c.status === "Open" || c.status === "Settling") {
    box = `${lock(96, 318, 2.2, C.gold)}
      ${t(180, 352, 46, C.text, "Direction and target: sealed", 700)}
      ${t(180, 400, 30, C.muted, live ? `Revealed when it ends, ${xml(utc(c.expiry))}` : "Ended. Result in a few minutes")}
      ${t(96, 492, 38, C.gold, `Unlock for ${xml(bnb(c.price))}`, 700)}
      ${t(96, 540, 28, C.muted, "Full refund if it is not at its target when it ends.")}`
  } else if (c.status === "Void") {
    box = `${t(96, 360, 52, C.muted, "Void", 700)}${t(96, 420, 30, C.muted, "No price in time: everyone refunded, it does not count.")}`
  } else {
    const r = c.revealed
    const up = !!r?.up
    const move = change(c)
    const right = c.status === "Right"
    box = `${t(96, 352, 50, up ? C.up : C.down, `${up ? "▲ UP" : "▼ DOWN"} at least ${r ? pct(r.moveBps) : "?"}`, 700)}
      ${t(96, 410, 30, C.muted, `Start ${xml(plainPrice(c.entryPrice))}  →  End ${xml(plainPrice(c.exitPrice))} ${quote}${move == null ? "" : `  (${signed(move)})`}`)}
      <rect x="96" y="452" width="${right ? 250 : 270}" height="92" rx="14" fill="${right ? C.up : C.down}"/>
      ${t(right ? 221 : 231, 516, 52, C.bg, right ? "RIGHT" : "WRONG", 700, "middle")}
      ${t(right ? 380 : 400, 494, 28, C.muted, "Judged on the encrypted call with Zama FHE,")}
      ${t(right ? 380 : 400, 532, 28, C.muted, "then published on-chain.")}`
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
    <rect width="1200" height="630" fill="${C.bg}"/>
    <rect x="48" y="40" width="1104" height="550" rx="28" fill="${C.card}" stroke="${C.line}" stroke-width="2"/>
    ${lock(96, 78, 1.3, C.gold)}${t(140, 112, 30, C.gold, "Sealed Calls", 700)}
    ${t(1104, 112, 26, C.muted, "Four.meme · Zama FHE · BNB Chain", 400, "end")}
    ${t(96, 214, 74, C.text, `${asset} <tspan fill="${C.muted}" font-size="40" font-weight="400">/ ${quote}</tspan>`, 700)}
    ${t(96, 268, 32, C.muted, `by <tspan fill="${C.text}" font-weight="700">${name}</tspan> · ${xml(record(c.callerRecord))}`)}
    <line x1="96" y1="296" x2="1104" y2="296" stroke="${C.line}" stroke-width="2"/>
    ${box}
  </svg>`
  return render(svg)
}
