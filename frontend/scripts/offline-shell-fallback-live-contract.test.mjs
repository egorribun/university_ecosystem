import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { stripJsComments } from "./contract-ast.mjs"

import { PWA_INJECT_CONFIG } from "./workbox-config.mjs"

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const specPath = path.join(frontendRoot, "tests", "e2e", "offline-shell-fallback.spec.ts")
const precachingPath = path.join(frontendRoot, "src", "sw", "precaching.ts")
const [specSource, precachingSource] = await Promise.all([
  readFile(specPath, "utf8"),
  readFile(precachingPath, "utf8"),
])

test("offline shell browser acceptance exercises the real worker and precached app assets", () => {
  const activeSpec = stripJsComments(specSource)
  assert.match(activeSpec, /serviceWorker:\s*"preserve"/u)
  assert.match(activeSpec, /"Network\.setCacheDisabled",\s*\{\s*cacheDisabled:\s*true\s*\}/u)
  assert.match(activeSpec, /context\.setOffline\(true\)/u)
  assert.match(activeSpec, /page\.goto\("\/events"/u)
  assert.match(
    activeSpec,
    /await response\?\.text\(\)[\s\S]*?data-render-mode=\["'\]static-spa\["'\]/u,
    "the offline navigation response proves the worker served the static shell"
  )
  assert.doesNotMatch(
    activeSpec,
    /page\.locator\("html"\)\)\.toHaveAttribute\("data-render-mode"/u,
    "the consumed marker is checked on the response body, not the post-mount DOM"
  )
  assert.match(activeSpec, /window\.__APP_HYDRATED\b/u)
  assert.match(activeSpec, /workbox-precache/u)
  assert.doesNotMatch(activeSpec, /\bvi\.mock\s*\(|\bpage\.route\s*\(/u)

  assert.match(precachingSource, /new NetworkOnly\(/u)
  assert.match(precachingSource, /handlerDidError/u)
  assert.match(precachingSource, /matchPrecache\("_shell\.html"\)/u)
  assert.ok(
    PWA_INJECT_CONFIG.globPatterns.some((pattern) =>
      ["js", "css", "html", "woff2"].every((extension) => pattern.includes(extension))
    ),
    "the production precache must include HTML, JavaScript, CSS, and WOFF2 assets"
  )
})
