// Do the tests catch what they claim? Removes one guard at a time from the contracts and runs the test suite.
// Every guard must make at least one test fail. Works on a copy in a temporary folder; the repo is never touched.
// Usage: node scripts/mutation-check.mjs [text]     (needs Node 22 and `npm install` done once)
//        With text, only the guards whose name contains it are checked.
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

const repo = new URL("..", import.meta.url).pathname
const MARKET = "contracts/SealedCalls.sol"
const BOOK = "contracts/feeds/PriceBook.sol"

// [file, guard, text to find (must occur exactly once), replacement]
// Not listed, because the language or another check already enforces them, so removing one changes nothing a test
// could see: "settle only after expiry" (an end round after expiry cannot exist earlier); "buy only open calls" (a call
// leaves Open only after expiry, and buying after expiry is refused); "no zero start or end price" (the price book
// refuses them); the price book's round bounds (Solidity's array bounds check); and nonReentrant (state is written
// before every payment, so it is a second lock).
const MUTATIONS = [
  [MARKET, "a token is required", "if (token == address(0)) revert NoToken();", ""],
  [MARKET, "1% floor under encryption", "FHE.max(FHE.fromExternal(moveBps, inputProof), MIN_MOVE_BPS)", "FHE.fromExternal(moveBps, inputProof)"],
  [MARKET, "end time within the allowed range", "if (expiry < block.timestamp + MIN_DURATION || expiry > block.timestamp + MAX_DURATION) revert BadExpiry();", ""],
  [MARKET, "a price is required", "if (price == 0) revert ZeroPrice();", ""],
  [MARKET, "exact bond", "if (msg.value != uint256(bond) + postFee) revert WrongAmount(uint256(bond) + postFee);", ""],
  [MARKET, "posting fee is charged", "msg.value != uint256(bond) + postFee)", "msg.value != uint256(bond))"],
  [MARKET, "exact price", "if (msg.value != c.price) revert WrongAmount(c.price);", ""],
  [MARKET, "one running call per asset", "if (block.timestamp < until) revert CallRunning(until);", ""],
  [MARKET, "no buying after expiry", "if (block.timestamp >= c.expiry) revert Expired();", ""],
  [MARKET, "no buying your own call", "if (msg.sender == c.caller) revert OwnCall();", ""],
  [MARKET, "one purchase per buyer", "if (hasBought[id][msg.sender]) revert AlreadyBought();", ""],
  [MARKET, "buyer can read the direction", "FHE.allow(c.up, msg.sender);\n        FHE.allow(c.moveBps, msg.sender);\n        emit Bought", "FHE.allow(c.moveBps, msg.sender);\n        emit Bought"],
  [MARKET, "buyer can read the move", "FHE.allow(c.moveBps, msg.sender);\n        emit Bought", "emit Bought"],
  [MARKET, "refund only wrong or void calls", "if (c.status != Status.Wrong && c.status != Status.Void) revert NothingToRefund();", ""],
  [MARKET, "refund only once", "if (!hasBought[id][buyer] || refunded[id][buyer]) revert NothingToRefund();", "if (!hasBought[id][buyer]) revert NothingToRefund();"],
  [MARKET, "first round after t: later than t", "if (updatedAt <= t) revert BadRound();", ""],
  [MARKET, "first round after t: previous at or before t", "if (prevAt > t) revert BadRound();", "prevAt;"],
  [MARKET, "stale start price voids", "entryAt > c.postedAt + MAX_ROUND_DELAY ||", ""],
  [MARKET, "start price must come before the end", "entryAt >= c.expiry ||", ""],
  [MARKET, "stale end price voids", "exitAt > c.expiry + MAX_ROUND_DELAY ||", ""],
  [MARKET, "settlement publishes the call", "FHE.makePubliclyDecryptable(c.up);\n        FHE.makePubliclyDecryptable(c.moveBps);\n\n        c.entryPrice", "c.entryPrice"],
  [MARKET, "a call settles once", "if (c.status != Status.Open) revert NotOpen();\n        if (block.timestamp <= c.expiry) revert NotExpired();", "if (block.timestamp <= c.expiry) revert NotExpired();"],
  [MARKET, "a call is finalized and paid once", "if (c.status != Status.Settling) revert NotSettling();", ""],
  [MARKET, "a call is voided once", "if (c.status != Status.Open) revert NotOpen();\n        if (block.timestamp <= uint256(c.expiry)", "if (block.timestamp <= uint256(c.expiry)"],
  [MARKET, "KMS signatures checked at finalize", "FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);\n        (bool isRight", "(bool isRight"],
  [MARKET, "finalize stores the published call", "_storeReveal(id, c, up, moveBps);\n\n        Record storage r", "up; moveBps;\n\n        Record storage r"],
  [MARKET, "right call pays the fee to the treasury", "_pay(treasury, platformCut + postFee);", "_pay(treasury, platformCut);"],
  [MARKET, "wrong call pays the fee to the treasury", "if (postFee > 0) _pay(treasury, postFee);", ""],
  [MARKET, "sold wrong call burns the bond", "c.buyers > 0 ? BURN_ADDRESS : c.caller", "c.caller"],
  [MARKET, "unsold wrong call returns the bond", "c.buyers > 0 ? BURN_ADDRESS : c.caller", "BURN_ADDRESS"],
  [MARKET, "void returns the fee", "_pay(c.caller, uint256(c.bond) + postFee);", "_pay(c.caller, c.bond);"],
  [MARKET, "KMS signatures checked at reveal", "FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);\n        (bool up, uint16", "(bool up, uint16"],
  [MARKET, "reveal only void calls", "if (c.status != Status.Void) revert NotVoid();", ""],
  [MARKET, "reveal only once", "if (c.revealed) revert AlreadyRevealed();", ""],
  [MARKET, "void call is opened", "function _void(uint256 id, Call storage c) private {\n        FHE.makePubliclyDecryptable(c.up);\n        FHE.makePubliclyDecryptable(c.moveBps);", "function _void(uint256 id, Call storage c) private {"],
  [MARKET, "no void while a price exists", "if (latestAt > c.expiry) revert PriceAvailable();", ""],
  [MARKET, "void only after the delay", "if (block.timestamp <= uint256(c.expiry) + MAX_ROUND_DELAY) revert NotExpired();", ""],
  [MARKET, "failed payment is held, not reverted", "if (!ok) {\n            owed[to] += amount;", "if (!ok) {\n            revert TransferFailed();"],
  [MARKET, "gas cap on payments", '{value: amount, gas: PAY_GAS}("")', '{value: amount}("")'],
  [MARKET, "withdraw empties the balance", "owed[msg.sender] = 0;", ""],
  [MARKET, "nothing owed, nothing withdrawn", "if (amount == 0) revert NothingOwed();", ""],
  [MARKET, "a failed withdraw keeps the amount", "if (!ok) revert TransferFailed();", ""],
  [MARKET, "name length", "if (b.length < MIN_NAME_BYTES || b.length > MAX_NAME_BYTES) revert BadName();", ""],
  [MARKET, "unique names", "if (holder != address(0) && holder != msg.sender) revert NameTaken();", ""],
  [MARKET, "rename frees the old name", "if (old.length != 0) delete nameOwner[_nameKey(old)];", ""],
  [MARKET, "name characters", "} else {\n                revert BadName();\n            }", "} else {\n                lower[i] = ch;\n            }"],
  [BOOK, "only the relayer pushes prices", "if (msg.sender != relayer) revert NotRelayer();", ""],
  [BOOK, "no zero prices", "if (answers[i] <= 0) revert BadAnswer();", ""],
  [BOOK, "one price per token", "if (tokens.length != answers.length) revert LengthMismatch();", ""],
  [BOOK, "rounds keep their mainnet block", "rounds.push(Round(answers[i], uint64(block.timestamp), sourceBlock));", "rounds.push(Round(answers[i], uint64(block.timestamp), 0));"],
  [BOOK, "no data reads as zeros", "if (n == 0) return (0, 0, 0, 0, 0);", ""]
]

const work = mkdtempSync(join(tmpdir(), "sealed-calls-mutation-"))
for (const p of ["contracts", "test", "hardhat.config.ts", "package.json", "tsconfig.json"]) cpSync(join(repo, p), join(work, p), { recursive: true })
symlinkSync(join(repo, "node_modules"), join(work, "node_modules"))
const run = () => spawnSync("npx", ["hardhat", "test", "test/SealedCalls.ts"], { cwd: work, encoding: "utf8", timeout: 900_000 })

const baseline = run()
if (baseline.status !== 0) {
  console.log("The unmodified tests fail; fix them first.\n" + (baseline.stdout + baseline.stderr).slice(-2000))
  process.exit(1)
}
let caught = 0
const missed = []
const selected = MUTATIONS.filter(([, guard]) => !process.argv[2] || guard.includes(process.argv[2]))
for (const [file, guard, find, replace] of selected) {
  const path = join(work, file)
  const original = readFileSync(path, "utf8")
  const n = original.split(find).length - 1
  if (n !== 1) {
    console.log(`?  ${guard}: text found ${n} times, check the mutation list`)
    missed.push(guard)
    continue
  }
  writeFileSync(path, original.replace(find, replace))
  const r = run()
  writeFileSync(path, original)
  const failing = [...(r.stdout + r.stderr).matchAll(/^\s+\d+\) (.+)$/gm)].map((m) => m[1].trim()).filter((t) => t !== "SealedCalls")
  if (r.status !== 0 && failing.length) {
    caught++
    console.log(`✔  ${guard}  →  ${failing[0].slice(0, 90)}`)
  } else {
    missed.push(guard)
    console.log(`✖  ${guard}  →  no test failed`)
  }
}
rmSync(work, { recursive: true, force: true })
console.log(`\n${caught} of ${selected.length} guards caught${missed.length ? `; missed: ${missed.join(", ")}` : ""}`)
process.exit(missed.length ? 1 : 0)
