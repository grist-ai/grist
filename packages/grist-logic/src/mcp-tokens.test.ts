import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { listMcpAudit } from "./mcp-audit.js"
import {
  callerForToken,
  endRunToken,
  listRunTokens,
  mintRunToken,
  mcpTokensPath,
  runTokenState,
  verifyRunToken,
} from "./mcp-tokens.js"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grist-mcp-tokens-"))
}

describe("run-scoped tokens (S-MCPG2, spec §4.4)", () => {
  test("mint returns the token once; only its hash rests on disk", () => {
    const dir = tempDir()
    const { token, record } = mintRunToken(dir, {
      scope: { container: "repo-x", conversationID: "conv_1", sessionID: "ses_1", actor: "codex-actor" },
    })
    expect(token).toMatch(/^grist_rt_[0-9a-f]{64}$/)
    expect(record.scope.container).toBe("repo-x")
    expect(record.scope.tools).toContain("memory_recall")
    expect(record.scope.tools).toContain("outcome_propose")
    expect(record.scope.tools).toContain("inbox_park")
    expect(record.expiresAt).toBeGreaterThan(record.createdAt)
    const onDisk = fs.readFileSync(mcpTokensPath(dir), "utf8")
    expect(onDisk).not.toContain(token)
    expect(onDisk).toContain(record.hash)
    expect(listRunTokens(dir)).toHaveLength(1)
  })

  test("the git baseline is captured at mint time", () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, "dirty.txt"), "uncommitted")
    const { record } = mintRunToken(dir, { scope: { container: "repo-x" }, before: { files: { "a.txt": "h1" } } })
    expect(record.before.files["a.txt"]).toBe("h1")
    const second = mintRunToken(dir, { scope: { container: "repo-x" } })
    // Outside a git repo the snapshot is empty, never an error.
    expect(second.record.before.files).toEqual({})
  })

  test("verify accepts a live token and refuses malformed, unknown, expired and ended ones", () => {
    const dir = tempDir()
    const { token, record } = mintRunToken(dir, { scope: { container: "repo-x" }, ttlMs: 1000, now: 5000 })
    expect(verifyRunToken(dir, token, 5500)).toEqual({ record })
    expect(verifyRunToken(dir, "not-a-token", 5500)).toEqual({ reason: "malformed run token" })
    expect(verifyRunToken(dir, `grist_rt_${"0".repeat(64)}`, 5500)).toEqual({ reason: "unknown run token" })
    expect(verifyRunToken(dir, token, 6000)).toEqual({ reason: "run token expired" })
    expect(runTokenState(record, 5500)).toBe("live")
    expect(runTokenState(record, 6000)).toBe("expired")

    expect(endRunToken(dir, record.id, 5600)).toBe(true)
    expect(endRunToken(dir, record.id, 5700)).toBe(false)
    expect(verifyRunToken(dir, token, 5800)).toEqual({ reason: "run token ended with its run" })
    expect(callerForToken(dir, token, 5800)).toEqual({ kind: "refused", reason: "run token ended with its run" })
  })

  test("callerForToken yields the scoped caller for a live token", () => {
    const dir = tempDir()
    const { token, record } = mintRunToken(dir, {
      scope: { container: "repo-x", sessionID: "ses_9", tools: ["memory_recall"] },
    })
    const caller = callerForToken(dir, token)
    expect(caller.kind).toBe("token")
    if (caller.kind === "token") {
      expect(caller.tokenId).toBe(record.id)
      expect(caller.scope.container).toBe("repo-x")
      expect(caller.scope.tools).toEqual(["memory_recall"])
    }
  })

  test("mint and end land in the audit trail against the run", () => {
    const dir = tempDir()
    const { record } = mintRunToken(dir, {
      scope: { container: "repo-x", sessionID: "ses_1", actor: "codex-actor" },
    })
    endRunToken(dir, record.id)
    const rows = listMcpAudit(dir)
    const mint = rows.find((row) => row.tool === "token.mint")
    const end = rows.find((row) => row.tool === "token.end")
    expect(mint?.token_id).toBe(record.id)
    expect(mint?.run_id).toBe("ses_1")
    expect(mint?.actor).toBe("codex-actor")
    expect(end?.token_id).toBe(record.id)
    // The audit trail never carries the token value or an argument body.
    const raw = fs.readFileSync(path.join(dir, ".grist", "mcp-audit.jsonl"), "utf8")
    expect(raw).not.toContain("grist_rt_")
  })
})
