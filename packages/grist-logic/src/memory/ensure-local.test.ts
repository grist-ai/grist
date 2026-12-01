import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ensureSupermemoryLocal } from "./ensure-local"

const ENV_KEYS = ["SUPERMEMORY_BIN", "SUPERMEMORY_DATA_DIR", "GRIST_MEMORY_MANAGE"] as const

function stubDyingServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-ensure-local-"))
  const bin = path.join(dir, "supermemory-server")
  fs.writeFileSync(
    bin,
    [
      "#!/bin/sh",
      'echo run >> "$SUPERMEMORY_DATA_DIR/spawns.txt"',
      'echo "fatal during startup: No model provider API key configured." >&2',
      "exit 1",
    ].join("\n"),
    { mode: 0o755 },
  )
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const)
  process.env.SUPERMEMORY_BIN = bin
  process.env.SUPERMEMORY_DATA_DIR = dir
  delete process.env.GRIST_MEMORY_MANAGE
  return {
    dir,
    restore() {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    },
  }
}

describe("ensureSupermemoryLocal", () => {
  test("a server that exits during startup ends the boot at once, not at the readiness deadline", async () => {
    const stub = stubDyingServer()
    try {
      const started = Date.now()
      const result = await ensureSupermemoryLocal({ baseURL: "http://127.0.0.1:6799" })
      expect(result).toBeUndefined()
      // The pre-fix loop polled health for the full 90s deadline even
      // though the child had already exited with a fatal error.
      expect(Date.now() - started).toBeLessThan(20_000)

      // A failed boot is not retried by the next ask in the same
      // process: the dying binary is spawned once, not once per caller.
      const again = await ensureSupermemoryLocal({ baseURL: "http://127.0.0.1:6799" })
      expect(again).toBeUndefined()
      const spawns = fs.readFileSync(path.join(stub.dir, "spawns.txt"), "utf8").trim().split("\n")
      expect(spawns).toHaveLength(1)
    } finally {
      stub.restore()
    }
  })
})
