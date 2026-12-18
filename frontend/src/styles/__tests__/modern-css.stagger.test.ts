import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const modernCss = readFileSync(
  resolve(process.cwd(), "src/styles/partials/_modern-css.css"),
  "utf8"
)

const blockFor = (selector: string) => {
  const start = modernCss.indexOf(`\n${selector} {`)
  if (start < 0) return ""
  const bodyStart = modernCss.indexOf("{", start) + 1
  const bodyEnd = modernCss.indexOf("\n}", bodyStart)
  return bodyEnd < 0 ? "" : modernCss.slice(bodyStart, bodyEnd)
}

describe("staggered row entrance", () => {
  it("never becomes the scroll anchor, so WebKit does not scroll the page while a row enters", () => {
    const block = blockFor(".css-stagger-item")

    expect(block).toMatch(/@starting-style\s*{[^}]*translateY\(16px\)/)
    expect(block).toMatch(/overflow-anchor:\s*none/)
  })
})
