import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"

const require = createRequire(import.meta.url)
const FONT_DIRECTORY = "src/assets/fonts"
const GENERATOR = "scripts/generate-activity-pdf-font.py"

interface FontProvenance {
  artifact: { file: string; weight: number; sha256: string; bytes: number }
  source: {
    package: string
    version: string
    packageIntegrity: string
    license: string
    licenseFile: string
    licenseFileSha256: string
    stylesheet: string
    stylesheetSha256: string
    subsets: Record<string, string>
  }
  generator: string
}

interface LockedPackage {
  version?: string
  integrity?: string
  license?: string
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T
}

const readProvenance = () =>
  readJson<FontProvenance>(`${FONT_DIRECTORY}/onest-latin-cyrillic-400.provenance.json`)

describe("PDF font provenance", () => {
  it("binds the committed Onest TTF to its recorded digest and size", async () => {
    const provenance = await readProvenance()
    const font = await readFile(`${FONT_DIRECTORY}/${provenance.artifact.file}`)

    expect(provenance.artifact).toEqual(
      expect.objectContaining({ file: "onest-latin-cyrillic-400.ttf", weight: 400 })
    )
    expect(font.byteLength).toBe(provenance.artifact.bytes)
    expect(sha256(font)).toBe(provenance.artifact.sha256)
  })

  it("records the locked @fontsource/onest package and its generator inputs", async () => {
    const provenance = await readProvenance()
    const lock = await readJson<{ packages: Record<string, LockedPackage> }>("package-lock.json")
    const generator = await readFile(GENERATOR, "utf8")

    expect(provenance.source.package).toBe("@fontsource/onest")
    expect(provenance.generator).toBe(`frontend/${GENERATOR}`)
    expect(lock.packages["node_modules/@fontsource/onest"]).toEqual(
      expect.objectContaining({
        version: provenance.source.version,
        integrity: provenance.source.packageIntegrity,
        license: "OFL-1.1",
      })
    )
    expect(generator).toContain(`LOCKED_ONEST_VERSION = "${provenance.source.version}"`)
    expect(generator).toContain(`LOCKED_ONEST_INTEGRITY = "${provenance.source.packageIntegrity}"`)
    expect(generator).toContain(`CSS_SHA256 = "${provenance.source.stylesheetSha256}"`)
    for (const [file, digest] of Object.entries(provenance.source.subsets)) {
      expect(generator).toContain(`"${file}": "${digest}"`)
    }
  })

  it("ships the package OFL notice and matches the installed source files", async () => {
    const provenance = await readProvenance()
    const stylesheetPath = require.resolve("@fontsource/onest/400.css")
    const packageRoot = dirname(stylesheetPath)
    const installed = await readJson<{ name: string; version: string; license: string }>(
      join(packageRoot, "package.json")
    )
    const notice = await readFile(`${FONT_DIRECTORY}/${provenance.source.licenseFile}`)
    const packageNotice = await readFile(require.resolve("@fontsource/onest/LICENSE"))

    expect(installed).toEqual(
      expect.objectContaining({
        name: provenance.source.package,
        version: provenance.source.version,
        license: "OFL-1.1",
      })
    )
    expect(provenance.source.license).toBe("SIL Open Font License 1.1")
    expect(notice.equals(packageNotice)).toBe(true)
    expect(sha256(notice)).toBe(provenance.source.licenseFileSha256)
    expect(notice.toString("utf8")).toMatch(/^Copyright 2021 The Onest Project Authors /u)
    expect(provenance.source.stylesheet).toBe("400.css")
    expect(sha256(await readFile(stylesheetPath))).toBe(provenance.source.stylesheetSha256)
    for (const [file, digest] of Object.entries(provenance.source.subsets)) {
      expect(sha256(await readFile(join(packageRoot, "files", file)))).toBe(digest)
    }
  })
})
