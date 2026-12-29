import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openIndex } from "../src/store"

test("opening the index waits for a process that has it locked", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tardigrade-test-")), "index.sqlite")
  openIndex(path).close()
  // like the last server on the index while it closes: nobody else gets in, not even to read
  const hold = `
    const db = new (require("bun:sqlite").Database)(process.env.INDEX)
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT; DELETE FROM meta WHERE key = 'x'")
    console.log("locked")
    setTimeout(() => db.close(), 300)`
  const other = Bun.spawn([process.execPath, "-e", hold], { env: { ...process.env, INDEX: path }, stdout: "pipe" })
  await other.stdout.getReader().read()
  const start = performance.now()
  openIndex(path).close()
  expect(performance.now() - start).toBeGreaterThan(50)
  expect(await other.exited).toBe(0)
})
