import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import ts from "typescript"

import { PWA_INJECT_CONFIG } from "./workbox-config.mjs"

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const specPath = path.join(frontendRoot, "tests", "e2e", "offline-shell-fallback.spec.ts")
const precachingPath = path.join(frontendRoot, "src", "sw", "precaching.ts")
const [specSource, precachingSource] = await Promise.all([
  readFile(specPath, "utf8"),
  readFile(precachingPath, "utf8"),
])

function isPropertyName(name, expected) {
  return (
    (ts.isIdentifier(name) && name.text === expected) ||
    (ts.isStringLiteralLike(name) && name.text === expected)
  )
}

function isResponseTextCall(node) {
  return (
    ts.isAwaitExpression(node) &&
    ts.isCallExpression(node.expression) &&
    ts.isPropertyAccessExpression(node.expression.expression) &&
    ts.isIdentifier(node.expression.expression.expression) &&
    node.expression.expression.expression.text === "response" &&
    node.expression.expression.name.text === "text"
  )
}

function isPageLocatorHtml(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "page" &&
    node.expression.name.text === "locator" &&
    node.arguments[0] &&
    ts.isStringLiteralLike(node.arguments[0]) &&
    node.arguments[0].text === "html"
  )
}

function analyzeOfflineShellSpec(source, fileName = specPath) {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const responseBodyVars = new Set()
  const result = {
    hasPreserveServiceWorker: false,
    hasCacheDisabled: false,
    hasSetOfflineTrue: false,
    hasGotoEvents: false,
    hasResponseBodyRenderModeCheck: false,
    hasDomRenderModeCheck: false,
    hasHydratedCheck: false,
    hasWorkboxPrecache: false,
    forbiddenCalls: [],
  }

  function visit(node) {
    if (
      ts.isPropertyAssignment(node) &&
      isPropertyName(node.name, "serviceWorker") &&
      ts.isStringLiteralLike(node.initializer) &&
      node.initializer.text === "preserve"
    ) {
      result.hasPreserveServiceWorker = true
    }

    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isResponseTextCall(node.initializer)
    ) {
      responseBodyVars.add(node.name.text)
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const callee = node.expression
      const method = callee.name.text

      if (
        method === "send" &&
        node.arguments.length >= 2 &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        node.arguments[0].text === "Network.setCacheDisabled" &&
        ts.isObjectLiteralExpression(node.arguments[1]) &&
        node.arguments[1].properties.some(
          (prop) =>
            ts.isPropertyAssignment(prop) &&
            isPropertyName(prop.name, "cacheDisabled") &&
            prop.initializer.kind === ts.SyntaxKind.TrueKeyword
        )
      ) {
        result.hasCacheDisabled = true
      }

      if (ts.isIdentifier(callee.expression)) {
        const owner = callee.expression.text
        if (
          owner === "context" &&
          method === "setOffline" &&
          node.arguments[0]?.kind === ts.SyntaxKind.TrueKeyword
        ) {
          result.hasSetOfflineTrue = true
        }
        if (
          owner === "page" &&
          method === "goto" &&
          node.arguments[0] &&
          ts.isStringLiteralLike(node.arguments[0]) &&
          node.arguments[0].text === "/events"
        ) {
          result.hasGotoEvents = true
        }
        if ((owner === "page" && method === "route") || (owner === "vi" && method === "mock")) {
          result.forbiddenCalls.push(`${owner}.${method}`)
        }
      }

      if (
        ts.isCallExpression(callee.expression) &&
        ts.isIdentifier(callee.expression.expression) &&
        callee.expression.expression.text === "expect" &&
        callee.expression.arguments.length >= 1
      ) {
        const subject = callee.expression.arguments[0]
        if (
          method === "toMatch" &&
          node.arguments.length >= 1 &&
          ts.isRegularExpressionLiteral(node.arguments[0]) &&
          /data-render-mode=\["'\]static-spa\["'\]/u.test(node.arguments[0].text) &&
          ((ts.isIdentifier(subject) && responseBodyVars.has(subject.text)) ||
            isResponseTextCall(subject))
        ) {
          result.hasResponseBodyRenderModeCheck = true
        }
        if (
          method === "toHaveAttribute" &&
          isPageLocatorHtml(subject) &&
          node.arguments[0] &&
          ts.isStringLiteralLike(node.arguments[0]) &&
          node.arguments[0].text === "data-render-mode"
        ) {
          result.hasDomRenderModeCheck = true
        }
      }
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "window" &&
      node.name.text === "__APP_HYDRATED"
    ) {
      result.hasHydratedCheck = true
    }

    if (ts.isStringLiteralLike(node) && node.text.includes("workbox-precache")) {
      result.hasWorkboxPrecache = true
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return result
}

test("offline shell browser acceptance exercises the real worker and precached app assets", () => {
  const spec = analyzeOfflineShellSpec(specSource)
  assert.equal(spec.hasPreserveServiceWorker, true)
  assert.equal(spec.hasCacheDisabled, true)
  assert.equal(spec.hasSetOfflineTrue, true)
  assert.equal(spec.hasGotoEvents, true)
  assert.equal(
    spec.hasResponseBodyRenderModeCheck,
    true,
    "the offline navigation response proves the worker served the static shell"
  )
  assert.equal(
    spec.hasDomRenderModeCheck,
    false,
    "the consumed marker is checked on the response body, not the post-mount DOM"
  )
  assert.equal(spec.hasHydratedCheck, true)
  assert.equal(spec.hasWorkboxPrecache, true)
  assert.deepEqual(spec.forbiddenCalls, [])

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

test("offline shell AST contract ignores comments and rejects mocked routes", () => {
  const commented = analyzeOfflineShellSpec(`
    // useMockApi(page, { serviceWorker: "preserve" })
    // await cdp.send("Network.setCacheDisabled", { cacheDisabled: true })
    // await context.setOffline(true)
    // const body = await response?.text()
    // expect(body).toMatch(/data-render-mode=["']static-spa["']/iu)
    // page.route("/events", () => undefined)
    // vi.mock("./sw")
  `)
  assert.equal(commented.hasPreserveServiceWorker, false)
  assert.equal(commented.hasCacheDisabled, false)
  assert.equal(commented.hasSetOfflineTrue, false)
  assert.equal(commented.hasResponseBodyRenderModeCheck, false)
  assert.deepEqual(commented.forbiddenCalls, [])

  const mocked = analyzeOfflineShellSpec(`
    page.route("/events", () => undefined)
    vi.mock("./sw")
    await expect(page.locator("html")).toHaveAttribute("data-render-mode", "static-spa")
  `)
  assert.deepEqual(mocked.forbiddenCalls, ["page.route", "vi.mock"])
  assert.equal(mocked.hasDomRenderModeCheck, true)
})
