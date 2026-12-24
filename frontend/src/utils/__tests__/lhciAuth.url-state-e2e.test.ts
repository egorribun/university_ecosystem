import { afterEach, describe, expect, it, vi } from "vitest"
import { extractAuthFromRequest } from "@/ssrAuth"
import { isLhciSignedOutPath, isLhciSignedOutRender } from "../lhciAuth"

// The redirect specs behind URL_STATE_E2E run only at night. This test builds the
// environment they run in from the server command playwright.config.ts starts for
// them, so a pull request shows a change that would sign their mock user out of
// the pages they open.
async function urlStateBuildEnv() {
  vi.stubEnv("URL_STATE_E2E", "true")
  vi.stubEnv("SKIP_WEBSERVER", "")
  vi.stubEnv("PRODUCTION_SERVER_E2E", "")
  vi.resetModules()
  const { default: config } = await import("../../../playwright.config")
  const command = [config.webServer]
    .flat()
    .map((server) => server?.command)
    .join(" ")
  const [build = ""] = command.split("npm run build")
  return [...build.matchAll(/(VITE_\w+)=(\S+)/g)]
}

describe("the URL-state E2E build", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each(["/login", "/forgot-password"])("keeps the mock user signed in on %s", async (path) => {
    for (const [, name = "", value = ""] of await urlStateBuildEnv()) {
      vi.stubEnv(name, value)
    }

    expect(import.meta.env.VITE_LHCI).toBe("true")
    expect(isLhciSignedOutPath(path)).toBe(false)
    expect(isLhciSignedOutRender(path, undefined)).toBe(false)
    await expect(
      extractAuthFromRequest(new Request(`http://localhost${path}`))
    ).resolves.toMatchObject({ isAuth: true })
  })
})
