import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import * as v from "valibot"
import { describe, expect, it } from "vitest"

import {
  loginSchema,
  newPasswordSchema,
  registerSchema,
  resetPasswordSchema,
} from "@/features/auth/schemas"
import enAuth from "@/i18n/locales/en/auth.json"
import ruAuth from "@/i18n/locales/ru/auth.json"
import { dynamicTranslationRegistry } from "@/i18n/registry"

// The forms render a schema message with `t(<expression>)`. The i18n scanner
// cannot read valibot messages, so it checks such a key only when the
// registry lists it for that expression. These cases tie every message a
// schema can produce to the expression that renders its field, so a schema
// message missing from the registry or a catalogue fails here.
type FormCase = {
  name: string
  schema: v.GenericSchema
  source: string
  /** [field, expression passed to `t()` for that field's error] */
  expressions: ReadonlyArray<readonly [string, string]>
  invalidInputs: unknown[]
}

const TOO_SHORT = "short"
const LONG_ENOUGH = "Long-enough-1"
const OTHER_LONG_ENOUGH = "Long-enough-2"
// Long enough, but without an uppercase letter.
const ONE_CLASS_SHORT = "long-enough-1"
// One character over the backend's 200-character password bound.
const TOO_LONG = `Aa1!${"x".repeat(197)}`

const formCases: FormCase[] = [
  {
    name: "login",
    schema: loginSchema,
    source: "src/components/auth/LoginCredentialForm.tsx",
    expressions: [
      ["email", 'errors.email.message || "auth:messages.invalidFormat"'],
      ["password", 'errors.password.message || "auth:messages.passwordRequired"'],
    ],
    invalidInputs: [
      { email: "", password: "" },
      { email: "not-an-email", password: LONG_ENOUGH },
    ],
  },
  {
    name: "register",
    schema: registerSchema,
    source: "src/pages/Register.tsx",
    expressions: [
      ["full_name", 'errors.full_name.message || "auth:validation.nameMinLength"'],
      ["email", "resolveRegistrationEmailErrorKey(errors.email.message)"],
      ["invite_code", 'errors.invite_code.message || "auth:validation.inviteCodeRequired"'],
      ["password", 'errors.password.message || "auth:validation.passwordMinLength"'],
      [
        "confirmPassword",
        'errors.confirmPassword.message || "auth:validation.confirmPasswordRequired"',
      ],
    ],
    invalidInputs: [
      {
        full_name: "A",
        email: "not-an-email",
        role: "student",
        password: TOO_SHORT,
        confirmPassword: "",
      },
      {
        full_name: "Test User",
        email: "user@example.com",
        role: "teacher",
        invite_code: "",
        password: LONG_ENOUGH,
        confirmPassword: OTHER_LONG_ENOUGH,
      },
      {
        full_name: "N".repeat(257),
        email: "user@example.test",
        role: "student",
        password: TOO_LONG,
        confirmPassword: TOO_LONG,
      },
      {
        full_name: "Test User",
        email: "user@example.com",
        role: "student",
        password: ONE_CLASS_SHORT,
        confirmPassword: ONE_CLASS_SHORT,
      },
    ],
  },
  {
    name: "forgot password",
    schema: resetPasswordSchema,
    source: "src/pages/ForgotPassword.tsx",
    expressions: [["email", "errors.email.message"]],
    invalidInputs: [{ email: "not-an-email" }],
  },
  {
    name: "reset password",
    schema: newPasswordSchema,
    source: "src/pages/ResetPassword.tsx",
    expressions: [
      ["password", "errors.password.message"],
      ["confirmPassword", "errors.confirmPassword.message"],
    ],
    invalidInputs: [
      { password: TOO_SHORT, confirmPassword: "" },
      { password: LONG_ENOUGH, confirmPassword: OTHER_LONG_ENOUGH },
      { password: TOO_LONG, confirmPassword: TOO_LONG },
      { password: ONE_CLASS_SHORT, confirmPassword: ONE_CLASS_SHORT },
    ],
  },
]

const catalogues = { en: enAuth, ru: ruAuth } as const

const resolveAuthKey = (catalogue: unknown, key: string): unknown => {
  const [namespace, path] = key.split(":")
  if (namespace !== "auth" || !path) return undefined
  return path
    .split(".")
    .reduce<unknown>(
      (node, segment) =>
        node !== null && typeof node === "object"
          ? (node as Record<string, unknown>)[segment]
          : undefined,
      catalogue
    )
}

/** Every custom message declared anywhere in a schema, its pipes and entries. */
const declaredMessages = (node: unknown, found = new Set<string>()): Set<string> => {
  if (node === null || typeof node !== "object") return found
  const item = node as {
    message?: unknown
    pipe?: unknown[]
    entries?: Record<string, unknown>
    wrapped?: unknown
  }
  if (typeof item.message === "string") found.add(item.message)
  for (const child of item.pipe ?? []) declaredMessages(child, found)
  for (const child of Object.values(item.entries ?? {})) declaredMessages(child, found)
  declaredMessages(item.wrapped, found)
  return found
}

const producedIssues = (formCase: FormCase) =>
  formCase.invalidInputs.flatMap((input) =>
    (v.safeParse(formCase.schema, input).issues ?? []).map((issue) => ({
      field: v.getDotPath(issue) ?? "",
      message: issue.message,
    }))
  )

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

function areExpressionsEquivalent(left: ts.Node, right: ts.Node): boolean {
  const a = ts.isExpression(left) ? unwrapParens(left) : left
  const b = ts.isExpression(right) ? unwrapParens(right) : right
  if (a.kind !== b.kind) return false
  if (ts.isIdentifier(a) && ts.isIdentifier(b)) return a.text === b.text
  if (ts.isStringLiteralLike(a) && ts.isStringLiteralLike(b)) return a.text === b.text
  if (ts.isPropertyAccessExpression(a) && ts.isPropertyAccessExpression(b)) {
    return a.name.text === b.name.text && areExpressionsEquivalent(a.expression, b.expression)
  }
  if (ts.isBinaryExpression(a) && ts.isBinaryExpression(b)) {
    return (
      a.operatorToken.kind === b.operatorToken.kind &&
      areExpressionsEquivalent(a.left, b.left) &&
      areExpressionsEquivalent(a.right, b.right)
    )
  }
  if (ts.isCallExpression(a) && ts.isCallExpression(b)) {
    return (
      a.arguments.length === b.arguments.length &&
      areExpressionsEquivalent(a.expression, b.expression) &&
      a.arguments.every((arg, index) => areExpressionsEquivalent(arg, b.arguments[index]!))
    )
  }
  return false
}

function parseExpression(expression: string): ts.Expression {
  const file = ts.createSourceFile(
    "expression.ts",
    `(${expression})`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const stmt = file.statements[0]
  if (!stmt || !ts.isExpressionStatement(stmt)) {
    throw new Error(`Expected expression syntax: ${expression}`)
  }
  return unwrapParens(stmt.expression)
}

function hasActiveTranslationCall(source: string, fileName: string, expression: string): boolean {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  const target = parseExpression(expression)
  let found = false

  const visit = (node: ts.Node) => {
    if (found) return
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
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "t" &&
      node.arguments.length >= 1 &&
      areExpressionsEquivalent(node.arguments[0]!, target)
    ) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return found
}

describe("auth schema messages", () => {
  it.each(formCases)("render through registered, translated keys in the $name form", (formCase) => {
    const source = readFileSync(resolve(process.cwd(), formCase.source), "utf8")
    const expressions = new Map(formCase.expressions)
    for (const expression of expressions.values()) {
      expect(
        hasActiveTranslationCall(source, formCase.source, expression),
        `${formCase.source} must actively render t(${expression})`
      ).toBe(true)
    }

    const issues = producedIssues(formCase)
    expect(new Set(issues.map((issue) => issue.message))).toEqual(declaredMessages(formCase.schema))

    for (const { field, message } of issues) {
      const expression = expressions.get(field)
      expect(expression, `${formCase.name}: no render expression for ${field}`).toBeDefined()
      const registered: readonly string[] =
        dynamicTranslationRegistry[expression as keyof typeof dynamicTranslationRegistry] ?? []
      expect(registered, `${expression} must register ${message}`).toContain(message)
      for (const [locale, catalogue] of Object.entries(catalogues)) {
        expect(typeof resolveAuthKey(catalogue, message), `${message} in ${locale}`).toBe("string")
      }
    }
  })

  it("distinguishes active JSX t() calls from comments, strings, and unreachable branches", () => {
    const expression = 'errors.email.message || "auth:messages.invalidFormat"'
    expect(
      hasActiveTranslationCall(
        "export const Demo = ({ errors, t }) => <p>{t(errors.email.message || 'auth:messages.invalidFormat')}</p>",
        "Demo.tsx",
        expression
      )
    ).toBe(true)
    expect(hasActiveTranslationCall(`// t(${expression})`, "Demo.tsx", expression)).toBe(false)
    expect(
      hasActiveTranslationCall(`const text = 't(${expression})'`, "Demo.tsx", expression)
    ).toBe(false)
    expect(
      hasActiveTranslationCall(
        `export function Demo() { if (false) { return t(${expression}) } return null }`,
        "Demo.tsx",
        expression
      )
    ).toBe(false)
    expect(
      hasActiveTranslationCall(
        `export function Demo() { return false ? t(${expression}) : null }`,
        "Demo.tsx",
        expression
      )
    ).toBe(false)
  })

  it("shows the empty login email as a required-field message", () => {
    const result = v.safeParse(loginSchema, { email: "", password: LONG_ENOUGH })
    expect(result.issues?.[0]?.message).toBe("auth:messages.emailRequired")
    expect(resolveAuthKey(ruAuth, "auth:messages.emailRequired")).toBe("Введите email")
    expect(resolveAuthKey(enAuth, "auth:messages.emailRequired")).toBe("Enter an email")
  })
})
