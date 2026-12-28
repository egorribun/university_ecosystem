import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Paths — fix: token sources live in BOTH `partials/` (shared
// motion primitives) and `tokens/` (feature-scoped activity/schedule/
// news/events/map token sheets). The old sync-tokens only read partials/
// which silently truncated `src/theme/tokens.ts` to a handful of exports on
// every `npm run build` (build-orchestrated.mjs calls sync-tokens before vite build).
const PARTIALS_DIR = path.resolve(__dirname, "../src/styles/partials")
const TOKENS_DIR = path.resolve(__dirname, "../src/styles/tokens")
const TOKENS_TS_PATH = path.resolve(__dirname, "../src/theme/tokens.ts")

console.log("🔄 Starting Token Synchronization...")

// 1. Parse CSS content to extract variables
function extractVariablesFromDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    console.error(`❌ Directory not found: ${dirPath}`)
    process.exit(1)
  }

  const files = fs.readdirSync(dirPath).filter((file) => file.endsWith(".css"))
  const variables = new Map()
  const variableRegex = /--([a-zA-Z0-9-]+):\s*([^;]+);/g

  files.forEach((file) => {
    const filePath = path.join(dirPath, file)
    const content = fs.readFileSync(filePath, "utf-8")
    let match
    while ((match = variableRegex.exec(content)) !== null) {
      const [, name, value] = match
      variables.set(name, value.trim())
    }
  })

  return variables
}
const themeVars = extractVariablesFromDir(PARTIALS_DIR)
if (fs.existsSync(TOKENS_DIR)) {
  const additional = extractVariablesFromDir(TOKENS_DIR)
  for (const [name, value] of additional) {
    // Later definitions win — matches CSS cascade order (tokens/ loaded after partials/).
    themeVars.set(name, value)
  }
  console.log(`✅ Found ${themeVars.size} CSS variables in partials/ + tokens/`)
} else {
  console.log(`✅ Found ${themeVars.size} CSS variables in ${PARTIALS_DIR}`)
}

// 2. Define Groups and their prefixes/logic
// This mapping defines which CSS variables go into which TS export object
const GROUPS = [
  {
    name: "breakpoints",
    pattern: /^breakpoint-/, // Not currently in theme.css, handled below manually or via naming convention if added
    // If usage strictly follows manual breakpoints in tokens.ts, we might need to preserve them or add them to CSS.
    // Current CSS doesn't have --breakpoint-*. We will stick to the manual definition for now or generated if found.
    isManual: true,
  },
  {
    name: "motion",
    pattern: /^motion-/,
    transformKey: (k) => {
      // Map css vars to legacy token names
      const suffix = k.replace("motion-", "")
      // Special mappings to match existing tokens.ts
      if (suffix === "stagger-medium") return "staggerDelay"
      if (suffix === "duration-fast") return "durationFast"
      if (suffix === "duration-medium") return "durationMedium"
      if (suffix === "nav-transition") return "navTransition"

      // Convert kebab-case to camelCase for others
      return suffix.replace(/-./g, (x) => x[1].toUpperCase())
    },
    valueTransform: (k, value) => {
      // If the value is a time string (e.g. 0.2s), parse it to a number
      if (typeof value === "string" && value.endsWith("s")) {
        const num = parseFloat(value)
        if (!isNaN(num)) return num
      }
      return value
    },
    // We want raw values, not var(--...) wrappers for these numbers
    raw: true,
  },
]

// 3. Generate Content
let output = `// -----------------------------------------------------------------------------
// TOKENS.TS
// -----------------------------------------------------------------------------
// This file is a strict TypeScript mirror of the CSS variables defined in
// \`src/styles/partials/\` and \`src/styles/tokens/\`. It is used for JS-based
// styling (e.g., Framer Motion).
//
// ⚠️  WARNING: DO NOT EDIT VALUES HERE MANUALLY.
//     Change the CSS token layers first, then run \`npm run tokens:sync\`.
// -----------------------------------------------------------------------------

`

GROUPS.forEach((group) => {
  if (group.name === "breakpoints") {
    // Breakpoints manual block
    output += `export const breakpoints = {
  small: "640px",
  mobile: "768px",
  content: "900px",
  tablet: "1024px",
  dashboard: "1100px",
  storiesInHero: "1220px",
  desktop: "1280px",
  wide: "1350px",
  ultrawide: "1730px",
} as const\n\n`
    return
  }

  const entries = []

  // Find matching vars
  for (const [key, rawValue] of themeVars.entries()) {
    if (group.pattern.test(key)) {
      const jsKey = group.transformKey(key)
      if (jsKey) {
        let jsValue
        if (group.raw) {
          // Pass the raw value from map (e.g. "0.2s") to transform
          jsValue = group.valueTransform(key, rawValue)
        } else {
          jsValue = group.valueTransform(key)
        }

        // Check if key already exists to prevent duplicates
        if (!entries.some((e) => e.key === jsKey)) {
          entries.push({ key: jsKey, value: jsValue })
        }
      }
    }
  }

  // Sort by Unicode code points rather than the host locale.  `localeCompare`
  // is platform/locale dependent (notably between Windows and Linux), which
  // can make the generated mirror drift only in CI even when CSS is identical.
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

  if (entries.length === 0) {
    output += `export const ${group.name} = {} as const\n\n`
  } else {
    output += `export const ${group.name} = {\n`

    entries.forEach(({ key, value }) => {
      // Quote keys if they start with number or invalid chars
      const safeKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : `"${key}"`

      // If value is a string, quote it. If number, don't.
      if (typeof value === "string") {
        output += `  ${safeKey}: "${value}",\n`
      } else {
        output += `  ${safeKey}: ${value},\n`
      }
    })

    output += `} as const\n\n`
  }
})

// 4. Write File
fs.writeFileSync(TOKENS_TS_PATH, output.trim() + "\n", "utf-8")
console.log(`✅ Generated tokens.ts at ${TOKENS_TS_PATH}`)
console.log("✨ Token synchronization complete.")
