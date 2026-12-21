import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  findExecutable,
  requestedProjects,
  runsFirefox,
} from "../tests/e2e/utils/virtualDisplay.ts"

const config = (...names) => ({ projects: names.map((name) => ({ name })) })
const allBrowsers = config("chromium", "firefox", "webkit", "mobile-webkit")

test("requestedProjects reads every spelling of the project filter", () => {
  assert.deepEqual(requestedProjects([]), [])
  assert.deepEqual(requestedProjects(["test", "tests/e2e/map-layout.spec.ts"]), [])
  assert.deepEqual(requestedProjects(["test", "--project=firefox"]), ["firefox"])
  assert.deepEqual(requestedProjects(["test", "--project", "firefox"]), ["firefox"])
  assert.deepEqual(requestedProjects(["test", "-p", "firefox"]), ["firefox"])
  assert.deepEqual(requestedProjects(["test", "--project=chromium", "--project=firefox"]), [
    "chromium",
    "firefox",
  ])
  assert.deepEqual(
    requestedProjects(["test", "--project", "chromium", "firefox", "--workers=1", "webkit"]),
    ["chromium", "firefox"]
  )
  assert.deepEqual(
    requestedProjects(["test", "--project", "chromium", "--reporter=line", "firefox"]),
    ["chromium"]
  )
  assert.deepEqual(requestedProjects(["test", "--project=fire*", "--workers=1"]), ["fire*"])
})

test("runsFirefox starts only for a run that includes the Firefox project", () => {
  assert.equal(runsFirefox(allBrowsers, ["test"]), true)
  assert.equal(runsFirefox(allBrowsers, ["test", "tests/e2e/map-layout.spec.ts"]), true)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project=firefox"]), true)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project", "firefox"]), true)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project=Firefox"]), true)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project=chromium", "--project=firefox"]), true)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project", "webkit", "firefox"]), true)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project=fire*"]), true)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project=*"]), true)

  assert.equal(runsFirefox(allBrowsers, ["test", "--project=chromium"]), false)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project", "webkit"]), false)
  assert.equal(runsFirefox(allBrowsers, ["test", "--project=chromium", "--project=webkit"]), false)
  assert.equal(runsFirefox(allBrowsers, ["test", "-p", "mobile-webkit", "--workers=1"]), false)
  // Without a Firefox project there is nothing to give a display to.
  assert.equal(runsFirefox(config("chromium", "webkit"), ["test"]), false)
  assert.equal(runsFirefox(config("chromium"), ["test", "--project=firefox"]), false)
})

test("findExecutable finds an executable file on the search path like command -v", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "virtual-display-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const empty = path.join(root, "empty")
  const directory = path.join(root, "directory")
  const first = path.join(root, "first")
  const second = path.join(root, "second")
  await Promise.all(
    [empty, path.join(directory, "Xvfb"), first, second].map((dir) =>
      mkdir(dir, { recursive: true })
    )
  )
  for (const dir of [first, second]) {
    const file = path.join(dir, "Xvfb")
    await writeFile(file, "#!/bin/sh\n")
    await chmod(file, 0o755)
  }

  const searchPath = [empty, "", directory, first, second].join(path.delimiter)
  assert.equal(findExecutable("Xvfb", searchPath), path.join(first, "Xvfb"))
  assert.equal(
    findExecutable("Xvfb", [second, first].join(path.delimiter)),
    path.join(second, "Xvfb")
  )
  assert.equal(findExecutable("Xvfb", [empty, directory].join(path.delimiter)), undefined)
  assert.equal(findExecutable("Xvfb", ""), undefined)
  assert.equal(findExecutable("missing-binary", searchPath), undefined)
})
