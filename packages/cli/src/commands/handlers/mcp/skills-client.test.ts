import { describe, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import {
  createMcpServer,
  handleMcpHttpRequest,
  type McpSkillProvider,
  type McpSkillSummary,
} from "@grist-ai/logic"
import { listSkillsFromEndpoint, McpClientError, readSkillFromEndpoint } from "./skills-client"

const SUMMARY: McpSkillSummary = {
  name: "deploy-check",
  description: "Pre-deploy verification",
  version: "obj_1",
  container: "repo-x",
  branch: null,
  uri: "grist://skills/repo-x/deploy-check",
}
const BODY = "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nRun the smoke suite."

const provider: McpSkillProvider = {
  async listSkills() {
    return [SUMMARY]
  },
  async readSkill(ref) {
    if (ref.container !== "repo-x" || ref.name !== "deploy-check") return undefined
    return { ...SUMMARY, body: BODY, files: [{ path: "SKILL.md", sha256: "abc123", bytes: BODY.length }] }
  },
}

/** Serve the endpoint the way `grist mcp serve --transport http` does, on an ephemeral loopback port. */
async function serveEndpoint(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createMcpServer(provider, { serverVersion: "test" })
  const httpServer: Server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const webResponse = await handleMcpHttpRequest(
        server,
        new Request("http://127.0.0.1/mcp", {
          method: request.method,
          headers: request.headers as Record<string, string>,
          body: request.method === "POST" ? Buffer.concat(chunks) : undefined,
        }),
      )
      response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers.entries()))
      response.end(await webResponse.text())
    })()
  })
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
  const address = httpServer.address()
  if (!address || typeof address === "string") throw new Error("no port")
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () => new Promise<void>((resolve) => httpServer.close(() => resolve())),
  }
}

describe("grist mcp skills client (S-MCPG1)", () => {
  test("lists and reads a skill from a live endpoint over streamable HTTP", async () => {
    const endpoint = await serveEndpoint()
    try {
      const skills = await listSkillsFromEndpoint(endpoint.url)
      expect(skills).toEqual([
        {
          uri: "grist://skills/repo-x/deploy-check",
          name: "deploy-check",
          description: "Pre-deploy verification",
          version: "obj_1",
          container: "repo-x",
        },
      ])
      const read = await readSkillFromEndpoint(endpoint.url, "deploy-check")
      expect(read.body).toBe(BODY)
      expect(read.version).toBe("obj_1")
      expect(read.files).toEqual([{ path: "SKILL.md", sha256: "abc123", bytes: BODY.length }])
      const byUri = await readSkillFromEndpoint(endpoint.url, "grist://skills/repo-x/deploy-check")
      expect(byUri.body).toBe(BODY)
    } finally {
      await endpoint.close()
    }
  })

  test("an unknown skill name is a clean client error", async () => {
    const endpoint = await serveEndpoint()
    try {
      await expect(readSkillFromEndpoint(endpoint.url, "nope")).rejects.toBeInstanceOf(McpClientError)
    } finally {
      await endpoint.close()
    }
  })
})
