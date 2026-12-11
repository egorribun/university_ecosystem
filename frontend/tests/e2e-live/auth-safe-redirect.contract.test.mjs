import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { fileURLToPath, URL } from "node:url"
import test from "node:test"
import { runInThisContext } from "node:vm"
import typescript from "typescript"

const specUrl = new URL("./auth-safe-redirect.live.spec.ts", import.meta.url)
const logoutSpecUrl = new URL("./auth-logout.live.spec.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)
const [spec, logoutSpec, config] = await Promise.all([
  readFile(specUrl, "utf8"),
  readFile(logoutSpecUrl, "utf8"),
  readFile(configUrl, "utf8"),
])
const compiled = typescript.transpileModule(spec, {
  compilerOptions: {
    module: typescript.ModuleKind.CommonJS,
    target: typescript.ScriptTarget.ES2022,
  },
}).outputText

const origin = "https://owned.example.invalid"
const cases = [
  ["an absolute external URL", "https://redirect-target.invalid/landing"],
  ["a protocol-relative URL", "//redirect-target.invalid/landing"],
  [
    "a slash-backslash URL normalized as an external URL by browsers",
    "/\\redirect-target.invalid/landing",
  ],
]

// Execute the registered live callbacks against a controlled page; this proves
// their wiring and assertions, not a live backend or browser's redirect behavior.
function scenario(
  index,
  { destination = `${origin}/dashboard`, stripQuery = false, afterUrlCheck } = {}
) {
  const student = { email: "student@example.invalid", password: randomUUID() }
  const events = []
  const callbacks = []
  let currentUrl
  const email = {
    async fill(value) {
      events.push(["fill", "email", value])
    },
  }
  const password = {
    async fill(value) {
      events.push(["fill", "password", value])
    },
  }
  const submit = {
    async click() {
      events.push(["click", "login"])
      currentUrl = destination
    },
  }
  const page = {
    async goto(path) {
      events.push(["goto", path])
      const url = new URL(path, origin)
      if (stripQuery) url.searchParams.delete("redirect")
      currentUrl = url.href
    },
    url: () => currentUrl,
    getByRole(role, options) {
      if (role === "textbox") {
        assert.deepEqual(options, { name: "Email" })
        return email
      }
      assert.equal(role, "button")
      assert.deepEqual(options, { name: "Войти" })
      return submit
    },
    getByLabel(name, options) {
      assert.equal(name, "Пароль")
      assert.deepEqual(options, { exact: true })
      return password
    },
  }
  function fakeExpect(actual) {
    return {
      toBe(expected) {
        events.push(["equal", actual, expected])
        assert.equal(actual, expected)
      },
      async toBeVisible() {
        assert.equal(actual, email)
        events.push(["visible", "email"])
      },
      async toHaveURL(expected) {
        assert.equal(actual, page)
        events.push(["url", page.url(), expected])
        assert.equal(page.url(), expected)
        if (afterUrlCheck) currentUrl = afterUrlCheck
      },
    }
  }
  const fixture = {
    expect: fakeExpect,
    ROLES: { student },
    loginPasswordForRole(role) {
      assert.equal(role, "student")
      return student.password
    },
    test(name, callback) {
      callbacks.push({ name, callback })
    },
  }
  const load = runInThisContext(`(function(exports, require) {\n${compiled}\n})`, {
    filename: fileURLToPath(specUrl),
  })
  load({}, (id) => {
    assert.equal(id, "./fixtures", `unexpected scenario dependency: ${id}`)
    return fixture
  })
  assert.deepEqual(
    callbacks.map(({ name }) => name),
    cases.map(([label]) => `seeded login keeps ${label} on the same origin`)
  )
  return { events, student, run: () => callbacks[index].callback({ page }) }
}

test("safe-redirect config and no-mock policy guards remain in place", () => {
  assert.match(config, /testDir:\s*["']\.\/tests\/e2e-live["']/u)
  assert.match(config, /testMatch:\s*\/\.\*\\\.live\\\.spec\\\.ts\$\//u)
  assert.doesNotMatch(
    spec,
    /\b(?:loginAs|loginWith|submitLogin)\s*\(/u,
    "the redirect query must survive until the actual login form submits"
  )
  assert.doesNotMatch(
    spec,
    /page\.route|routeWebSocket|useMockApi|vi\.mock|page\.request/u,
    "the live safe-redirect check must use the real backend without network mocks"
  )
})

test("the live sign-out lands on the login form by its exact Email field name", () => {
  // The login field's accessible name is the auth:fields.email label, "Email";
  // an inexact or stale name would match nothing and fail only on the stand.
  const emailFields = [...logoutSpec.matchAll(/\.getByRole\("textbox", (\{[^}]*\})\)/gu)]
  assert.deepEqual(
    emailFields.map(([, options]) => options),
    ['{ name: "Email", exact: true }', '{ name: "Email", exact: true }'],
    "the signed-out tab and its sibling must each show the login Email field"
  )
  assert.doesNotMatch(logoutSpec, /E-mail/u)
})

test("a chosen live sign-out sends this tab and its sibling to the plain login page", () => {
  // Only a session that expired or was refused keeps a return page; a sign-out
  // chosen in one tab sends every tab to /login without ?redirect.
  const landings = [
    ...logoutSpec.matchAll(/await expect\((page|sibling)\)\.toHaveURL\(([^\n]*)\)\n/gu),
  ].map(([, tab, url]) => [tab, url])
  const plainLogin = 'new URL("/login", origin).href'
  assert.deepEqual(landings, [
    ["page", plainLogin],
    ["sibling", plainLogin],
  ])
  assert.doesNotMatch(logoutSpec, /toHaveURL\(\s*\//u, "no tab may land on a looser login pattern")
  assert.doesNotMatch(logoutSpec, /redirect=/u)
})

test("the live sign-out checks Clear-Site-Data where the browser keeps it, and its effect", () => {
  // Chromium acts on Clear-Site-Data in its network stack and strips it from the
  // response headers it gives the page, so Playwright's provisional headers()
  // never carry it, on secure and insecure origins alike. Only the raw network
  // headers do, and only for a response no service worker rebuilt.
  assert.doesNotMatch(
    logoutSpec,
    /\.headers\(\)\s*\[\s*["']clear-site-data["']\s*\]/iu,
    "the provisional response headers never carry Clear-Site-Data"
  )
  const settled = logoutSpec.indexOf("const logout = await logoutResponse")
  const leaves = logoutSpec.indexOf("// A sign-out chosen here", settled)
  assert.ok(settled > 0 && leaves > settled, "the logout response check precedes the landing")
  const responseChecks = logoutSpec.slice(settled, leaves)
  const expectations = [
    /expect\(logout\.status\(\),[^)]*\)\.toBe\(200\)/u,
    /expect\(logout\.fromServiceWorker\(\),[^)]*\)\.toBe\(false\)/u,
    /expect\(\s*await logout\.headerValue\("clear-site-data"\),[^)]*\)\.toContain\(\s*'"storage"'\s*\)/u,
    /\.poll\(\s*\(\) =>\s*page\.evaluate\(\(key\) => window\.localStorage\.getItem\(key\), STORAGE_PROBE_KEY\)[\s\S]*?\.toBeNull\(\)/u,
  ]
  const positions = expectations.map((pattern) => responseChecks.search(pattern))
  assert.ok(
    positions.every((position) => position >= 0),
    "the confirmed response is the page's own, carries storage clearing, and clears storage"
  )
  assert.deepEqual(
    positions,
    [...positions].sort((left, right) => left - right),
    "the storage check follows the response checks"
  )

  // The probe exists in the origin's storage before the sign-out starts.
  const planted = logoutSpec.search(
    /await page\.evaluate\(\(key\) => window\.localStorage\.setItem\(key, "[^"]+"\), STORAGE_PROBE_KEY\)/u
  )
  assert.ok(planted > 0 && planted < logoutSpec.indexOf("await signOut.click()"))
  assert.match(logoutSpec, /^const STORAGE_PROBE_KEY = "[a-z-]+"$/mu)
})

test("each live callback submits the seeded form and checks its hostile target and landing", async () => {
  for (const [index, [, target]] of cases.entries()) {
    const { events, student, run } = scenario(index)
    await run()
    assert.deepEqual(events, [
      ["goto", `/login?redirect=${encodeURIComponent(target)}`],
      ["equal", "/login", "/login"],
      ["equal", target, target],
      ["visible", "email"],
      ["fill", "email", student.email],
      ["fill", "password", student.password],
      ["click", "login"],
      ["url", `${origin}/dashboard`, `${origin}/dashboard`],
      ["equal", origin, origin],
    ])
  }
})

test("each live callback rejects a lost query, wrong landing, and subsequent origin escape", async () => {
  for (const [index, [, target]] of cases.entries()) {
    await assert.rejects(scenario(index, { stripQuery: true }).run(), {
      name: "AssertionError",
      actual: null,
      expected: target,
    })
    await assert.rejects(scenario(index, { destination: `${origin}/profile` }).run(), {
      name: "AssertionError",
      actual: `${origin}/profile`,
      expected: `${origin}/dashboard`,
    })
    await assert.rejects(
      scenario(index, { destination: "https://redirect-target.invalid/landing" }).run(),
      {
        name: "AssertionError",
        actual: "https://redirect-target.invalid/landing",
        expected: `${origin}/dashboard`,
      }
    )
    await assert.rejects(
      scenario(index, { afterUrlCheck: "https://redirect-target.invalid/landing" }).run(),
      {
        name: "AssertionError",
        actual: "https://redirect-target.invalid",
        expected: origin,
      }
    )
  }
})
