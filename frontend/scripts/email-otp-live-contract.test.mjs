import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import test from "node:test"
import ts from "typescript"

const specPath = fileURLToPath(
  new URL("../tests/e2e-live/email-otp-verification.live.spec.ts", import.meta.url)
)
const configPath = fileURLToPath(new URL("../playwright.live.config.ts", import.meta.url))

function collectAstNodes(root) {
  const nodes = []
  const visit = (node) => {
    nodes.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return nodes
}

function getPropertyName(name) {
  if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))) {
    return name.text
  }
  return null
}

function isPropertyChain(node, segments) {
  let current = node
  for (let index = segments.length - 1; index > 0; index -= 1) {
    if (!ts.isPropertyAccessExpression(current) || current.name.text !== segments[index]) {
      return false
    }
    current = current.expression
  }
  return ts.isIdentifier(current) && current.text === segments[0]
}

function isExpectToBe(node, targetMatches, expectedMatches) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "toBe" &&
    ts.isCallExpression(node.expression.expression) &&
    ts.isIdentifier(node.expression.expression.expression) &&
    node.expression.expression.expression.text === "expect" &&
    node.expression.expression.arguments.length >= 1 &&
    targetMatches(node.expression.expression.arguments[0]) &&
    node.arguments.length === 1 &&
    expectedMatches(node.arguments[0])
  )
}

function hasExpectStatus(nodes, targetSegments, isCall, statusCode) {
  const expected = String(statusCode)
  return nodes.some((node) =>
    isExpectToBe(
      node,
      (target) =>
        isCall
          ? ts.isCallExpression(target) && isPropertyChain(target.expression, targetSegments)
          : isPropertyChain(target, targetSegments),
      (arg) => ts.isNumericLiteral(arg) && arg.text === expected
    )
  )
}

function parseSource(filePath) {
  const source = readFileSync(filePath, "utf8")
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true)
  return { sourceFile, nodes: collectAstNodes(sourceFile) }
}

test("email OTP live acceptance rejects wrong and replayed codes, and cleans up its own account", () => {
  const { sourceFile, nodes } = parseSource(specPath)
  const { nodes: configNodes } = parseSource(configPath)

  assert.ok(
    nodes.some(
      (node) =>
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "identity" &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === "randomUUID"
    )
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "address" &&
        node.initializer &&
        ts.isTemplateExpression(node.initializer) &&
        node.initializer.head.text === "live-email-otp-" &&
        node.initializer.templateSpans.length === 1 &&
        ts.isIdentifier(node.initializer.templateSpans[0].expression) &&
        node.initializer.templateSpans[0].expression.text === "identity" &&
        node.initializer.templateSpans[0].literal.text === "@university.dev"
    )
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "EMAIL_CODE" &&
        node.initializer &&
        ts.isRegularExpressionLiteral(node.initializer) &&
        node.initializer.text.includes("Verification code") &&
        node.initializer.text.includes("Код подтверждения") &&
        node.initializer.text.includes("\\d{6}")
    )
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "wrongCode"
    )
  )
  assert.ok(
    hasExpectStatus(nodes, ["rejected", "status"], true, 400),
    "must actively assert rejected.status() is 400"
  )
  assert.ok(
    hasExpectStatus(nodes, ["verified", "status"], true, 200),
    "must actively assert verified.status() is 200"
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "waitForRequest" &&
        node.arguments.length === 1 &&
        node.arguments[0].getText(sourceFile) === "verifyRequest"
    )
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isCallExpression(node) && isPropertyChain(node.expression, ["accepted", "postData"])
    )
  )
  assert.ok(
    hasExpectStatus(nodes, ["replayed", "status"], false, 400),
    "must actively assert replayed.status is 400"
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isPropertyAssignment(node) &&
        getPropertyName(node.name) === "credentials" &&
        ts.isStringLiteral(node.initializer) &&
        node.initializer.text === "same-origin"
    )
  )
  assert.ok(
    nodes.some(
      (node) => ts.isPropertyAssignment(node) && getPropertyName(node.name) === "X-CSRF-Token"
    )
  )
  assert.ok(
    nodes.some(
      (node) => ts.isPropertyAccessExpression(node) && node.name.text === "email_verified_at"
    )
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isTryStatement(node) &&
        node.finallyBlock &&
        (() => {
          const finallyNodes = collectAstNodes(node.finallyBlock)
          return (
            finallyNodes.some(
              (inner) =>
                ts.isCallExpression(inner) &&
                ts.isIdentifier(inner.expression) &&
                inner.expression.text === "loginAs" &&
                inner.arguments.length === 2 &&
                inner.arguments[0].getText(sourceFile) === "cleanupPage" &&
                ts.isStringLiteral(inner.arguments[1]) &&
                inner.arguments[1].text === "admin"
            ) &&
            finallyNodes.some(
              (inner) =>
                ts.isCallExpression(inner) &&
                ts.isIdentifier(inner.expression) &&
                inner.expression.text === "encodeURIComponent" &&
                inner.arguments.length === 1 &&
                inner.arguments[0].getText(sourceFile) === "userId"
            ) &&
            finallyNodes.some(
              (inner) =>
                ts.isCallExpression(inner) &&
                isPropertyChain(inner.expression, ["cleanupPage", "evaluate"]) &&
                inner.arguments.length === 2 &&
                inner.arguments[1].getText(sourceFile) === "createdUserId"
            )
          )
        })()
    ),
    "must clean up its own synthetic account in finally"
  )
  assert.equal(
    nodes.some(
      (node) =>
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "console" &&
        ["log", "info", "warn", "error"].includes(node.expression.name.text)
    ),
    false,
    "must not log sensitive email OTP details"
  )

  const useProperty = configNodes.find(
    (node) =>
      ts.isPropertyAssignment(node) &&
      getPropertyName(node.name) === "use" &&
      ts.isObjectLiteralExpression(node.initializer)
  )
  assert.ok(useProperty, "playwright.live.config.ts must define a use block")
  for (const option of ["trace", "screenshot", "video"]) {
    const entry = useProperty.initializer.properties.find(
      (property) => getPropertyName(property.name) === option
    )
    assert.ok(
      entry &&
        ts.isPropertyAssignment(entry) &&
        ts.isStringLiteral(entry.initializer) &&
        entry.initializer.text === "off",
      `playwright.live.config.ts must set ${option} to "off"`
    )
  }
})

test("email OTP live acceptance proves resend rotation invalidates the prior code", () => {
  const { nodes } = parseSource(specPath)

  assert.ok(
    nodes.some(
      (node) => ts.isPropertyAccessExpression(node) && node.name.text === "resend_available_at"
    )
  )
  for (const helper of ["waitUntilResendAvailable", "awaitNewMail"]) {
    assert.ok(
      nodes.some(
        (node) =>
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === helper
      ),
      `must call ${helper}`
    )
  }
  assert.ok(
    nodes.some(
      (node) =>
        ts.isRegularExpressionLiteral(node) &&
        node.text.includes("Отправить новый код|Send a new code")
    )
  )
  assert.ok(
    hasExpectStatus(nodes, ["staleCodeRejected", "status"], true, 400),
    "must actively assert staleCodeRejected.status() is 400"
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "rotatedCode"
    )
  )
  assert.ok(
    nodes.some((node) => ts.isPropertyAccessExpression(node) && node.name.text === "revision")
  )
})
