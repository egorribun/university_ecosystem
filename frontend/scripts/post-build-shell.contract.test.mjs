import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const scriptPath = fileURLToPath(new URL("./post-build-shell.mjs", import.meta.url))
const shellHtml = "<html><head></head><body><main>test shell</main></body></html>"

async function writeShell(root, relativePath) {
  const shellPath = path.join(root, relativePath)
  await mkdir(path.dirname(shellPath), { recursive: true })
  await writeFile(shellPath, shellHtml, "utf8")
  return shellPath
}

function runPostBuildShell(cwd) {
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, VITE_LHCI: "false" },
  })
  assert.equal(result.error, undefined, result.error?.message)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test("post-build processes the current dist/client shell ahead of stale Nitro output", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "post-build-shell-precedence-"))
  try {
    const staleShell = await writeShell(temporaryRoot, ".output/public/_shell.html")
    const currentShell = await writeShell(temporaryRoot, "dist/client/_shell.html")

    const output = runPostBuildShell(temporaryRoot)

    assert.match(output, /dist[\\/]client[\\/]_shell\.html/u)
    assert.match(await readFile(currentShell, "utf8"), /data-render-mode="static-spa"/u)
    assert.equal(await readFile(staleShell, "utf8"), shellHtml)
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true })
  }
})

test("post-build retains the Nitro shell fallback when no current Vite shell exists", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "post-build-shell-fallback-"))
  try {
    const fallbackShell = await writeShell(temporaryRoot, ".output/public/_shell.html")

    const output = runPostBuildShell(temporaryRoot)

    assert.match(output, /\.output[\\/]public[\\/]_shell\.html/u)
    assert.match(await readFile(fallbackShell, "utf8"), /data-render-mode="static-spa"/u)
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true })
  }
})

test("post-build writes the 404 document with the build's Onest, logo and nonce markers", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "post-build-shell-not-found-"))
  try {
    await writeShell(temporaryRoot, "dist/client/_shell.html")
    const assetsDir = path.join(temporaryRoot, "dist", "client", "assets")
    await mkdir(assetsDir, { recursive: true })
    for (const asset of [
      "onest-cyrillic-wght-normal-C1a2.woff2",
      "onest-latin-wght-normal-L3b4.woff2",
      "onest-latin-ext-wght-normal-X5c6.woff2",
      "guu_logo-G7d8.png",
      "index-I9e0.js",
    ]) {
      await writeFile(path.join(assetsDir, asset), "")
    }

    const output = runPostBuildShell(temporaryRoot)
    const notFound = await readFile(
      path.join(temporaryRoot, "dist", "client", "not-found.html"),
      "utf8"
    )

    assert.match(output, /generated lightweight 404 document/u)
    assert.match(notFound, /<html lang="ru" data-not-found-page>/u)
    assert.match(notFound, /url\("\/assets\/onest-cyrillic-wght-normal-C1a2\.woff2"\)/u)
    assert.match(notFound, /url\("\/assets\/onest-latin-wght-normal-L3b4\.woff2"\)/u)
    assert.doesNotMatch(notFound, /latin-ext|index-I9e0/u)
    assert.match(notFound, /<img src="\/assets\/guu_logo-G7d8\.png" alt=""/u)
    // Both controlled scripts, and only they, carry the per-request nonce marker.
    assert.deepEqual(notFound.match(/<script\b[^>]*>/giu), [
      '<script nonce="__CSP_NONCE__" src="/theme-init.js">',
      '<script nonce="__CSP_NONCE__" type="module" src="/not-found-i18n.js" defer blocking="render">',
    ])
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true })
  }
})

test("post-build falls back to the public logo and the platform font without build assets", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "post-build-shell-not-found-bare-"))
  try {
    await writeShell(temporaryRoot, "dist/client/_shell.html")

    runPostBuildShell(temporaryRoot)
    const notFound = await readFile(
      path.join(temporaryRoot, "dist", "client", "not-found.html"),
      "utf8"
    )

    assert.match(notFound, /<img src="\/guu_logo\.png" alt=""/u)
    assert.doesNotMatch(notFound, /@font-face/u)
    assert.equal((notFound.match(/nonce="__CSP_NONCE__"/gu) ?? []).length, 2)
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true })
  }
})

test("post-build shell and root route do not reference the removed withFontPreload plugin", async () => {
  const rootRoutePath = fileURLToPath(new URL("../src/routes/__root.tsx", import.meta.url))
  const [postBuildSource, rootRouteSource] = await Promise.all([
    readFile(scriptPath, "utf8"),
    readFile(rootRoutePath, "utf8"),
  ])

  assert.doesNotMatch(postBuildSource, /\bwithFontPreload\b/u)
  assert.doesNotMatch(rootRouteSource, /\bwithFontPreload\b/u)
})
