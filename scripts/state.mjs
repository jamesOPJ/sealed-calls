// Small JSON state files that survive a crash: written to a temporary file and renamed, so the file on disk is always a
// whole one. A file that still cannot be read is kept aside as <name>.bad-<time> for a look later.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// The state, or null when there is no file or it is not usable (valid: (state) => boolean).
export function loadState(url, valid) {
  const file = fileURLToPath(url)
  if (!existsSync(file)) return null
  try {
    const state = JSON.parse(readFileSync(file, "utf8"))
    if (state && typeof state === "object" && valid(state)) return state
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e // e.g. no permission: the file itself may be fine
  }
  const aside = `${file}.bad-${Date.now()}`
  renameSync(file, aside)
  console.error(new Date().toISOString(), "state file unreadable, kept as", aside)
  return null
}

export function saveState(url, state) {
  const file = fileURLToPath(url)
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 1))
  renameSync(`${file}.tmp`, file)
}
