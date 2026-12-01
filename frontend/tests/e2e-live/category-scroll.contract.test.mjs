import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join } from "node:path"
import process from "node:process"
import test from "node:test"
import { URL } from "node:url"

test("category probe retains an observed reset even after the scroll position recovers", async () => {
  const text = await readFile(new URL("./category-scroll.ts", import.meta.url), "utf8")
  const ts = createRequire(join(process.cwd(), "package.json"))("typescript")
  const source = ts.createSourceFile("category-scroll.ts", text, ts.ScriptTarget.Latest, true)
  const names = ["startScrollProbe", "stopScrollProbe"]
  const helpers = source.statements.filter(
    (statement) =>
      ts.isFunctionDeclaration(statement) && statement.name && names.includes(statement.name.text)
  )
  assert.deepEqual(
    helpers.map((helper) => helper.name.text),
    names
  )
  const compiled = ts.transpileModule(
    `${helpers.map((helper) => helper.getText(source)).join("\n")}\nmodule.exports = { startScrollProbe, stopScrollProbe }`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText
  const loaded = { exports: {} }
  new Function("module", "exports", compiled)(loaded, loaded.exports)

  const originalWindow = globalThis.window
  const originalRaf = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame
  const scheduled = new Map()
  let nextFrame = 1
  let scrollListener
  const fakeWindow = {
    scrollY: 40,
    addEventListener(type, callback, options) {
      assert.equal(type, "scroll")
      assert.deepEqual(options, { passive: true })
      scrollListener = callback
    },
    removeEventListener(type, callback) {
      assert.equal(type, "scroll")
      assert.equal(callback, scrollListener)
      scrollListener = undefined
    },
  }
  globalThis.window = fakeWindow
  globalThis.requestAnimationFrame = (callback) => {
    const id = nextFrame++
    scheduled.set(id, callback)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => scheduled.delete(id)
  const page = { evaluate: async (callback) => callback() }
  try {
    await loaded.exports.startScrollProbe(page)
    const frame = scheduled.get(1)
    scheduled.delete(1)
    frame()
    fakeWindow.scrollY = 0
    scrollListener()
    fakeWindow.scrollY = 40
    assert.deepEqual(await loaded.exports.stopScrollProbe(page), {
      minScrollY: 0,
      frames: 1,
      scrollEvents: 1,
    })
    assert.equal(scheduled.size, 0)
    assert.equal(scrollListener, undefined)
    assert.equal("__liveCategoryScrollProbe" in fakeWindow, false)
  } finally {
    if (originalWindow === undefined) delete globalThis.window
    else globalThis.window = originalWindow
    if (originalRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = originalRaf
    if (originalCancel === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = originalCancel
  }
})
