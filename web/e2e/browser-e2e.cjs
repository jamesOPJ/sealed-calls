// Drives the real site in headless Chrome with an injected EIP-1193 wallet backed by a local test key.
// Usage: node e2e/browser-e2e.cjs post <keyfile> <NAME> <asset> <up|down> <pct> <hours> <price>
//        node e2e/browser-e2e.cjs buy  <keyfile> <NAME> <callId>
const fs = require("fs")
const puppeteer = require(process.env.PUPPETEER_PATH || "puppeteer")
const { createPublicClient, createWalletClient, http } = require("viem")
const { privateKeyToAccount } = require("viem/accounts")
const { bscTestnet } = require("viem/chains")

const [mode, keyFile, keyName, ...rest] = process.argv.slice(2)
const SITE = process.env.SITE || "http://127.0.0.1:5058/"
const OUT = process.env.OUT || require("path").join(__dirname, "out")
fs.mkdirSync(OUT, { recursive: true })
const line = fs.readFileSync(keyFile, "utf8").split("\n").find((l) => l.startsWith(keyName + "="))
let key = line.slice(keyName.length + 1).trim().replace(/^["']|["']$/g, "")
if (!key.startsWith("0x")) key = "0x" + key
const account = privateKeyToAccount(key)
key = null
const rpc = createPublicClient({ chain: bscTestnet, transport: http("https://bsc-testnet.publicnode.com") })
const signer = createWalletClient({ account, chain: bscTestnet, transport: http("https://bsc-testnet.publicnode.com") })

function typedFromJson(d) {
  // eth_signTypedData_v4 carries numbers as JSON strings; a real wallet reads them as integers, so do the same.
  const { EIP712Domain, ...types } = d.types
  const toInt = (fields, obj) => { for (const f of fields || []) if (/^u?int\d*$/.test(f.type) && obj[f.name] != null) obj[f.name] = BigInt(obj[f.name]) }
  const domain = { ...d.domain }
  toInt(EIP712Domain, domain)
  const message = { ...d.message }
  toInt(types[d.primaryType], message)
  return { domain, types, primaryType: d.primaryType, message }
}

async function handle(method, params) {
  switch (method) {
    case "eth_requestAccounts":
    case "eth_accounts":
      return [account.address]
    case "eth_chainId":
      return "0x61"
    case "wallet_switchEthereumChain":
    case "wallet_addEthereumChain":
      return null
    case "eth_sendTransaction": {
      const tx = params[0]
      return signer.sendTransaction({ to: tx.to, data: tx.data, value: tx.value ? BigInt(tx.value) : 0n, gas: tx.gas ? BigInt(tx.gas) : undefined })
    }
    case "eth_signTypedData_v4": {
      return account.signTypedData(typedFromJson(typeof params[1] === "string" ? JSON.parse(params[1]) : params[1]))
    }
    default:
      return rpc.request({ method, params })
  }
}

;(async () => {
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] })
  const page = await browser.newPage()
  await page.setViewport({ width: 1200, height: 900 })
  const consoleErrors = []
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text().slice(0, 200)))
  page.on("pageerror", (e) => consoleErrors.push("pageerror " + String(e.message).slice(0, 200)))
  await page.exposeFunction("__wallet", async (method, paramsJson) => {
    try {
      const r = await handle(method, JSON.parse(paramsJson))
      return JSON.stringify({ result: r }, (_, v) => (typeof v === "bigint" ? "0x" + v.toString(16) : v))
    } catch (e) {
      return JSON.stringify({ error: { message: String(e.shortMessage || e.message).split("\n")[0], code: e.code ?? -32000 } })
    }
  })
  await page.evaluateOnNewDocument(() => {
    window.ethereum = {
      isMetaMask: true,
      request: ({ method, params }) =>
        window.__wallet(method, JSON.stringify(params ?? [])).then((s) => {
          const r = JSON.parse(s)
          if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code })
          return r.result
        }),
      on: () => {},
      removeListener: () => {}
    }
  })
  await page.goto(SITE, { waitUntil: "networkidle0", timeout: 60000 })
  const isolated = await page.evaluate(() => window.crossOriginIsolated)
  await page.click("#connect")
  await page.waitForFunction(() => !document.getElementById("postBtn").disabled, { timeout: 30000 })
  const waitLog = (re, ms) =>
    page.waitForFunction((src) => new RegExp(src).test(document.getElementById("log").innerText), { timeout: ms, polling: 1000 }, re.source)
  const t0 = Date.now()
  let ok = false
  try {
    if (mode === "post") {
      const [asset, dir, pct, hours, price] = rest
      await page.select("#fAsset", await page.evaluate((n) => [...document.querySelectorAll("#fAsset option")].find((o) => o.textContent === n).value, asset))
      await page.click(dir === "down" ? "#fDown" : "#fUp")
      for (const [id, v] of [["#fMove", pct], ["#fPrice", price]]) {
        await page.click(id, { clickCount: 3 })
        await page.type(id, v)
      }
      await page.select("#fHours", hours)
      await page.click("#postBtn")
      await Promise.race([waitLog(/Post the call: done/, 300000), waitLog(/refused|reverted|rror/, 300000)])
    } else if (mode === "buy") {
      const [id] = rest
      await page.waitForSelector(`[data-buy="${id}"]:not([disabled])`, { timeout: 30000 })
      await page.click(`[data-buy="${id}"]`)
      await Promise.race([waitLog(new RegExp(`Call #${id}: (up|down) at least`), 300000), waitLog(/refused|reverted|rror/, 300000)])
    } else if (mode === "reveal") {
      const [id] = rest
      await page.waitForSelector(`[data-reveal="${id}"]`, { timeout: 30000 })
      await page.click(`[data-reveal="${id}"]`)
      await Promise.race([waitLog(new RegExp(`Call #${id}: (up|down) at least`), 300000), waitLog(/refused|reverted|rror/, 300000)])
    }
    ok = true
  } catch (e) {
    console.log("wait failed:", String(e.message).slice(0, 120))
  }
  const log = await page.evaluate(() => document.getElementById("log").innerText)
  await page.screenshot({ path: `${OUT}/${mode}-${Date.now()}.png`, fullPage: true })
  console.log(JSON.stringify({ mode, address: account.address, crossOriginIsolated: isolated, seconds: Math.round((Date.now() - t0) / 1000), ok }, null, 0))
  console.log(log)
  if (consoleErrors.length) console.log("console errors:", consoleErrors.slice(0, 8))
  await browser.close()
})()
