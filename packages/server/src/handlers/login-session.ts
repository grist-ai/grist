import { pollCliLogin, startCliLogin, writeInviteConfig } from "@grist-ai/logic"

/**
 * The in-flight device-code login (D-ONB2), held by the server the
 * way run-registry.ts holds in-flight runs: one login at a time per
 * server (a fresh start replaces the old one — the gateway expires
 * the abandoned code on its own), the device code never leaves this
 * module, and the approving poll performs the credential save
 * itself, so an "approved" answer means the machine is signed in.
 */

type LoginSession = {
  deviceCode: string
  gatewayUrl: string
  expiresAt: number
}

let session: LoginSession | undefined

export async function startLogin(gatewayUrl: string) {
  const started = await startCliLogin(gatewayUrl)
  session = {
    deviceCode: started.device_code,
    gatewayUrl,
    expiresAt: Date.now() + started.expires_in * 1000,
  }
  const verificationUri = started.verification_uri.startsWith("http")
    ? started.verification_uri
    : `${gatewayUrl.replace(/\/+$/, "")}${started.verification_uri}`
  return { verificationUri, userCode: started.user_code, expiresIn: started.expires_in }
}

export async function pollLogin(): Promise<"pending" | "approved" | "expired" | "none"> {
  const current = session
  if (!current) return "none"
  if (Date.now() > current.expiresAt) {
    session = undefined
    return "expired"
  }
  // A dropped poll is not a denial (the CLI flow's rule): report
  // pending and let the caller poll again.
  const status = await pollCliLogin(current.gatewayUrl, current.deviceCode).catch(
    () => ({ status: "pending" as const }),
  )
  if (status.status === "approved") {
    writeInviteConfig({ code: status.code, gatewayUrl: current.gatewayUrl })
    session = undefined
    return "approved"
  }
  if (status.status === "expired") {
    session = undefined
    return "expired"
  }
  return "pending"
}
