import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import ts from "typescript"

const staticSsrRoutes = [
  ["Dashboard", "dashboard"],
  ["News", "news.index"],
  ["NewsDetail", "news.$id"],
  ["Events", "events.index"],
  ["EventDetail", "events.$id"],
  ["Schedule", "schedule"],
]

function assertStaticSsrBoundary(pageName, routeSource, parentSource) {
  assert.match(parentSource, /^\s*ssr:\s*true\b/mu)
  assert.match(routeSource, /^\s*ssr:\s*true\b/mu)
  assert.doesNotMatch(routeSource, /^\s*ssr:\s*(?!true\b)\S/mu)
  assert.ok(routeSource.split("\n").includes(`import ${pageName} from "@/pages/${pageName}"`))
  assert.doesNotMatch(routeSource, /\blazy\s*\(/u)
}

// Keep the reviewed bundle analyzer tests byte-exact. These route-specific
// guards retain the full-SSR hydration constraints without dynamic regexes.
test("keeps static SSR page imports and explicit full SSR boundaries", async () => {
  const parent = await readFile(new URL("../src/routes/_auth.tsx", import.meta.url), "utf8")
  for (const [pageName, routeName] of staticSsrRoutes) {
    const source = await readFile(
      new URL(`../src/routes/_auth/${routeName}.tsx`, import.meta.url),
      "utf8"
    )
    assertStaticSsrBoundary(pageName, source, parent)
  }
})

test("keeps the legacy profile URL as a full-SSR redirect to the Settings Account tab", async () => {
  const parent = await readFile(new URL("../src/routes/_auth.tsx", import.meta.url), "utf8")
  const source = await readFile(new URL("../src/routes/_auth/profile.tsx", import.meta.url), "utf8")
  assert.match(parent, /^\s*ssr:\s*true\b/mu)
  assert.match(source, /^\s*ssr:\s*true\b/mu)
  assert.match(source, /beforeLoad:[\s\S]*throw redirect\(\{[\s\S]*to:\s*"\/settings"/u)
  assert.match(source, /tab:\s*SETTINGS_TAB\.ACCOUNT/u)
  assert.doesNotMatch(source, /@\/pages\/|\blazy\s*\(|\bcomponent:/u)
})

test("rejects restricted SSR and nested lazy hydration boundaries", () => {
  const parent = "  ssr: true,"
  const source = 'import News from "@/pages/News"\n  ssr: true,'
  assert.doesNotThrow(() => assertStaticSsrBoundary("News", source, parent))
  for (const restriction of ["false", '"data-only"']) {
    assert.throws(() => assertStaticSsrBoundary("News", source, `  ssr: ${restriction},`))
    assert.throws(() =>
      assertStaticSsrBoundary("News", source.replace("ssr: true", `ssr: ${restriction}`), parent)
    )
  }
  assert.throws(() => assertStaticSsrBoundary("News", source.replace("  ssr: true,", ""), parent))
  assert.throws(() =>
    assertStaticSsrBoundary(
      "News",
      'const News = lazy(() => import("@/pages/News"))\n  ssr: true,',
      parent
    )
  )
  assert.throws(() =>
    assertStaticSsrBoundary(
      "News",
      `${source}\nconst Nested = lazy(() => import("./Nested"))`,
      parent
    )
  )
})

const lazyRoutes = [
  ["Activity", "_auth/activity"],
  ["Map", "_auth/map"],
  ["Messenger", "_auth/messenger"],
  ["Settings", "_auth/settings"],
  ["Login", "_public/login"],
  ["Register", "_public/register"],
  ["ForgotPassword", "_public/forgot-password"],
  ["ResetPassword", "_public/reset-password"],
  ["AdminUsers", "_admin/admin.users"],
  ["AdminAudit", "_admin/admin.audit"],
  ["AdminFeatureFlags", "_admin/admin.feature-flags"],
  ["AdminNotifications", "_admin/admin.notifications"],
  ["StoriesAdmin", "_admin/admin.stories"],
]

function parseRouteSource(source, fileName = "route.tsx") {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

function isTargetPageSpecifier(specifier, targetModule) {
  return Boolean(specifier && ts.isStringLiteralLike(specifier) && specifier.text === targetModule)
}

function isTypeOnlyImport(node) {
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name) return false
  const bindings = clause.namedBindings
  return Boolean(
    bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  )
}

function isTypeOnlyExport(node) {
  if (node.isTypeOnly) return true
  const clause = node.exportClause
  return Boolean(
    clause &&
    ts.isNamedExports(clause) &&
    clause.elements.length > 0 &&
    clause.elements.every((element) => element.isTypeOnly)
  )
}

function isDynamicImportOf(node, targetModule) {
  return (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword &&
    node.arguments.length >= 1 &&
    isTargetPageSpecifier(node.arguments[0], targetModule)
  )
}

function isLazyImportCall(node, targetModule) {
  if (!ts.isCallExpression(node)) return false
  const callee = node.expression
  const isLazyCallee =
    (ts.isIdentifier(callee) && callee.text === "lazy") ||
    (ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "React" &&
      callee.name.text === "lazy")
  if (!isLazyCallee || node.arguments.length < 1) return false
  const loader = node.arguments[0]
  if (!ts.isArrowFunction(loader) && !ts.isFunctionExpression(loader)) return false
  let foundImport = false
  function visitBody(child) {
    if (foundImport) return
    if (isDynamicImportOf(child, targetModule)) {
      foundImport = true
      return
    }
    ts.forEachChild(child, visitBody)
  }
  visitBody(loader.body)
  return foundImport
}

function assertLazyBoundary(pageName, source, fileName = "route.tsx") {
  const targetModule = `@/pages/${pageName}`
  const sourceFile = parseRouteSource(source, fileName)
  let hasLazyImport = false
  const staticBindings = []

  function visit(node) {
    if (
      ts.isImportDeclaration(node) &&
      isTargetPageSpecifier(node.moduleSpecifier, targetModule) &&
      !isTypeOnlyImport(node)
    ) {
      staticBindings.push(node.getText(sourceFile))
    } else if (
      ts.isExportDeclaration(node) &&
      isTargetPageSpecifier(node.moduleSpecifier, targetModule) &&
      !isTypeOnlyExport(node)
    ) {
      staticBindings.push(node.getText(sourceFile))
    } else if (isLazyImportCall(node, targetModule)) {
      hasLazyImport = true
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  assert.equal(hasLazyImport, true, `expected active lazy import of ${targetModule}`)
  assert.deepEqual(
    staticBindings,
    [],
    `unexpected static import/export of ${targetModule}: ${staticBindings.join(", ")}`
  )
}

test("keeps all other feature pages behind their existing lazy boundaries", async () => {
  for (const [pageName, routeName] of lazyRoutes) {
    const source = await readFile(
      new URL(`../src/routes/${routeName}.tsx`, import.meta.url),
      "utf8"
    )
    assertLazyBoundary(pageName, source, `${routeName}.tsx`)
  }
  const source = 'const Settings = lazy(() => import("@/pages/Settings"))'
  assert.doesNotThrow(() => assertLazyBoundary("Settings", source))
  assert.doesNotThrow(() =>
    assertLazyBoundary(
      "Settings",
      `${source}\nimport type { SettingsProps } from "@/pages/Settings"`
    )
  )
  assert.doesNotThrow(() =>
    assertLazyBoundary(
      "Settings",
      `${source}\nexport type { SettingsProps } from "@/pages/Settings"`
    )
  )
  assert.throws(() => assertLazyBoundary("Settings", 'import Settings from "@/pages/Settings"'))
  assert.throws(() =>
    assertLazyBoundary("Settings", `${source}\nimport Settings from "@/pages/Settings"`)
  )
  assert.throws(() =>
    assertLazyBoundary(
      "Settings",
      `${source}\nimport {\n  default as Settings,\n} from "@/pages/Settings"`
    )
  )
  assert.throws(() => assertLazyBoundary("Settings", `${source}\nimport "@/pages/Settings"`))
  assert.throws(() =>
    assertLazyBoundary("Settings", `${source}\nexport { default } from "@/pages/Settings"`)
  )
  assert.throws(() => assertLazyBoundary("Settings", `${source}\nexport * from "@/pages/Settings"`))
  assert.throws(() => assertLazyBoundary("Settings", `// ${source}`))
  assert.throws(() => assertLazyBoundary("Settings", `const example = '${source}'`))
})
