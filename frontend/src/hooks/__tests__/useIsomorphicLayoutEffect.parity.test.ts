import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SSR_LAYOUT_EFFECT_FILES = [
  "src/components/ui/SEO.tsx",
  "src/hooks/useScrollRestoration.ts",
  "src/components/events/EventCard/EventCardHero.tsx",
  "src/components/news/NewsCardHero.tsx",
  "src/components/schedule/ScheduleMiniCalendar.tsx",
  "src/hooks/useEventRegistration.ts",
  "src/components/stories/useStoryPlayback.ts",
  "src/components/map/MapLibreMap.tsx",
] as const

function inspectLayoutEffectUsage(source: string, fileName: string) {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const bareImports: string[] = []
  const bareUsages: string[] = []
  const reactNamespaces = new Set<string>(["React"])
  const layoutEffectAliases = new Set<string>(["useLayoutEffect"])
  const isomorphicAliases = new Set<string>()
  let hasIsomorphicImport = false
  let hasIsomorphicCall = false

  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.importClause &&
      !node.importClause.isTypeOnly
    ) {
      const moduleName = node.importClause.name
      const isReact = node.moduleSpecifier.text === "react"
      if (isReact && moduleName) reactNamespaces.add(moduleName.text)
      const bindings = node.importClause.namedBindings
      if (bindings && ts.isNamespaceImport(bindings) && isReact) {
        reactNamespaces.add(bindings.name.text)
      }
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue
          const imported = (element.propertyName ?? element.name).text
          const local = element.name.text
          if (isReact && imported === "useLayoutEffect") {
            bareImports.push(element.getText(sourceFile))
            layoutEffectAliases.add(local)
          }
          if (imported === "useIsomorphicLayoutEffect") {
            hasIsomorphicImport = true
            isomorphicAliases.add(local)
          }
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isIdentifier(callee)) {
        if (layoutEffectAliases.has(callee.text)) bareUsages.push(node.getText(sourceFile))
        if (isomorphicAliases.has(callee.text)) hasIsomorphicCall = true
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        reactNamespaces.has(callee.expression.text) &&
        callee.name.text === "useLayoutEffect"
      ) {
        bareUsages.push(node.getText(sourceFile))
      } else if (
        ts.isElementAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        reactNamespaces.has(callee.expression.text) &&
        ts.isStringLiteralLike(callee.argumentExpression) &&
        callee.argumentExpression.text === "useLayoutEffect"
      ) {
        bareUsages.push(node.getText(sourceFile))
      }
    }

    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      reactNamespaces.has(node.initializer.text)
    ) {
      for (const element of node.name.elements) {
        const property = element.propertyName ?? element.name
        if (ts.isIdentifier(property) && property.text === "useLayoutEffect") {
          bareUsages.push(element.getText(sourceFile))
          if (ts.isIdentifier(element.name)) layoutEffectAliases.add(element.name.text)
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return { bareImports, bareUsages, hasIsomorphicImport, hasIsomorphicCall }
}

describe("SSR isomorphic layout effect parity", () => {
  it.each(SSR_LAYOUT_EFFECT_FILES)(
    "%s uses useIsomorphicLayoutEffect instead of bare react useLayoutEffect",
    (relativePath) => {
      const source = readFileSync(resolve(process.cwd(), relativePath), "utf8")
      const result = inspectLayoutEffectUsage(source, relativePath)
      expect(result.bareImports).toEqual([])
      expect(result.bareUsages).toEqual([])
      expect(result.hasIsomorphicImport).toBe(true)
      expect(result.hasIsomorphicCall).toBe(true)
    }
  )

  it("ignores comments and strings while rejecting aliased and namespaced useLayoutEffect", () => {
    const clean = [
      "// Do not call useLayoutEffect during SSR.",
      'import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"',
      'const note = "useLayoutEffect"',
      "export function Demo() { useIsomorphicLayoutEffect(() => {}, []); return note }",
    ].join("\n")
    expect(inspectLayoutEffectUsage(clean, "Demo.tsx")).toEqual({
      bareImports: [],
      bareUsages: [],
      hasIsomorphicImport: true,
      hasIsomorphicCall: true,
    })

    const aliased = [
      'import { useLayoutEffect as le } from "react"',
      "export function Demo() { le(() => {}, []) }",
    ].join("\n")
    const aliasedResult = inspectLayoutEffectUsage(aliased, "Demo.tsx")
    expect(aliasedResult.bareImports).toEqual(["useLayoutEffect as le"])
    expect(aliasedResult.bareUsages).toHaveLength(1)
    expect(aliasedResult.hasIsomorphicCall).toBe(false)

    const namespaced = [
      'import * as R from "react"',
      "export function Demo() { R.useLayoutEffect(() => {}, []) }",
    ].join("\n")
    expect(inspectLayoutEffectUsage(namespaced, "Demo.tsx").bareUsages).toHaveLength(1)

    const bracket = [
      'import React from "react"',
      'export function Demo() { React["useLayoutEffect"](() => {}, []) }',
    ].join("\n")
    expect(inspectLayoutEffectUsage(bracket, "Demo.tsx").bareUsages).toHaveLength(1)

    const destructured = [
      'import React from "react"',
      "export function Demo() { const { useLayoutEffect: le } = React; le(() => {}, []) }",
    ].join("\n")
    expect(inspectLayoutEffectUsage(destructured, "Demo.tsx").bareUsages.length).toBeGreaterThan(0)
  })
})
