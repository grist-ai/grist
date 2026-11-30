import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { attestedPath, listAttested, recordAttested } from "./attested.js"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grist-attested-"))
}

describe("attested store (UNI spec §4.4)", () => {
  test("records round-trip, newest first, filtered by container", () => {
    const cwd = tempDir()
    const first = recordAttested({ cwd, content: "first report", container: "repo-a", actor: "ext-a", sessionID: "ses_1", now: 100 })
    recordAttested({ cwd, content: "other repo", container: "repo-b", actor: "ext-a", now: 200 })
    const third = recordAttested({ cwd, content: "second report", container: "repo-a", actor: "ext-b", now: 300 })

    expect(first.id).not.toBe(third.id)
    expect(attestedPath(cwd)).toBe(path.join(cwd, ".grist", "attested.json"))
    const listed = listAttested({ cwd, container: "repo-a" })
    expect(listed.map((record) => record.content)).toEqual(["second report", "first report"])
    expect(listed[0]).toMatchObject({ actor: "ext-b", createdAt: 300 })
    expect(listed[1]?.sessionID).toBe("ses_1")
  })

  test("a missing or corrupt file reads as empty, never throws", () => {
    const cwd = tempDir()
    expect(listAttested({ cwd, container: "repo-a" })).toEqual([])
    fs.mkdirSync(path.join(cwd, ".grist"), { recursive: true })
    fs.writeFileSync(attestedPath(cwd), "not json")
    expect(listAttested({ cwd, container: "repo-a" })).toEqual([])
  })
})
