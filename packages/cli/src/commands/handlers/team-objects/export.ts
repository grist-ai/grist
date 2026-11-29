import { EOL } from "node:os"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option } from "effect"
import {
  fetchTeamExport,
  loadInviteConfig,
  renderTeamExport,
  TEAM_EXPORT_FORMAT,
  type TeamExportKindFilter,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { formatTeamExportSummary, teamExportSummaryJson, type TeamExportSummary } from "./shared"

/**
 * `grist team-objects export` — the AMR export (filesystem spec
 * S-FS4c): read the caller's whole team filesystem from the gateway
 * (memory, every object kind with its superseded history, and the
 * unified audit trail) and render it as a deterministic, git-friendly
 * tree. Read-only end to end — nothing is pushed, queued, or written
 * back; the export is a review artifact. Sign-in is the only gate:
 * unlike publish/status this is an account-level read (like
 * `grist inbox list`), not a per-repo sync operation.
 *
 * The one safety rule: never write into a non-empty directory unless
 * it already holds a previous export (its manifest names the format)
 * or --force was passed.
 */
export default Runtime.handler(Commands.commands["team-objects"].commands.export, (input) =>
  Effect.promise(async () => {
    const json = input.format === "json"
    const fail = (message: string) => {
      process.exitCode = 1
      process.stdout.write((json ? JSON.stringify({ error: message }, null, 2) : `Cannot export: ${message}`) + EOL)
    }

    const config = loadInviteConfig()
    if (!config) return fail("not signed in to Grist — run: grist auth login --provider grist")

    const out = path.resolve(process.cwd(), Option.getOrUndefined(input.out) ?? "grist-export")
    if (fs.existsSync(out) && !input.force) {
      let entries: string[] = []
      try {
        entries = fs.readdirSync(out)
      } catch {
        return fail(`${out} exists but cannot be read`)
      }
      if (entries.length > 0) {
        let previous = false
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf-8")) as {
            format?: unknown
          }
          previous = manifest.format === TEAM_EXPORT_FORMAT
        } catch {
          previous = false
        }
        if (!previous) {
          return fail(`${out} is not empty and is not a previous export — pass --force to write into it anyway`)
        }
      }
    }

    const kind = Option.getOrUndefined(input.kind) as TeamExportKindFilter | undefined
    let fetched
    try {
      fetched = await fetchTeamExport(config, { ...(kind ? { kind } : {}) })
    } catch (error) {
      return fail(error instanceof Error ? error.message : "the gateway could not be read")
    }

    const { files, counts } = renderTeamExport(fetched, { exportedAt: Date.now() })
    for (const file of files) {
      const target = path.join(out, file.path)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, file.text)
    }

    const summary: TeamExportSummary = {
      out,
      files: files.length,
      counts,
      truncated: fetched.truncated ?? { memory: false, objects: {} },
      kind,
    }
    process.stdout.write(
      (json ? JSON.stringify(teamExportSummaryJson(summary), null, 2) : formatTeamExportSummary(summary)) + EOL,
    )
  }),
)
