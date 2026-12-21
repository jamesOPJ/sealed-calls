// Drives the test-wallet path in headless Chrome with no browser wallet at all, as a visitor without MetaMask would:
// make a test wallet, get test BNB from the site, unlock a call, check the trade window offers no mainnet buy, reload
// (the wallet and the read call come back), then stop using the test wallet.
// Usage: node e2e/trial-e2e.cjs <callId>        (SITE defaults to the test instance on 5931)
// It spends the site's test BNB (one faucet send) and pays the call's price in test BNB.
const fs = require("fs")
const path = require("path")
const puppeteer = require(process.env.PUPPETEER_PATH || "puppeteer")

const SITE = process.env.SITE || "http://127.0.0.1:5931/"
const OUT = process.env.OUT || path.join(__dirname, "out")
const callId = process.argv[2]
fs.mkdirSync(OUT, { recursive: true })
const T0 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a)
const fail = (m) => {
  console.log("FAIL:", m)
  process.exitCode = 1
}

;(async () => {
  // PROFILE keeps this browser's storage between runs, so a rerun uses the same test wallet instead of a new one.
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"], userDataDir: process.env.PROFILE || undefined })
  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 900 })
  page.on("pageerror", (e) => log("page error:", e.message))
  const text = (sel) => page.$eval(sel, (e) => e.innerText).catch(() => "")
  const shot = (name) => page.screenshot({ path: path.join(OUT, `trial-${name}.png`) })
  // Clicks in the page, like a person would, without depending on where the element sits on screen.
  const tap = async (sel) => {
    await page.waitForSelector(sel, { timeout: 60_000 })
    await page.$eval(sel, (e) => e.click())
  }

  await page.goto(SITE, { waitUntil: "domcontentloaded" })
  await page.waitForSelector("#callsGrid .call", { timeout: 90_000 })
  if (await page.evaluate(() => !!window.ethereum)) fail("this browser has a wallet; the test needs none")
  await new Promise((r) => setTimeout(r, 1500))
  const restored = /test/.test(await text("#walletBtn"))
  if (restored) log("the test wallet from a run before came back on load:", (await text("#walletBtn")).replace(/\s+/g, " "))
  else {
    if (await page.$eval("#trialHome", (e) => e.hidden)) fail("the home page does not offer a test wallet")
    await shot("1-home")

    // The wallet button opens the chooser; with no browser wallet it offers MetaMask and the test wallet.
    await tap("#walletBtn")
    await page.waitForSelector("#useTrial")
    const again = /again/.test(await text("#useTrial"))
    log("chooser:", (await text("#modalBody")).replace(/\s+/g, " ").slice(0, 200))
    await shot("2-chooser")
    await tap("#useTrial")
    if (again) {
      // The same test wallet as a run before: it connects without asking for test BNB again.
      await page.waitForFunction(() => /test/.test(document.querySelector("#walletBtn")?.innerText || ""), { timeout: 60_000 })
      log("reused the test wallet from the profile")
    } else {
      await page.waitForFunction(() => document.querySelector("#psAfter")?.innerText || document.querySelector("#psMsg")?.innerText, { timeout: 180_000 })
      const setup = await text("#modalBody")
      log("setup:", setup.replace(/\s+/g, " ").slice(0, 240))
      await shot("3-ready")
      if (!/Ready:/.test(setup)) return fail("the test wallet got no test BNB"), browser.close()
      await tap("#modalX")
    }
    const wallet = await text("#walletBtn")
    log("wallet button:", wallet.replace(/\s+/g, " "))
    if (!/test/.test(wallet)) fail("the wallet button does not say it is a test wallet")
    if (!(await page.$eval("#trialHome", (e) => e.hidden))) fail("the home link is still there with a wallet connected")
  }

  // Unlock the call: pay and decrypt, with no wallet pop-up.
  await page.goto(`${SITE}#call/${callId}`, { waitUntil: "domcontentloaded" })
  await page.waitForSelector(`[data-unlock="${callId}"], [data-reveal="${callId}"]`, { timeout: 60_000 })
  if (await page.$(`[data-unlock="${callId}"]`)) {
    await tap(`[data-unlock="${callId}"]`)
    await page.waitForSelector("#payBtn", { timeout: 30_000 })
    log("unlock window:", (await text("#modalBody")).replace(/\s+/g, " ").slice(0, 160))
    await tap("#payBtn")
  } else {
    log("this test wallet paid for the call in a run before: reading it again")
    await tap(`[data-reveal="${callId}"]`)
    await page.waitForSelector(".progress li", { timeout: 30_000 })
  }
  const steps = await page.$$eval(".progress li", (l) => l.map((e) => e.innerText.split("\n")[0]))
  log("steps:", steps.join(" | "))
  if (steps.some((s) => /in your wallet/.test(s))) fail("a step still says 'in your wallet'")
  await page.waitForFunction(() => document.querySelector("#psAfter .open-call") || document.querySelector("#psMsg")?.innerText, { timeout: 240_000 })
  const read = await text("#modalBody")
  await shot("4-read")
  const dir = (await text("#psAfter .open-call .dir")) || ""
  log("read:", dir || read.replace(/\s+/g, " ").slice(-200))
  if (!dir) return fail("the call was not decrypted"), browser.close()

  // The trade window: no mainnet buy from a test wallet.
  await tap("#followTrade")
  await page.waitForFunction(() => /Trade/.test(document.querySelector("#modalTitle")?.innerText || ""))
  const trade = await text("#modalBody")
  log("trade window:", trade.replace(/\s+/g, " ").slice(0, 200))
  await shot("5-trade")
  if (await page.$("#tBuy")) fail("the trade window offers a mainnet buy to a test wallet")

  // Reload: the test wallet and the read call come back.
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => /test/.test(document.querySelector("#walletBtn")?.innerText || ""), { timeout: 60_000 })
  await page.waitForSelector("#callView .call, #callView", { timeout: 60_000 })
  await new Promise((r) => setTimeout(r, 5000))
  const after = await text("#callView")
  log("after reload, wallet:", (await text("#walletBtn")).replace(/\s+/g, " "), "| card shows:", /UP AT LEAST|DOWN AT LEAST/.test(after) ? "the call" : "no call")
  await shot("6-reload")
  if (!/tBNB/.test(await text("#walletBtn"))) fail("after a reload the wallet button shows no balance")

  // Stop using it: back to "Connect wallet"; the chooser then offers the same test wallet again.
  await tap("#walletBtn")
  await page.waitForSelector("#stopTrial")
  log("account window:", (await text("#modalBody")).replace(/\s+/g, " ").slice(0, 220))
  await tap("#stopTrial")
  const btn = await text("#walletBtn")
  if (!/Connect wallet/.test(btn)) fail(`after stopping, the wallet button says "${btn}"`)
  await tap("#walletBtn")
  await page.waitForSelector("#useTrial")
  log("chooser again:", await text("#useTrial"))
  await browser.close()
  log(process.exitCode ? "FAILED" : "PASS")
})().catch((e) => {
  console.log("ERROR", e.message)
  process.exit(1)
})
