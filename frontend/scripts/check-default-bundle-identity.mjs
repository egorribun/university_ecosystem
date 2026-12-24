// Proves that the default build (no VITE_LHCI) carries no test-only sign-in.
// Code behind VITE_LHCI and VITE_LHCI_SIGNED_IN_AUTH_PAGES only exists next to
// the synthetic user, whose literals survive minification. The Lighthouse and
// URL-state builds contain them by design: run this on a default build only.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const MARKERS = ["lhci-mock-user", "LHCI Test User"]
// A literal of the same auth code that every build keeps: without it the folder
// is not the built application and the check would pass on nothing.
const CONTROL = "ssr-stub"

const dist = process.argv[2] ?? "dist"
const failures = []

for (const bundle of ["client", "server"]) {
  const root = join(dist, bundle)
  let sawControl = false
  for (const file of readdirSync(root, { recursive: true })) {
    // Source maps carry the sources, including the code the build removed.
    if (!/\.(?:js|mjs|cjs|html)$/u.test(file)) continue
    const text = readFileSync(join(root, file), "utf8")
    sawControl ||= text.includes(CONTROL)
    for (const marker of MARKERS) {
      if (text.includes(marker)) failures.push(`${bundle}/${file}: contains "${marker}"`)
    }
  }
  if (!sawControl) failures.push(`${bundle}: "${CONTROL}" not found, not a built application`)
}

if (failures.length > 0) {
  console.error(failures.join("\n"))
  process.exit(1)
}
console.log(`No test-only sign-in in ${dist}/client and ${dist}/server.`)
