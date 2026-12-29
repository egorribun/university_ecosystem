import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { __unstable__loadDesignSystem } from "tailwindcss"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"

/**
 * Contract: every Tailwind colour utility used in frontend source names a
 * colour that exists in the compiled theme (`--color-*`).
 *
 * Tailwind silently emits nothing for an unknown colour, so a typo or a token
 * that was never mapped into `@theme` (e.g. `border-warning-border`,
 * `bg-panel-bg`) renders transparent or falls back to currentColor without any
 * build error. The check asks Tailwind's own design system, loaded from
 * `src/styles/tailwind.css`, whether each candidate compiles.
 */

type DesignSystem = Awaited<ReturnType<typeof __unstable__loadDesignSystem>>

const SRC = path.resolve(process.cwd(), "src")
const STYLES = path.join(SRC, "styles")
const require = createRequire(import.meta.url)

/**
 * Colour utility roots (longest first) and the colour name, read from the
 * utility without its `/opacity` modifier. `text-*` font sizes are excluded below.
 */
const COLOR_UTILITY =
  /^-?(ring-offset|border-[xytrblse]|placeholder|decoration|outline|divide|border|stroke|caret|ring|fill|from|text|via|bg|to)-([a-z][a-z0-9-]*)$/
/** `text-<size>` names: a missing size is not a colour problem. */
const FONT_SIZE_NAME = /^(?:xs|sm|md|base|lg|[2-9]?xl|body|body-[a-z-]+|label-[a-z-]+|badge|micro)$/
/** String literals that are not class lists (data values passed to libraries). */
const NOT_CLASS_NAMES = new Map([
  ["fill-extrusion", "MapLibre layer type in components/map/MapLibreMap.tsx"],
])

function isTestOrStoryFile(file: string): boolean {
  const relative = path.relative(SRC, file).replaceAll("\\", "/")
  return (
    relative.startsWith("tests/") ||
    relative.startsWith("test/") ||
    relative.includes("/__tests__/") ||
    /\.(?:test|spec)\.tsx?$/.test(relative)
  )
}

function sourceFiles(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) sourceFiles(full, files)
    else if (
      /\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !isTestOrStoryFile(full)
    ) {
      files.push(full)
    }
  }
  return files
}

function cssClassNames(directory: string, names = new Set<string>()): Set<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) cssClassNames(full, names)
    else if (entry.name.endsWith(".css")) {
      for (const match of readFileSync(full, "utf8").matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
        names.add(match[1]!)
      }
    }
  }
  return names
}

/** Class-list-like string fragments: literals and template parts, not keys or CSS text. */
function stringFragments(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const fragments: string[] = []
  const visit = (node: ts.Node) => {
    const isPropertyKey =
      (ts.isPropertyAssignment(node.parent) || ts.isPropertySignature(node.parent)) &&
      node.parent.name === node
    if (
      (ts.isStringLiteral(node) && !isPropertyKey && !ts.isImportDeclaration(node.parent)) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      // Braces mean CSS text (injected <style> sheets), not a class list.
      if (!node.text.includes("{")) fragments.push(node.text)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(source, visit)
  return fragments
}

/** The utility after its variants (`hover:`, `data-[state=open]:`, `!`). */
function utilityPart(candidate: string): string {
  let depth = 0
  let start = 0
  for (let index = 0; index < candidate.length; index += 1) {
    const character = candidate[index]
    if (character === "[" || character === "(") depth += 1
    else if (character === "]" || character === ")") depth -= 1
    else if (character === ":" && depth === 0) start = index + 1
  }
  return candidate.slice(start).replace(/^!|!$/g, "")
}

let designSystem: DesignSystem

beforeAll(async () => {
  designSystem = await __unstable__loadDesignSystem(
    readFileSync(path.join(STYLES, "tailwind.css"), "utf8"),
    {
      base: STYLES,
      loadStylesheet: async (id, base) => {
        const file =
          id === "tailwindcss" ? require.resolve("tailwindcss/index.css") : path.resolve(base, id)
        return { path: file, base: path.dirname(file), content: readFileSync(file, "utf8") }
      },
    }
  )
})

describe("theme colour utilities", () => {
  it("detects undefined theme colours (positive control)", () => {
    expect(
      designSystem.candidatesToCss([
        "border-warning-border",
        "bg-panel-bg",
        "text-error",
        "border-warning-text/[calc(var(--opacity-medium)*100%)]",
        "bg-surface",
      ])
    ).toEqual([null, null, null, expect.any(String), expect.any(String)])
  })

  it("only references colours defined in the compiled theme", () => {
    const customClasses = cssClassNames(SRC)
    const usages = new Map<string, Set<string>>()
    for (const file of sourceFiles(SRC)) {
      for (const fragment of stringFragments(file)) {
        for (const candidate of fragment.split(/\s+/)) {
          const utility = utilityPart(candidate)
          const match = COLOR_UTILITY.exec(utility.split("/")[0]!)
          if (!match) continue
          if (match[1] === "text" && FONT_SIZE_NAME.test(match[2]!)) continue
          if (customClasses.has(utility) || NOT_CLASS_NAMES.has(candidate)) continue
          const files = usages.get(candidate) ?? new Set<string>()
          files.add(path.relative(SRC, file).replaceAll("\\", "/"))
          usages.set(candidate, files)
        }
      }
    }
    const candidates = [...usages.keys()].sort()
    expect(candidates.length).toBeGreaterThan(100)

    const compiled = designSystem.candidatesToCss(candidates)
    const undefinedColours = candidates
      .filter((_, index) => compiled[index] === null)
      .map((candidate) => `${candidate} (${[...usages.get(candidate)!].join(", ")})`)
    expect(undefinedColours).toEqual([])
  })
})
