import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const source = readFileSync(
  resolve(process.cwd(), "tests/e2e/events-history-scroll-restoration.spec.ts"),
  "utf8"
)

const BACK_NAV_TEST_TITLE = "events back navigation restores the feed reading position"

function unwrapParens(node: ts.Expression): ts.Expression {
  let current = node
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

function isAlwaysTrueCondition(expr: ts.Expression): boolean {
  const node = unwrapParens(expr)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return isAlwaysFalseCondition(node.operand)
  }
  return false
}

function isAlwaysFalseCondition(expr: ts.Expression): boolean {
  const node = unwrapParens(expr)
  if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) {
    return true
  }
  if (ts.isNumericLiteral(node) && Number(node.text.replaceAll("_", "")) === 0) return true
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return isAlwaysTrueCondition(node.operand)
  }
  return false
}

function visitActiveNodes(root: ts.Node, visitor: (node: ts.Node) => void) {
  const visit = (node: ts.Node) => {
    if (ts.isIfStatement(node)) {
      if (isAlwaysFalseCondition(node.expression)) {
        if (node.elseStatement) visit(node.elseStatement)
        return
      }
      if (isAlwaysTrueCondition(node.expression)) {
        visit(node.expression)
        visit(node.thenStatement)
        return
      }
    }
    if (ts.isConditionalExpression(node)) {
      if (isAlwaysFalseCondition(node.condition)) {
        visit(node.whenFalse)
        return
      }
      if (isAlwaysTrueCondition(node.condition)) {
        visit(node.whenTrue)
        return
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      isAlwaysFalseCondition(node.left)
    ) {
      visit(node.left)
      return
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
      isAlwaysTrueCondition(node.left)
    ) {
      visit(node.left)
      return
    }
    visitor(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
}

function findTestBody(sourceFile: ts.SourceFile, title: string): ts.Node | null {
  let body: ts.Node | null = null
  visitActiveNodes(sourceFile, (node) => {
    if (body !== null || !ts.isCallExpression(node)) return
    if (!ts.isIdentifier(node.expression) || node.expression.text !== "test") return
    if (node.arguments.length < 2) return
    const firstArg = node.arguments[0]!
    const callback = node.arguments[1]!
    if (!ts.isStringLiteralLike(firstArg) || firstArg.text !== title) return
    if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
      body = callback.body
    }
  })
  return body
}

function isIdentifierNamed(node: ts.Node, name: string): boolean {
  return ts.isIdentifier(node) && node.text === name
}

function isPropertyAccessNamed(node: ts.Node, objectName: string, propName: string): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    isIdentifierNamed(node.expression, objectName) &&
    node.name.text === propName
  )
}

function isExpectCall(node: ts.Expression, argPredicate: (arg: ts.Expression) => boolean): boolean {
  return (
    ts.isCallExpression(node) &&
    isIdentifierNamed(node.expression, "expect") &&
    node.arguments.length >= 1 &&
    argPredicate(unwrapParens(node.arguments[0]!))
  )
}

function findMissingContractChecks(specSource: string): string[] {
  const sourceFile = ts.createSourceFile(
    "events-history-scroll-restoration.spec.ts",
    specSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const body = findTestBody(sourceFile, BACK_NAV_TEST_TITLE)
  if (!body) return ["missing back-navigation test body"]

  const matched = new Set<string>()
  visitActiveNodes(body, (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const init = unwrapParens(node.initializer)
      if (
        node.name.text === "selectedEventHref" &&
        ts.isBinaryExpression(init) &&
        init.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
        ts.isStringLiteral(init.right) &&
        init.right.text === ""
      ) {
        const left = unwrapParens(init.left)
        if (
          ts.isAwaitExpression(left) &&
          ts.isCallExpression(left.expression) &&
          isPropertyAccessNamed(left.expression.expression, "selectedEvent", "getAttribute") &&
          left.expression.arguments.length === 1 &&
          ts.isStringLiteralLike(left.expression.arguments[0]!) &&
          left.expression.arguments[0]!.text === "href"
        ) {
          matched.add("selectedEventHref")
        }
      }
      if (
        node.name.text === "selectedEventUrl" &&
        ts.isPropertyAccessExpression(init) &&
        init.name.text === "href" &&
        ts.isNewExpression(init.expression) &&
        isIdentifierNamed(init.expression.expression, "URL") &&
        init.expression.arguments?.length === 2 &&
        isIdentifierNamed(init.expression.arguments[0]!, "selectedEventHref") &&
        ts.isCallExpression(init.expression.arguments[1]!) &&
        isPropertyAccessNamed(init.expression.arguments[1]!.expression, "page", "url")
      ) {
        matched.add("selectedEventUrl")
      }
      if (
        node.name.text === "restoredEvent" &&
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.name.text === "nth" &&
        init.arguments.length === 1 &&
        ts.isNumericLiteral(init.arguments[0]!) &&
        Number(init.arguments[0]!.text) === 8 &&
        ts.isCallExpression(init.expression.expression) &&
        isPropertyAccessNamed(init.expression.expression.expression, "page", "locator") &&
        init.expression.expression.arguments.length === 1 &&
        ts.isStringLiteralLike(init.expression.expression.arguments[0]!) &&
        init.expression.expression.arguments[0]!.text === ".events-card-title a"
      ) {
        matched.add("restoredEvent")
      }
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const matcher = node.expression.name.text
      const receiver = unwrapParens(node.expression.expression)
      if (
        matcher === "toMatch" &&
        isExpectCall(receiver, (arg) => isIdentifierNamed(arg, "selectedEventHref")) &&
        node.arguments.length === 1 &&
        ts.isRegularExpressionLiteral(node.arguments[0]!) &&
        node.arguments[0]!.text === "/^\\/events\\/uuid-\\d+$/u"
      ) {
        matched.add("selectedEventHrefPattern")
      }
      if (
        matcher === "toBeLessThanOrEqual" &&
        node.arguments.length === 1 &&
        ts.isNumericLiteral(node.arguments[0]!) &&
        Number(node.arguments[0]!.text) === 3 &&
        isExpectCall(
          receiver,
          (arg) =>
            ts.isCallExpression(arg) &&
            isPropertyAccessNamed(arg.expression, "Math", "abs") &&
            arg.arguments.length === 1 &&
            ts.isBinaryExpression(arg.arguments[0]!) &&
            arg.arguments[0]!.operatorToken.kind === ts.SyntaxKind.MinusToken &&
            isIdentifierNamed(arg.arguments[0]!.left, "restoredPosition") &&
            isPropertyAccessNamed(arg.arguments[0]!.right, "originalPosition", "top")
        )
      ) {
        matched.add("restoredPositionDelta")
      }
    }

    if (ts.isAwaitExpression(node) && ts.isCallExpression(node.expression)) {
      const call = node.expression
      if (!ts.isPropertyAccessExpression(call.expression)) return
      const matcher = call.expression.name.text
      const receiver = unwrapParens(call.expression.expression)
      if (
        matcher === "toHaveURL" &&
        isExpectCall(receiver, (arg) => isIdentifierNamed(arg, "page")) &&
        call.arguments.length === 1 &&
        isIdentifierNamed(call.arguments[0]!, "selectedEventUrl")
      ) {
        matched.add("toHaveURL")
      }
      if (
        matcher === "toHaveAttribute" &&
        isExpectCall(receiver, (arg) => isIdentifierNamed(arg, "restoredEvent")) &&
        call.arguments.length === 2 &&
        ts.isStringLiteralLike(call.arguments[0]!) &&
        call.arguments[0]!.text === "href" &&
        isIdentifierNamed(call.arguments[1]!, "selectedEventHref")
      ) {
        matched.add("toHaveAttribute")
      }
      if (
        matcher === "toBe" &&
        ts.isCallExpression(receiver) &&
        isPropertyAccessNamed(receiver.expression, "expect", "poll") &&
        call.arguments.length === 1 &&
        isPropertyAccessNamed(call.arguments[0]!, "originalPosition", "scrollY")
      ) {
        matched.add("restoredScrollY")
      }
    }
  })

  const required = [
    "selectedEventHref",
    "selectedEventHrefPattern",
    "selectedEventUrl",
    "toHaveURL",
    "restoredEvent",
    "toHaveAttribute",
    "restoredScrollY",
    "restoredPositionDelta",
  ]
  return required.filter((key) => !matched.has(key))
}

describe("events history scroll-restoration acceptance contract", () => {
  it("checks the same event identity and viewport position after Back", () => {
    expect(findMissingContractChecks(source)).toEqual([])
  })

  it("ignores comments while rejecting commented, stringified, and unreachable checks", () => {
    const valid = [
      `test("${BACK_NAV_TEST_TITLE}", async ({ page }) => {`,
      '  const selectedEventHref = (await selectedEvent.getAttribute("href")) ?? ""',
      "  expect(selectedEventHref).toMatch(/^\\/events\\/uuid-\\d+$/u)",
      "  const selectedEventUrl = new URL(selectedEventHref, page.url()).href",
      "  await expect(page).toHaveURL(selectedEventUrl)",
      '  const restoredEvent = page.locator(".events-card-title a").nth(8)',
      '  await expect(restoredEvent).toHaveAttribute("href", selectedEventHref)',
      "  await expect.poll(() => window.scrollY).toBe(originalPosition.scrollY)",
      "  expect(Math.abs(restoredPosition - originalPosition.top)).toBeLessThanOrEqual(3)",
      "})",
    ].join("\n")
    expect(findMissingContractChecks(valid)).toEqual([])
    expect(
      findMissingContractChecks(`// await expect(page).toHaveURL(selectedEventUrl)\n${valid}`)
    ).toEqual([])

    const target = "await expect(page).toHaveURL(selectedEventUrl)"
    expect(findMissingContractChecks(valid.replace(target, `// ${target}`))).toEqual(["toHaveURL"])
    expect(findMissingContractChecks(valid.replace(target, `void "${target}"`))).toEqual([
      "toHaveURL",
    ])
    expect(findMissingContractChecks(valid.replace(target, `if (false) { ${target} }`))).toEqual([
      "toHaveURL",
    ])
    expect(
      findMissingContractChecks(valid.replace(target, `if (true) { void 0 } else { ${target} }`))
    ).toEqual(["toHaveURL"])
    expect(
      findMissingContractChecks(valid.replace("toBeLessThanOrEqual(3)", "toBeLessThanOrEqual(20)"))
    ).toEqual(["restoredPositionDelta"])
  })
})
