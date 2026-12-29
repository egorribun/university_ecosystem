import { describe, expect, it } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { supportedLngs } from "@/i18n/metadata"
import enSettings from "@/i18n/locales/en/settings.json"
import ruSettings from "@/i18n/locales/ru/settings.json"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const LOCALES_ROOT = path.resolve(__dirname, "../i18n/locales")
const BASE_LOCALE = path.join(LOCALES_ROOT, "en")

/**
 * Перечень путей, которые можно пропускать при сравнении.
 * Указывайте полный путь через точку (например, "events.synonyms").
 */
const IGNORED_PATH_PREFIXES: string[] = [
  // 'events.synonyms',
]

/**
 * CLDR plural suffixes that some target locales (e.g. RU) require but base
 * locale (EN) does not. RU has 4 plural forms — `_one`/`_few`/`_many`/`_other`.
 * EN has 2 — `_one`/`_other`. When checking "missing in base", we skip
 * `_few`/`_many`/`_zero`/`_two` suffixes if the corresponding `_one`/`_other`
 * key exists in base — those are legitimate language-specific plurals,
 * not real parity gaps.
 *
 * Introduced when wiring i18n:check as a CI gate.
 */
const TARGET_ONLY_PLURAL_SUFFIXES = ["_few", "_many", "_zero", "_two"]

const isIgnored = (keyPath: string) =>
  IGNORED_PATH_PREFIXES.some(
    (ignoredPrefix) => keyPath === ignoredPrefix || keyPath.startsWith(`${ignoredPrefix}.`)
  )

const filterTargetOnlyPlurals = (missingInBase: string[], baseKeys: Set<string>): string[] =>
  missingInBase.filter((key) => {
    const suffix = TARGET_ONLY_PLURAL_SUFFIXES.find((s) => key.endsWith(s))
    if (!suffix) return true
    const root = key.slice(0, -suffix.length)
    const hasBasePlural =
      baseKeys.has(`${root}_one`) || baseKeys.has(`${root}_other`) || baseKeys.has(root)
    return !hasBasePlural
  })

type JsonValue = string | number | boolean | null | JsonObject | JsonValue[]

interface JsonObject {
  [key: string]: JsonValue
}

const readJson = (filePath: string) => JSON.parse(readFileSync(filePath, "utf-8")) as JsonObject

const flattenKeys = (value: JsonValue, prefix = "", keys: Set<string> = new Set<string>()) => {
  if (Array.isArray(value)) {
    if (prefix && !isIgnored(prefix)) {
      keys.add(prefix)
    }
    return keys
  }

  if (value && typeof value === "object") {
    for (const [key, nestedValue] of Object.entries(value)) {
      const nextPath = prefix ? `${prefix}.${key}` : key
      if (isIgnored(nextPath)) {
        continue
      }

      if (nestedValue && typeof nestedValue === "object" && !Array.isArray(nestedValue)) {
        flattenKeys(nestedValue, nextPath, keys)
        continue
      }

      keys.add(nextPath)
    }

    return keys
  }

  if (prefix) {
    keys.add(prefix)
  }

  return keys
}

const collectLocaleFiles = (localePath: string) => {
  const files = new Map<string, string>()

  const walk = (relativeDir: string) => {
    const absoluteDir = path.join(localePath, relativeDir)
    for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(path.join(relativeDir, entry.name))
        continue
      }

      if (!entry.isFile()) {
        continue
      }

      if (!entry.name.endsWith(".json")) {
        continue
      }

      const relativePath = path.join(relativeDir, entry.name).split(path.sep).join(path.posix.sep)
      files.set(relativePath, path.join(absoluteDir, entry.name))
    }
  }

  walk("")

  return files
}

describe("i18n locales parity against base en", () => {
  const baseFiles = collectLocaleFiles(BASE_LOCALE)
  const baseFileNames = Array.from(baseFiles.keys()).sort()

  const targets = supportedLngs.filter((lng) => lng !== "en")

  for (const lng of targets) {
    const localePath = path.join(LOCALES_ROOT, lng)
    const localeFiles = collectLocaleFiles(localePath)
    const localeFileNames = Array.from(localeFiles.keys()).sort()

    it(`${lng} exposes the same set of locale files as en`, () => {
      expect(localeFileNames).toEqual(baseFileNames)
    })

    const allFiles = new Set([...baseFiles.keys(), ...localeFiles.keys()])

    for (const relativePath of allFiles) {
      it(`${lng} has matching keys in ${relativePath}`, () => {
        expect(localeFiles.has(relativePath)).toBe(true)
        expect(baseFiles.has(relativePath)).toBe(true)

        const baseJson = readJson(baseFiles.get(relativePath)!)
        const targetJson = readJson(localeFiles.get(relativePath)!)

        const baseKeySet = flattenKeys(baseJson)
        const targetKeySet = flattenKeys(targetJson)
        const baseKeys = Array.from(baseKeySet).sort()
        const targetKeys = Array.from(targetKeySet).sort()

        const missingInTarget = baseKeys.filter((key) => !targetKeySet.has(key))
        const missingInBaseRaw = targetKeys.filter((key) => !baseKeySet.has(key))
        const missingInBase = filterTargetOnlyPlurals(missingInBaseRaw, baseKeySet)

        const errorMessages = [] as string[]
        if (missingInTarget.length > 0) {
          errorMessages.push(
            `Missing ${missingInTarget.length} key(s) in ${lng} → ${missingInTarget.join(", ")}`
          )
        }

        if (missingInBase.length > 0) {
          errorMessages.push(
            `Missing ${missingInBase.length} key(s) in en → ${missingInBase.join(", ")}`
          )
        }

        if (errorMessages.length > 0) {
          throw new Error(errorMessages.join("\n"))
        }
      })
    }
  }
})

/**
 * Total key-count assertion across all locale files, modulo the documented
 * `_few`/`_many`/`_zero`/`_two` CLDR plural suffix exemption.
 *
 * The per-file `parity against base en` block above catches every per-file
 * missing-or-orphan key already. This separate aggregate test acts as an
 * early-warning signal: a single failure message that surfaces drift in
 * total key count between base and a target locale, regardless of which
 * file the drift came from. Failures here imply either a file-shape
 * regression (a renamed/orphan key the existing helper missed) or a
 * mis-categorised CLDR plural suffix.
 *
 * Maths:
 *   target_total - legitimate_plural_count == base_total
 * where `legitimate_plural_count` = number of `_few`/`_many`/`_zero`/`_two`
 * keys in target that have a corresponding `_one`/`_other`/root in base.
 */
describe("i18n locales total key count parity", () => {
  const baseFiles = collectLocaleFiles(BASE_LOCALE)
  const targets = supportedLngs.filter((lng) => lng !== "en")

  for (const lng of targets) {
    it(`${lng} has the same total key count as en (modulo CLDR plural suffixes)`, () => {
      const localePath = path.join(LOCALES_ROOT, lng)
      const localeFiles = collectLocaleFiles(localePath)

      let baseTotal = 0
      let targetTotal = 0
      let legitimatePluralCount = 0

      for (const baseFilePath of baseFiles.values()) {
        baseTotal += flattenKeys(readJson(baseFilePath)).size
      }

      for (const [relativePath, targetFilePath] of localeFiles) {
        const targetKeys = flattenKeys(readJson(targetFilePath))
        targetTotal += targetKeys.size

        const baseFilePath = baseFiles.get(relativePath)
        if (!baseFilePath) continue

        const baseKeys = flattenKeys(readJson(baseFilePath))
        const targetOnly = Array.from(targetKeys).filter((k) => !baseKeys.has(k))
        const realOrphans = filterTargetOnlyPlurals(targetOnly, baseKeys).length
        legitimatePluralCount += targetOnly.length - realOrphans
      }

      expect(targetTotal - legitimatePluralCount).toBe(baseTotal)
    })
  }
})

describe("ru common upload status wording", () => {
  it("uses Загрузка… for statuses.uploading", () => {
    const ruCommon = readJson(path.join(LOCALES_ROOT, "ru", "common.json"))
    const statuses = ruCommon["statuses"]
    const uploading =
      statuses && typeof statuses === "object" && !Array.isArray(statuses)
        ? statuses["uploading"]
        : undefined
    expect(uploading).toBe("Загрузка…")
  })
})

describe("email MFA description wording", () => {
  it("does not restrict email MFA codes to a university email address", () => {
    expect(enSettings.security.emailMfa.description).not.toMatch(/university\s+email/i)
    expect(ruSettings.security.emailMfa.description).not.toMatch(/университетск\S*\s+почт/i)
  })
})
