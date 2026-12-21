// Drives the real site in headless Chrome with an injected EIP-1193 wallet backed by a local test key.
// Usage:
//   node e2e/browser-e2e.cjs shot                                   screenshots, no wallet (desktop + phone)
//   node e2e/browser-e2e.cjs name   <keyfile> <NAME> <newName>
//   node e2e/browser-e2e.cjs post   <keyfile> <NAME> <token symbol or address> <up|down> <pct> <hours> <price>
//   node e2e/browser-e2e.cjs unlock <keyfile> <NAME> <callId>
//   node e2e/browser-e2e.cjs reveal <keyfile> <NAME> <callId>
//   node e2e/browser-e2e.cjs trade  <keyfile> <NAME> <callId>         (reads the estimate; never buys)
const fs = require("fs")
const path = require("path")
const puppeteer = require(process.env.PUPPETEER_PATH || "puppeteer")
const { createPublicClient, createWalletClient, http } = require("viem")
const { privateKeyToAccount } = require("viem/accounts")
const { bscTestnet } = require("viem/chains")

const T0 = Date.now()
const [mode, keyFile, keyName, ...rest] = process.argv.slice(2)
const SITE = process.env.SITE || "http://127.0.0.1:5931/"
const OUT = process.env.OUT || path.join(__dirname, "out")
fs.mkdirSync(OUT, { recursive: true })
const RPC = "https://bsc-testnet.publicnode.com"

function typedFromJson(d) {
  // eth_signTypedData_v4 carries numbers as JSON strings; a real wallet reads them as integers, so do the same.
  const { EIP712Domain, ...types } = d.types
  const toInt = (fields, obj) => {
    for (const f of fields || []) if (/^u?int\d*$/.test(f.type) && obj[f.name] != null) obj[f.name] = BigInt(obj[f.name])
  }
  const domain = { ...d.domain }
  toInt(EIP712Domain, domain)
  const message = { ...d.message }
  toInt(types[d.primaryType], message)
  return { domain, types, primaryType: d.primaryType, message }
}

function walletHandler() {
  const line = fs.readFileSync(keyFile, "utf8").split("\n").find((l) => l.startsWith(keyName + "="))
  let key = line.slice(keyName.length + 1).trim().replace(/^["']|["']$/g, "")
  if (!key.startsWith("0x")) key = "0x" + key
  const account = privateKeyToAccount(key)
  const rpc = createPublicClient({ chain: bscTestnet, transport: http(RPC) })
  const signer = createWalletClient({ account, chain: bscTestnet, transport: http(RPC) })
  const handle = async (method, params) => {
    // TIMING=1 prints when the page asks the wallet for something, to see where a step waits.
    if (process.env.TIMING && !/^eth_(call|chainId|accounts|blockNumber|getBalance|estimateGas|gasPrice|getTransactionReceipt|getBlockByNumber|getTransactionByHash|maxPriorityFeePerGas)$/.test(method)) console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s] wallet: ${method}`)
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
        // Like a wallet: use the fees the page suggests.
        const big = (v) => (v ? BigInt(v) : undefined)
        return signer.sendTransaction({ to: tx.to, data: tx.data, value: big(tx.value) ?? 0n, gas: big(tx.gas), maxFeePerGas: big(tx.maxFeePerGas), maxPriorityFeePerGas: big(tx.maxPriorityFeePerGas) })
      }
      case "eth_signTypedData_v4":
        return account.signTypedData(typedFromJson(typeof params[1] === "string" ? JSON.parse(params[1]) : params[1]))
      default:
        return rpc.request({ method, params })
    }
  }
  return { account, handle }
}

async function open(browser, viewport, wallet) {
  const page = await browser.newPage()
  await page.setViewport(viewport)
  const errors = []
  page.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 200)))
  page.on("pageerror", (e) => errors.push("pageerror " + String(e.message).slice(0, 200)))
  if (wallet) {
    await page.exposeFunction("__wallet", async (method, paramsJson) => {
      try {
        const r = await wallet.handle(method, JSON.parse(paramsJson))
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
  }
  return { page, errors }
}

const modalText = (page) => page.evaluate(() => (document.getElementById("modal").hidden ? "" : document.getElementById("modalBody").innerText))
const waitModal = (page, re, ms = 300000) =>
  page.waitForFunction((src) => !document.getElementById("modal").hidden && new RegExp(src).test(document.getElementById("modalBody").innerText), { timeout: ms, polling: 1000 }, re.source)

;(async () => {
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] })
  const t0 = Date.now()
  const stamp = Date.now()
  try {
    if (mode === "shot") {
      for (const [name, vp] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }]]) {
        for (const tab of ["calls", "callers", "post", "how"]) {
          const { page, errors } = await open(browser, vp, null)
          await page.goto(SITE + "#" + tab, { waitUntil: "networkidle0", timeout: 60000 })
          await new Promise((r) => setTimeout(r, 800))
          await page.screenshot({ path: `${OUT}/${name}-${tab}.png`, fullPage: true })
          if (errors.length) console.log(name, tab, "console errors:", errors)
          await page.close()
        }
      }
      console.log("screenshots in", OUT)
      return
    }
    const wallet = walletHandler()
    const { page, errors } = await open(browser, { width: 1280, height: 900 }, wallet)
    await page.goto(SITE, { waitUntil: "networkidle0", timeout: 60000 })
    await page.click("#walletBtn")
    // The wallet button offers the browser wallet or a test wallet; this test uses the injected browser wallet.
    await page.waitForSelector("#useBrowser", { timeout: 30000 })
    await page.$eval("#useBrowser", (e) => e.click())
    await page.waitForFunction(() => !document.getElementById("walletBtn").classList.contains("disconnected"), { timeout: 30000 })
    let ok = false
    try {
      if (mode === "name") {
        await page.click("#walletBtn")
        await page.waitForSelector("#nameBtn")
        await page.click("#nameBtn")
        await page.waitForSelector("#nameInput")
        await page.click("#nameInput", { clickCount: 3 })
        await page.type("#nameInput", rest[0])
        await page.waitForFunction(() => /Available|already/.test(document.getElementById("nameMsg").innerText), { timeout: 20000 })
        await page.click("#nameSave")
        await Promise.race([waitModal(page, /Saved/), waitModal(page, /refused|failed|already|cancel/i)])
      } else if (mode === "post") {
        const [asset, dir, pct, hours, price] = rest
        await page.goto(SITE + "#post", { waitUntil: "networkidle0" })
        await page.type("#fTokenSearch", asset)
        // Wait until the results show this token (by symbol, or by address when one was pasted), so a stale list is
        // never clicked.
        const pick = (a) => [...document.querySelectorAll(".token-opt")].find((o) => o.querySelector("b").textContent === a || (o.dataset.token || "").toLowerCase() === a.toLowerCase())
        await page.waitForFunction((src, a) => !!new Function(`return ${src}`)()(a), { timeout: 20000 }, pick.toString(), asset)
        await page.evaluate((src, a) => new Function(`return ${src}`)()(a).click(), pick.toString(), asset)
        await page.waitForSelector(".picked", { timeout: 10000 })
        await page.click(`[data-dir="${dir}"]`)
        await page.click(`[data-h="${hours}"]`)
        for (const [id, v] of [["#fMove", pct], ["#fPrice", price]]) {
          await page.click(id, { clickCount: 3 })
          await page.type(id, v)
        }
        await page.screenshot({ path: `${OUT}/post-form-${stamp}.png`, fullPage: true })
        await page.click("#postBtn")
        await Promise.race([waitModal(page, /Posted\./), page.waitForSelector("#psMsg.bad", { timeout: 300000 })])
        if (await page.$("#shareMine")) {
          // The share window right after posting: a link to the new call and the share buttons.
          await page.click("#shareMine")
          await page.waitForSelector("#shareUrl", { timeout: 10000 })
          console.log("share link:", await page.$eval("#shareUrl", (i) => i.value))
          await page.waitForFunction(() => document.getElementById("shareImg")?.complete && document.getElementById("shareImg").naturalWidth > 0, { timeout: 30000 }).catch(() => console.log("preview image did not load"))
          await page.screenshot({ path: `${OUT}/post-share-${stamp}.png` })
        }
      } else if (mode === "unlock") {
        const [id] = rest
        await page.evaluate(() => document.querySelector('[data-status="all"]').click())
        await page.waitForSelector(`[data-unlock="${id}"]`, { timeout: 30000 })
        await page.click(`[data-unlock="${id}"]`)
        await page.waitForSelector("#payBtn")
        await page.screenshot({ path: `${OUT}/unlock-confirm-${stamp}.png` })
        await page.click("#payBtn")
        await Promise.race([waitModal(page, /AT LEAST/), page.waitForSelector("#psMsg.bad", { timeout: 300000 })])
      } else if (mode === "trade") {
        // Opens the trade window after decrypting, reads the mainnet estimate, and never presses Buy (real BNB).
        const [id] = rest
        await page.evaluate(() => document.querySelector('[data-status="all"]').click())
        await page.waitForSelector(`[data-reveal="${id}"]`, { timeout: 30000 })
        await page.click(`[data-reveal="${id}"]`)
        await page.waitForSelector("#followTrade", { timeout: 300000 })
        await page.click("#followTrade")
        await page.waitForFunction(() => /≈|Could not|trade it on four.meme|short selling/i.test(document.getElementById("modalBody").innerText), { timeout: 60000 })
        await page.screenshot({ path: `${OUT}/trade-${id}-${stamp}.png` })
      } else if (mode === "reveal") {
        const [id] = rest
        await page.evaluate(() => document.querySelector('[data-status="all"]').click())
        await page.waitForSelector(`[data-reveal="${id}"]`, { timeout: 30000 })
        if (process.env.WAIT) await new Promise((r) => setTimeout(r, Number(process.env.WAIT))) // like a person looking around first
        await page.click(`[data-reveal="${id}"]`)
        if (process.env.TIMING) {
          // Print each step as it becomes the active one.
          let last = ""
          const timer = setInterval(async () => {
            const cur = await page.evaluate(() => document.querySelector(".progress li.on, .progress li.active, .progress li.now")?.innerText.split("\n")[0] || "").catch(() => "")
            if (cur && cur !== last) console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s] step: ${(last = cur)}`)
          }, 200)
          await Promise.race([waitModal(page, /AT LEAST/), page.waitForSelector("#psMsg.bad", { timeout: 300000 })]).finally(() => clearInterval(timer))
          console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s] decrypted`)
        } else await Promise.race([waitModal(page, /AT LEAST/), page.waitForSelector("#psMsg.bad", { timeout: 300000 })])
      }
      ok = true
    } catch (e) {
      console.log("wait failed:", String(e.message).slice(0, 160))
    }
    await page.screenshot({ path: `${OUT}/${mode}-${stamp}.png`, fullPage: false })
    console.log(JSON.stringify({ mode, address: wallet.account.address, seconds: Math.round((Date.now() - t0) / 1000), ok }))
    console.log((await modalText(page)).slice(0, 900))
    if (errors.length) console.log("console errors:", errors.slice(0, 8))
  } finally {
    await browser.close()
  }
})()
