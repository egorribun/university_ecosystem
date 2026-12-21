// Per-mutant equivalent registry (ADR-061): the frontend half.
//
// `quality/mutation-exclusions.json` lists mutants that were proven equivalent,
// one record per mutant, for the frontend Stryker lane and the backend mutmut
// lane. This module validates the whole file with exactly the rules and error
// texts of `scripts/quality/mutation_equivalents.py` (the shared conformance
// cases in tests/fixtures/mutation_equivalents/cases.json hold both to it),
// computes the same fingerprints, and lets the Stryker inventory accept a
// Survived or NoCoverage mutant only through an unexpired record that matches
// it exactly. A record that matches no such mutant is stale and fails the gate.
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const EQUIVALENT_REGISTRY_FILE = "quality/mutation-exclusions.json"
export const REGISTRY_SCHEMA_VERSION = 2
export const REGISTRY_RECORDS_KEY = "equivalent_mutants"
export const MAX_REGISTRY_RECORDS = 1000
export const MAX_VALIDITY_DAYS = 90
export const FRONTEND_REGISTRABLE_STATUSES = Object.freeze(["NoCoverage", "Survived"])
export const BACKEND_REGISTRABLE_STATUSES = Object.freeze(["no tests", "survived"])

const MAX_TEXT_LENGTH = 2_000
const MAX_APPROVER_LENGTH = 200
const MAX_MUTATOR_LENGTH = 64
const MAX_REPLACEMENT_LENGTH = 4_096
const MAX_PATH_LENGTH = 300
const LANES = ["backend", "frontend"]

const TOP_LEVEL_KEYS = ["version", REGISTRY_RECORDS_KEY]
const COMMON_KEYS = [
  "lane",
  "path",
  "status",
  "fingerprint",
  "reason",
  "evidence",
  "approved_by",
  "approved_on",
  "expires_on",
]
const FRONTEND_KEYS = [...COMMON_KEYS, "mutator", "replacement", "start", "end"]
const BACKEND_KEYS = [...COMMON_KEYS, "mutant", "mutmut_version"]

const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/u
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/u
const FRONTEND_PATH_PATTERN =
  /^frontend(?:\/[A-Za-z0-9._@$()+-]+)+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u
const BACKEND_PATH_PATTERN = /^app(?:\/[A-Za-z0-9._-]+)+\.py$/u
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
const MUTANT_NUMBER_MARKER = "__mutmut_"
const CLASS_NAME_SEPARATOR = "\u01c1"

const FRONTEND_FINGERPRINT_DOMAIN = "ue-mutation-equivalent/frontend/v2\n"

const repositoryRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)))

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPlainInteger(value) {
  return Number.isSafeInteger(value)
}

function codePointLength(value) {
  return Array.from(value).length
}

function isText(value, limit) {
  return (
    typeof value === "string" &&
    value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/gu, "") !== "" &&
    codePointLength(value) <= limit
  )
}

// Code point order, the order Python uses for strings.
function compareCodePoints(left, right) {
  const leftPoints = Array.from(left)
  const rightPoints = Array.from(right)
  const shared = Math.min(leftPoints.length, rightPoints.length)
  for (let index = 0; index < shared; index += 1) {
    const difference = leftPoints[index].codePointAt(0) - rightPoints[index].codePointAt(0)
    if (difference !== 0) return difference
  }
  return leftPoints.length - rightPoints.length
}

function compareValues(left, right) {
  if (typeof left === "string") return compareCodePoints(left, right)
  return left - right
}

function compareTuples(left, right) {
  for (let index = 0; index < left.length; index += 1) {
    const difference = compareValues(left[index], right[index])
    if (difference !== 0) return difference
  }
  return 0
}

function daysFromCivil(year, month, day) {
  // Howard Hinnant's days-from-civil: pure integer calendar arithmetic.
  const shifted = month <= 2 ? year - 1 : year
  const era = Math.floor(shifted / 400)
  const yearOfEra = shifted - era * 400
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
  return era * 146097 + dayOfEra - 719468
}

function daysInMonth(year, month) {
  if (month === 2) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

/** Parse YYYY-MM-DD into a day number, or null when it is not a real date. */
export function parseIsoDate(value) {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) return null
  const year = Number(value.slice(0, 4))
  const month = Number(value.slice(5, 7))
  const day = Number(value.slice(8, 10))
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return null
  }
  return daysFromCivil(year, month, day)
}

function validateKeys(record, field, expected) {
  const actual = Object.keys(record)
  return [
    ...expected
      .filter((key) => !actual.includes(key))
      .sort(compareCodePoints)
      .map((key) => `${field} is missing required key: ${key}`),
    ...actual
      .filter((key) => !expected.includes(key))
      .sort(compareCodePoints)
      .map((key) => `${field} contains unsupported key: ${key}`),
  ]
}

function validatePosition(value, field) {
  const errors = ["line", "column"]
    .filter((key) => !isPlainInteger(value[key]) || value[key] < 0)
    .map((key) => `${field}.${key} must be a non-negative integer`)
  errors.push(
    ...Object.keys(value)
      .filter((key) => key !== "line" && key !== "column")
      .sort(compareCodePoints)
      .map((key) => `${field} contains unsupported key: ${key}`)
  )
  return errors.length > 0 ? { errors, point: null } : { errors, point: [value.line, value.column] }
}

function validateFrontendIdentity(record, field) {
  const errors = []
  if ("mutator" in record && !isText(record.mutator, MAX_MUTATOR_LENGTH)) {
    errors.push(
      `${field}.mutator must be a non-empty string of at most ${MAX_MUTATOR_LENGTH} characters`
    )
  }
  if (
    "replacement" in record &&
    (typeof record.replacement !== "string" ||
      codePointLength(record.replacement) > MAX_REPLACEMENT_LENGTH)
  ) {
    errors.push(
      `${field}.replacement must be a string of at most ${MAX_REPLACEMENT_LENGTH} characters`
    )
  }
  const points = {}
  for (const key of ["start", "end"]) {
    if (!(key in record)) continue
    if (!isRecord(record[key])) {
      errors.push(`${field}.${key} must be an object`)
      continue
    }
    const checked = validatePosition(record[key], `${field}.${key}`)
    errors.push(...checked.errors)
    if (checked.point !== null) points[key] = checked.point
  }
  if (points.start && points.end && compareTuples(points.end, points.start) < 0) {
    errors.push(`${field}.end must not precede ${field}.start`)
  }
  return errors
}

/**
 * Split a mutmut mutant name into module, class name (or null) and function
 * name; null when the text is not a mutmut mutant name. Mirrors
 * `parse_mutant_name` in scripts/quality/mutation_equivalents.py.
 */
export function parseMutantName(mutant) {
  if (typeof mutant !== "string") return null
  const markerAt = mutant.lastIndexOf(MUTANT_NUMBER_MARKER)
  if (markerAt < 0) return null
  const number = mutant.slice(markerAt + MUTANT_NUMBER_MARKER.length)
  if (!/^[1-9][0-9]*$/u.test(number)) return null
  const head = mutant.slice(0, markerAt)
  const dotAt = head.lastIndexOf(".")
  if (dotAt < 0) return null
  const module = head.slice(0, dotAt)
  const key = head.slice(dotAt + 1)
  if (!module.split(".").every((part) => IDENTIFIER_PATTERN.test(part))) return null
  if (key.startsWith("x_")) {
    const name = key.slice(2)
    return IDENTIFIER_PATTERN.test(name) ? { module, className: null, functionName: name } : null
  }
  const parts = key.split(CLASS_NAME_SEPARATOR)
  if (
    parts.length === 3 &&
    parts[0] === "x" &&
    parts.slice(1).every((part) => IDENTIFIER_PATTERN.test(part))
  ) {
    return { module, className: parts[1], functionName: parts[2] }
  }
  return null
}

/** The module part of a mutmut name for a source path, as mutmut builds it. */
export function backendExpectedModule(sourcePath) {
  const module = sourcePath.replace(/\.py$/u, "").replaceAll("/", ".")
  return module.endsWith(".__init__") ? module.slice(0, -".__init__".length) : module
}

function validateBackendIdentity(record, field, pathIsValid) {
  const errors = []
  if ("mutant" in record) {
    const parsed = parseMutantName(record.mutant)
    if (parsed === null) {
      errors.push(`${field}.mutant must be an exact mutmut mutant name`)
    } else if (pathIsValid && parsed.module !== backendExpectedModule(record.path)) {
      errors.push(`${field}.mutant does not belong to ${field}.path`)
    }
  }
  if (
    "mutmut_version" in record &&
    (typeof record.mutmut_version !== "string" || !VERSION_PATTERN.test(record.mutmut_version))
  ) {
    errors.push(`${field}.mutmut_version must be a version such as 3.8.0`)
  }
  return errors
}

/** The exact identity of the mutant a record names; also its sort key. */
export function identityKey(record) {
  if (record.lane === "frontend") {
    return [
      record.lane,
      record.path,
      record.start.line,
      record.start.column,
      record.end.line,
      record.end.column,
      record.mutator,
      record.replacement,
    ]
  }
  return [record.lane, record.path, record.mutant]
}

function validateDates(record, field, today) {
  const errors = []
  const approved = parseIsoDate(record.approved_on)
  const expires = parseIsoDate(record.expires_on)
  if ("approved_on" in record && approved === null) {
    errors.push(`${field}.approved_on must be an ISO date`)
  }
  if ("expires_on" in record && expires === null) {
    errors.push(`${field}.expires_on must be an ISO date`)
  }
  if (approved !== null && approved > today) {
    errors.push(`${field}.approved_on must not be after validation day`)
  }
  if (expires !== null && expires <= today) {
    errors.push(`${field}.expires_on must be after validation day`)
  }
  if (approved !== null && expires !== null) {
    if (expires <= approved) {
      errors.push(`${field}.expires_on must be after approved_on`)
    } else if (expires - approved > MAX_VALIDITY_DAYS) {
      errors.push(`${field}.expires_on must be at most ${MAX_VALIDITY_DAYS} days after approved_on`)
    }
  }
  return errors
}

function validateRecord(record, field, today) {
  if (!isRecord(record)) return [`${field} must be an object`]
  if (!LANES.includes(record.lane)) {
    return [`${field}.lane must be one of: ${LANES.join(", ")}`]
  }
  const frontend = record.lane === "frontend"
  const errors = validateKeys(record, field, frontend ? FRONTEND_KEYS : BACKEND_KEYS)
  const pathIsValid =
    typeof record.path === "string" &&
    codePointLength(record.path) <= MAX_PATH_LENGTH &&
    (frontend ? FRONTEND_PATH_PATTERN : BACKEND_PATH_PATTERN).test(record.path) &&
    !record.path.split("/").some((part) => part === "." || part === "..")
  if ("path" in record && !pathIsValid) {
    errors.push(`${field}.path must be an exact repository file path for the ${record.lane} lane`)
  }
  const statuses = frontend ? FRONTEND_REGISTRABLE_STATUSES : BACKEND_REGISTRABLE_STATUSES
  if ("status" in record && !statuses.includes(record.status)) {
    errors.push(`${field}.status must be one of: ${statuses.join(", ")}`)
  }
  errors.push(
    ...(frontend
      ? validateFrontendIdentity(record, field)
      : validateBackendIdentity(record, field, pathIsValid))
  )
  if (
    "fingerprint" in record &&
    (typeof record.fingerprint !== "string" || !FINGERPRINT_PATTERN.test(record.fingerprint))
  ) {
    errors.push(`${field}.fingerprint must be 64 lowercase hexadecimal characters`)
  }
  for (const key of ["reason", "evidence"]) {
    if (key in record && !isText(record[key], MAX_TEXT_LENGTH)) {
      errors.push(
        `${field}.${key} must be a non-empty string of at most ${MAX_TEXT_LENGTH} characters`
      )
    }
  }
  if ("approved_by" in record && !isText(record.approved_by, MAX_APPROVER_LENGTH)) {
    errors.push(
      `${field}.approved_by must be a non-empty string of at most ${MAX_APPROVER_LENGTH} characters`
    )
  }
  errors.push(...validateDates(record, field, today))
  return errors
}

/**
 * Every contract violation of a parsed registry; an empty array when valid.
 * `today` is the validation day as YYYY-MM-DD.
 */
export function validateEquivalentRegistry(value, { today }) {
  const todayNumber = parseIsoDate(today)
  if (todayNumber === null) throw new TypeError("today must be an ISO date")
  if (!isRecord(value)) return ["mutation registry must be an object"]
  const errors = validateKeys(value, "mutation registry", TOP_LEVEL_KEYS)
  if (
    "version" in value &&
    (!isPlainInteger(value.version) || value.version !== REGISTRY_SCHEMA_VERSION)
  ) {
    errors.push(`mutation registry.version must equal ${REGISTRY_SCHEMA_VERSION}`)
  }
  if (!(REGISTRY_RECORDS_KEY in value)) return errors
  const records = value[REGISTRY_RECORDS_KEY]
  if (!Array.isArray(records)) {
    errors.push(`${REGISTRY_RECORDS_KEY} must be a list`)
    return errors
  }
  if (records.length > MAX_REGISTRY_RECORDS) {
    errors.push(`${REGISTRY_RECORDS_KEY} must contain at most ${MAX_REGISTRY_RECORDS} records`)
  }
  const seenFingerprints = new Map()
  const seenIdentities = new Map()
  let previous = null
  records.forEach((record, index) => {
    const field = `${REGISTRY_RECORDS_KEY}[${index}]`
    const recordErrors = validateRecord(record, field, todayNumber)
    errors.push(...recordErrors)
    if (!isRecord(record)) return
    const { fingerprint } = record
    if (typeof fingerprint === "string" && FINGERPRINT_PATTERN.test(fingerprint)) {
      if (seenFingerprints.has(fingerprint)) {
        errors.push(
          `${field}.fingerprint duplicates ${REGISTRY_RECORDS_KEY}[${seenFingerprints.get(fingerprint)}].fingerprint`
        )
      } else {
        seenFingerprints.set(fingerprint, index)
      }
    }
    if (recordErrors.length > 0) return
    const key = identityKey(record)
    const text = JSON.stringify(key)
    if (seenIdentities.has(text)) {
      errors.push(
        `${field} duplicates the mutant of ${REGISTRY_RECORDS_KEY}[${seenIdentities.get(text)}]`
      )
    } else {
      seenIdentities.set(text, index)
    }
    if (previous !== null && compareTuples(key, previous.key) < 0) {
      errors.push(`${field} is out of order after ${REGISTRY_RECORDS_KEY}[${previous.index}]`)
    }
    previous = { index, key }
  })
  return errors
}

// Babel, the parser behind every Stryker location, ends a line at CR LF, a lone
// CR, LF, U+2028 and U+2029 and at nothing else (@babel/parser tokenizer:
// skipSpace, skipBlockComment, readTemplateToken, readString and
// jsxReadNewLine). The Python half uses the same set.
const FRONTEND_LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/gu

/**
 * The full source lines (zero-based, inclusive) of a mutated node.
 *
 * Lines are counted exactly as Stryker counts them. Inside the returned text
 * only CR LF is read as LF, so that a checkout with other line endings of the
 * same lines keeps its fingerprint; a lone CR, U+2028 or U+2029 stays, because
 * it is a different character in a template or string literal.
 */
export function frontendContext(source, startLine, endLine) {
  const starts = [0]
  const ends = []
  const terminators = []
  for (const match of source.matchAll(FRONTEND_LINE_BREAK)) {
    ends.push(match.index)
    terminators.push(match[0] === "\r\n" ? "\n" : match[0])
    starts.push(match.index + match[0].length)
  }
  ends.push(source.length)
  if (startLine < 0 || endLine < startLine || endLine >= starts.length) {
    throw new Error("mutant location is outside the source file")
  }
  let context = ""
  for (let line = startLine; line <= endLine; line += 1) {
    context += source.slice(starts[line], ends[line])
    if (line < endLine) context += terminators[line]
  }
  return context
}

/** Canonical JSON that a frontend fingerprint hashes (after its domain tag). */
export function frontendPayload({ path: sourcePath, mutator, replacement, start, end, source }) {
  return JSON.stringify({
    context: frontendContext(source, start.line, end.line),
    end: { column: end.column, line: end.line },
    mutator,
    path: sourcePath,
    replacement,
    start: { column: start.column, line: start.line },
  })
}

/** Fingerprint of one Stryker mutant and the source lines it sits on. */
export function frontendFingerprint(fields) {
  return createHash("sha256")
    .update(FRONTEND_FINGERPRINT_DOMAIN + frontendPayload(fields), "utf8")
    .digest("hex")
}

/** The identity of a Stryker mutant as a registry record would name it. */
export function frontendIdentity({ file, mutant }) {
  return {
    lane: "frontend",
    path: `frontend/${file}`,
    mutator: mutant.mutatorName,
    replacement: mutant.replacement,
    start: { line: mutant.location.start.line, column: mutant.location.start.column },
    end: { line: mutant.location.end.line, column: mutant.location.end.column },
  }
}

/** Identity, status and fingerprint of a Stryker mutant: what a record must say. */
export function frontendCandidate({ file, mutant, source }) {
  const identity = frontendIdentity({ file, mutant })
  return {
    ...identity,
    status: mutant.status,
    fingerprint: frontendFingerprint({ ...identity, source }),
  }
}

function describeRecord(record) {
  return `${record.path}:${record.start.line}:${record.start.column} ${record.mutator} -> ${record.replacement}`
}

/**
 * Index the frontend records of a registry for one inventory run.
 *
 * `accept` returns true when an unexpired record matches a Survived or
 * NoCoverage mutant exactly (identity, status and fingerprint), returns false
 * when no record names the mutant, and throws when a record names it but cannot
 * apply. `assertNoStaleRecords` throws when a record was never accepted.
 */
export function createEquivalentLedger({
  registry,
  today,
  sourceFiles,
  partialDenominator = false,
}) {
  if (registry === undefined) {
    return {
      accept: () => false,
      assertNoStaleRecords() {},
      get acceptedCount() {
        return 0
      },
    }
  }
  const errors = validateEquivalentRegistry(registry, { today })
  if (errors.length > 0) {
    throw new Error(`Equivalent-mutant registry is invalid:\n${errors.join("\n")}`)
  }
  const denominator = new Set(sourceFiles.map((file) => `frontend/${file}`))
  const records = registry[REGISTRY_RECORDS_KEY].filter(
    (record) => record.lane === "frontend" && (!partialDenominator || denominator.has(record.path))
  )
  const byIdentity = new Map(records.map((record) => [JSON.stringify(identityKey(record)), record]))
  const accepted = new Set()
  const deadMatches = new Map()
  return {
    accept({ file, mutant, source }) {
      if (byIdentity.size === 0) return false
      const record = byIdentity.get(JSON.stringify(identityKey(frontendIdentity({ file, mutant }))))
      if (record === undefined) return false
      if (!FRONTEND_REGISTRABLE_STATUSES.includes(mutant.status)) {
        if (mutant.status === "Timeout" || mutant.status === "RuntimeError") {
          throw new Error(
            `Stryker mutant ${mutant.id} has unacceptable status ${mutant.status}: ${mutant.status} can never be registered as equivalent`
          )
        }
        deadMatches.set(record, mutant.status)
        return false
      }
      if (record.status !== mutant.status) {
        throw new Error(
          `Stryker mutant ${mutant.id} has unacceptable status ${mutant.status}: its equivalent-registry record is for status ${record.status}`
        )
      }
      if (record.fingerprint !== frontendCandidate({ file, mutant, source }).fingerprint) {
        throw new Error(
          `Stryker mutant ${mutant.id} has unacceptable status ${mutant.status}: the fingerprint of its equivalent-registry record differs (the source around the mutant changed)`
        )
      }
      accepted.add(record)
      return true
    },
    assertNoStaleRecords() {
      const stale = records
        .filter((record) => !accepted.has(record))
        .map((record) =>
          deadMatches.has(record)
            ? `${describeRecord(record)} (the mutant is now ${deadMatches.get(record)})`
            : `${describeRecord(record)} (no such mutant in this run)`
        )
      if (stale.length > 0) {
        throw new Error(
          `Equivalent-mutant registry has ${stale.length} stale record(s):\n${stale.join("\n")}`
        )
      }
    },
    get acceptedCount() {
      return accepted.size
    },
  }
}

const JSON_WHITESPACE = /[ \t\n\r]*/uy
const JSON_NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/uy
const JSON_LITERALS = new Map([
  ["true", true],
  ["false", false],
  ["null", null],
])
const MAX_JSON_DEPTH = 200

class RegistryTextError extends Error {}

/**
 * Parse registry JSON strictly, like `parse_registry_text` in
 * `scripts/quality/mutation_equivalents.py`: duplicate keys, numbers that are not
 * written as plain integers (`2.0`, `1e2`) and integers beyond the safe range are
 * rejected, so both loaders accept exactly the same texts. (`JSON.parse` keeps the
 * last of two equal keys, reads `2.0` as 2 and rounds a huge integer.)
 */
export function parseEquivalentRegistryText(text) {
  let position = 0
  const fail = (message) => {
    throw new RegistryTextError(message)
  }
  const sticky = (pattern) => {
    pattern.lastIndex = position
    const match = pattern.exec(text)
    if (match === null) return null
    position = pattern.lastIndex
    return match[0]
  }
  const skip = () => {
    sticky(JSON_WHITESPACE)
  }
  const expect = (character) => {
    skip()
    if (text[position] !== character) fail(`expected '${character}' at position ${position}`)
    position += 1
  }
  const readString = () => {
    skip()
    const start = position
    if (text[start] !== '"') fail(`expected a string at position ${start}`)
    position += 1
    while (position < text.length && text[position] !== '"') {
      if (text.charCodeAt(position) < 0x20)
        fail(`control character in a string at position ${position}`)
      position += text[position] === "\\" ? 2 : 1
    }
    if (position >= text.length) fail(`unterminated string at position ${start}`)
    position += 1
    try {
      // The token is delimited; JSON.parse checks the escapes and decodes it.
      return JSON.parse(text.slice(start, position))
    } catch (error) {
      throw new RegistryTextError(`invalid string at position ${start}`, { cause: error })
    }
  }
  const readNumber = () => {
    const token = sticky(JSON_NUMBER)
    if (token === null) return fail(`unexpected character at position ${position}`)
    if (/[.eE]/u.test(token)) fail(`numbers must be integers: ${token}`)
    const digits = token.replace(/^-/u, "")
    if (BigInt(digits) > BigInt(Number.MAX_SAFE_INTEGER)) fail(`integer out of range: ${token}`)
    // `+ 0` turns -0 into 0, as an integer is read by the Python loader.
    return Number(token) + 0
  }
  const readValue = (depth) => {
    if (depth > MAX_JSON_DEPTH) fail("nesting exceeds supported depth")
    skip()
    const character = text[position]
    if (character === "{") return readObject(depth)
    if (character === "[") return readArray(depth)
    if (character === '"') return readString()
    if (character === "-" || (character >= "0" && character <= "9")) return readNumber()
    for (const [literal, value] of JSON_LITERALS) {
      if (text.startsWith(literal, position)) {
        position += literal.length
        return value
      }
    }
    return fail(`unexpected character at position ${position}`)
  }
  const readObject = (depth) => {
    position += 1
    const result = {}
    skip()
    if (text[position] === "}") {
      position += 1
      return result
    }
    for (;;) {
      const key = readString()
      expect(":")
      const value = readValue(depth + 1)
      // As in Python's object hook, the first duplicate found is reported once its
      // own value has been read, so nested duplicates are reported first.
      if (Object.hasOwn(result, key)) fail(`duplicate JSON key: ${key}`)
      // Define the property so that a key such as `__proto__` stays an own key.
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
      skip()
      if (text[position] === "}") {
        position += 1
        return result
      }
      expect(",")
    }
  }
  const readArray = (depth) => {
    position += 1
    const result = []
    skip()
    if (text[position] === "]") {
      position += 1
      return result
    }
    for (;;) {
      result.push(readValue(depth + 1))
      skip()
      if (text[position] === "]") {
        position += 1
        return result
      }
      expect(",")
    }
  }

  let value
  try {
    value = readValue(0)
    skip()
    if (position !== text.length) fail(`unexpected data at position ${position}`)
  } catch (error) {
    if (error instanceof RegistryTextError) {
      throw new Error(`invalid mutation registry: ${error.message}`, { cause: error })
    }
    throw error
  }
  if (!isRecord(value)) throw new Error("mutation registry must be an object")
  return value
}

/** Read the registry file; validation happens where the registry is used. */
export async function loadEquivalentRegistry(root = repositoryRoot) {
  const text = await readFile(path.join(root, EQUIVALENT_REGISTRY_FILE), "utf8")
  return parseEquivalentRegistryText(text)
}

/** The validation day of a run: the UTC date of its timestamp. */
export function utcDay(timestamp) {
  if (typeof timestamp !== "string" && !(timestamp instanceof Date)) {
    throw new TypeError("timestamp must be an ISO string or a Date")
  }
  const instant = new Date(timestamp)
  if (Number.isNaN(instant.getTime())) throw new TypeError("timestamp is not a valid date")
  return instant.toISOString().slice(0, 10)
}
