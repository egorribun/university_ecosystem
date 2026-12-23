import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { extractAuthFromRequest } from "@/ssrAuth"
import { isLhciSignedOutPath, isLhciSignedOutRender } from "../lhciAuth"

// The redirect specs behind URL_STATE_E2E run only at night. This test builds the
// environment they run in from playwright.config.ts, so a pull request shows a
// change that would sign their mock user out of the pages they open.
const playwrightConfig = readFileSync(resolve(process.cwd(), "playwright.config.ts"), "utf8")
const buildEnv = /const URL_STATE_BUILD_ENV =\s*"([^"]+)"/.exec(playwrightConfig)?.[1] ?? ""

describe("the URL-state E2E build", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each(["/login", "/forgot-password"])("keeps the mock user signed in on %s", async (path) => {
    for (const assignment of buildEnv.split(" ")) {
      const [name = "", value = ""] = assignment.split("=")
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
