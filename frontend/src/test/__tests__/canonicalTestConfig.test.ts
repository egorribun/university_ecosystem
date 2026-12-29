import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

import vitestConfig from "../../../vitest.config"

/**
 * Vitest.config.ts is the only Vitest configuration that
 * runs. A second `test` block or workbox rule in vite.config.mts is never
 * loaded, so it must not survive as apparent behaviour.
 */
const viteConfigSource = readFileSync(resolve(process.cwd(), "vite.config.mts"), "utf8")

function unwrapParens(node: ts.Expression): ts.Expression {
  let current = node
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text
  return null
}

function findObjectProperty(
  objectLiteral: ts.ObjectLiteralExpression,
  propertyName: string
): ts.ObjectLiteralElementLike | undefined {
  return objectLiteral.properties.find((prop) => {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      return propertyNameText(prop.name) === propertyName
    }
    return false
  })
}

function findReturnedConfigObject(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | null {
  for (const stmt of sourceFile.statements) {
    if (!ts.isExportAssignment(stmt) || stmt.isExportEquals) continue
    const exported = unwrapParens(stmt.expression)
    if (
      !ts.isCallExpression(exported) ||
      !ts.isIdentifier(exported.expression) ||
      exported.expression.text !== "defineConfig" ||
      exported.arguments.length < 1
    ) {
      continue
    }
    const configArg = unwrapParens(exported.arguments[0]!)
    if (ts.isObjectLiteralExpression(configArg)) return configArg
    if (ts.isArrowFunction(configArg) || ts.isFunctionExpression(configArg)) {
      if (!ts.isBlock(configArg.body)) {
        const expr = unwrapParens(configArg.body)
        return ts.isObjectLiteralExpression(expr) ? expr : null
      }
      for (const inner of configArg.body.statements) {
        if (!ts.isReturnStatement(inner) || !inner.expression) continue
        const returned = unwrapParens(inner.expression)
        if (ts.isObjectLiteralExpression(returned)) return returned
      }
    }
  }
  return null
}

function parseViteConfig(source: string, fileName = "vite.config.mts"): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function findShadowedTestIssues(source: string): string[] {
  const sourceFile = parseViteConfig(source)
  const configObject = findReturnedConfigObject(sourceFile)
  if (!configObject) return ["missing default defineConfig object"]

  const issues: string[] = []
  if (findObjectProperty(configObject, "test")) {
    issues.push("vite.config.mts must not declare a top-level test block")
  }

  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      propertyNameText(node.name) === "setupFiles" &&
      ts.isStringLiteralLike(node.initializer) &&
      node.initializer.text.includes("src/test/setup.ts")
    ) {
      issues.push("vite.config.mts must not reference ./src/test/setup.ts")
    }
    if (
      ts.isPropertyAssignment(node) &&
      propertyNameText(node.name) === "setupFiles" &&
      ts.isArrayLiteralExpression(node.initializer) &&
      node.initializer.elements.some(
        (el) => ts.isStringLiteralLike(el) && el.text.includes("src/test/setup.ts")
      )
    ) {
      issues.push("vite.config.mts must not reference ./src/test/setup.ts")
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return issues
}

function findWorkboxRuntimeCachingIssues(source: string): string[] {
  const sourceFile = parseViteConfig(source)
  const issues: string[] = []
  let sawVitePwa = false

  const checkForRuntimeCaching = (node: ts.Node) => {
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      propertyNameText(node.name) === "runtimeCaching"
    ) {
      issues.push("runtimeCaching is ignored under injectManifest")
    }
    if (
      (ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node)) &&
      (ts.isRegularExpressionLiteral(node) ? node.text.replaceAll("\\/", "/") : node.text).includes(
        "/api/(news|schedule|events)"
      )
    ) {
      issues.push("API runtimeCaching pattern belongs in src/sw/api.ts")
    }
    ts.forEachChild(node, checkForRuntimeCaching)
  }

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "VitePWA"
    ) {
      sawVitePwa = true
      const options = node.arguments[0] ? unwrapParens(node.arguments[0]) : undefined
      if (!options || !ts.isObjectLiteralExpression(options)) {
        issues.push("VitePWA options must be an object literal")
      } else {
        const strategies = findObjectProperty(options, "strategies")
        if (
          !strategies ||
          !ts.isPropertyAssignment(strategies) ||
          !ts.isStringLiteralLike(strategies.initializer) ||
          strategies.initializer.text !== "injectManifest"
        ) {
          issues.push("VitePWA must use the injectManifest strategy")
        }
        checkForRuntimeCaching(options)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  if (!sawVitePwa) issues.push("missing active VitePWA configuration")
  return issues
}

describe("canonical Vitest configuration", () => {
  it("loads the one setup file that the canonical config names", () => {
    expect(vitestConfig.test?.setupFiles).toEqual(["src/setupTests.ts"])
    expect(existsSync(resolve(process.cwd(), "src/setupTests.ts"))).toBe(true)
  })

  it("keeps no second setup file that nothing loads", () => {
    expect(existsSync(resolve(process.cwd(), "src/test/setup.ts"))).toBe(false)
  })

  it("keeps no shadowed test block in vite.config.mts", () => {
    expect(findShadowedTestIssues(viteConfigSource)).toEqual([])
  })

  it("keeps no workbox runtimeCaching rule under the injectManifest strategy", () => {
    // injectManifest ignores `workbox.*`; API caching lives in src/sw/api.ts.
    expect(findWorkboxRuntimeCachingIssues(viteConfigSource)).toEqual([])
  })

  it("ignores comments while rejecting shadowed test and runtimeCaching AST nodes", () => {
    const clean = [
      "// test: { setupFiles: './src/test/setup.ts' }",
      "// workbox: { runtimeCaching: [] }",
      'export default defineConfig(() => ({ plugins: [VitePWA({ strategies: "injectManifest", injectManifest: {} })] }))',
    ].join("\n")
    expect(findShadowedTestIssues(clean)).toEqual([])
    expect(findWorkboxRuntimeCachingIssues(clean)).toEqual([])

    expect(
      findShadowedTestIssues(
        'export default defineConfig(() => ({ test: { setupFiles: "./src/test/setup.ts" } }))'
      ).length
    ).toBeGreaterThanOrEqual(2)
    expect(findShadowedTestIssues('export default defineConfig({ "test": {} })')).toEqual([
      "vite.config.mts must not declare a top-level test block",
    ])
    expect(
      findWorkboxRuntimeCachingIssues(
        'export default defineConfig(() => ({ plugins: [VitePWA({ strategies: "injectManifest", workbox: { runtimeCaching: [{ urlPattern: /\\/api\\/(news|schedule|events)/ }] } })] }))'
      ).length
    ).toBeGreaterThanOrEqual(2)
    expect(
      findWorkboxRuntimeCachingIssues(
        'export default defineConfig(() => ({ plugins: [VitePWA({ strategies: "generateSW" })] }))'
      )
    ).toEqual(["VitePWA must use the injectManifest strategy"])
  })
})
