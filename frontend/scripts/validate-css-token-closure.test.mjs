import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const validatorPath = path.join(__dirname, "validate-css-token-closure.mjs")

function runValidator(root) {
  return spawnSync(process.execPath, [validatorPath, "--root", root], {
    cwd: path.join(__dirname, ".."),
    encoding: "utf8",
  })
}

function withFixture(files, callback) {
  const root = mkdtempSync(path.join(tmpdir(), "css-token-closure-"))
  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const filePath = path.join(root, relativePath)
      mkdirSync(path.dirname(filePath), { recursive: true })
      writeFileSync(filePath, content, "utf8")
    }
    callback(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("rejects unresolved CSS and Tailwind arbitrary custom-property references", () => {
  withFixture(
    {
      "styles.css": [
        ":root { --known: #fff; }",
        ".card { color: var(--missing-css); background: var(--optional, var(--missing-nested)); }",
      ].join("\n"),
      "Component.tsx": 'export const x = <div className="bg-(--missing-class)" />',
    },
    (root) => {
      const result = runValidator(root)
      assert.notEqual(result.status, 0)
      assert.match(`${result.stdout}\n${result.stderr}`, /--missing-css/)
      assert.match(`${result.stdout}\n${result.stderr}`, /--missing-class/)
      assert.match(`${result.stdout}\n${result.stderr}`, /--missing-nested/)
    }
  )
})

test("accepts global definitions, safe fallbacks, inline definitions, and private local tokens", () => {
  withFixture(
    {
      "styles.css": [
        ":root { --known: #fff; }",
        ".card { color: var(--known); background: var(--optional, var(--known)); }",
        ".pin { --_pin-color: #fff; color: var(--_pin-color); }",
      ].join("\n"),
      "Component.tsx": [
        'const style = { "--component-accent": "#fff" } as React.CSSProperties',
        'export const x = <div style={style} className="text-(--component-accent)" />',
      ].join("\n"),
    },
    (root) => {
      const result = runValidator(root)
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
    }
  )
})

test("the frontend source custom-property graph is closed", () => {
  const result = runValidator(path.join(__dirname, "../src"))
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
})

function collectDefinedCssCustomProperties(directory, defined = new Set()) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      collectDefinedCssCustomProperties(entryPath, defined)
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith(".css")) continue
    const source = readFileSync(entryPath, "utf8")
    for (const match of source.matchAll(/--([a-zA-Z0-9-]+)\s*:/g)) {
      defined.add(`--${match[1]}`)
    }
  }
  return defined
}

test("dashboard and semantic stylesheets do not keep retired unused tokens", () => {
  const dashboardCss = readFileSync(
    path.join(__dirname, "../src/styles/tokens/dashboard.css"),
    "utf8"
  )
  const semanticsCss = readFileSync(
    path.join(__dirname, "../src/styles/tokens/semantics.css"),
    "utf8"
  )

  assert.doesNotMatch(dashboardCss, /--dash-card-bg\b|--dash-border(?:-hover)?\b/)
  assert.doesNotMatch(semanticsCss, /--motion-stagger-delay\b/)
})

test("tokens README CSS examples only reference live CSS custom properties", () => {
  const definedTokens = collectDefinedCssCustomProperties(path.join(__dirname, "../src/styles"))
  const readme = readFileSync(path.join(__dirname, "../src/styles/tokens/README.md"), "utf8")
  const missingTokens = new Set()

  for (const blockMatch of readme.matchAll(/```css\r?\n([\s\S]*?)```/g)) {
    for (const tokenMatch of blockMatch[1].matchAll(/--[a-zA-Z0-9-]+/g)) {
      const token = tokenMatch[0]
      if (!definedTokens.has(token)) missingTokens.add(token)
    }
  }

  const missing = [...missingTokens].sort()
  assert.deepEqual(missing, [], `Unknown tokens in README: ${missing.join(", ")}`)
})
