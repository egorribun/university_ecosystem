import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import process from "node:process"
import { fileURLToPath, URL } from "node:url"
import test from "node:test"
import {
  htmlInjectionPayloads,
  literalRenderVerdict,
  markerFromUuid,
} from "./chat-xss-render.decisions.mjs"

const SPEC_FILE = "chat-xss-render.live.spec.ts"
const specUrl = new URL(`./${SPEC_FILE}`, import.meta.url)
const chatWindowUrl = new URL("../../src/components/messenger/ChatWindow.tsx", import.meta.url)
const chatAreaUrl = new URL("../../src/components/messenger/ChatArea.tsx", import.meta.url)
const newChatUrl = new URL("../../src/components/messenger/NewChatModal.tsx", import.meta.url)
const messengerLocaleUrl = new URL("../../src/i18n/locales/ru/messenger.json", import.meta.url)
const userModelUrl = new URL("../../../app/models/users.py", import.meta.url)

// R74: user-controlled chat text and display names must render as text. The payloads and
// the verdict are the same functions the live spec applies to the real DOM.

test("markers are short, unique-per-UUID and searchable", () => {
  assert.equal(markerFromUuid("0F1E2D3C-4B5A-4978-8695-A4B3C2D1E0F9"), "xss0f1e2d3c4b5a")
  assert.notEqual(
    markerFromUuid("00000000-0000-4000-8000-000000000001"),
    markerFromUuid("00000000-0001-4000-8000-000000000001")
  )
  const undashed = "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9".replaceAll("-", "")
  for (const value of [undefined, "", "not-a-uuid", undashed]) {
    assert.throws(() => markerFromUuid(value), TypeError, `accepted ${String(value)}`)
  }
})

test("both payloads carry an image error handler and an inline script tagged by the marker", async () => {
  const marker = markerFromUuid("0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9")
  const payloads = htmlInjectionPayloads(marker)
  for (const text of [payloads.displayName, payloads.message]) {
    assert.match(text, /<img src=x onerror=alert\('xss0f1e2d3c4b5a-(?:name|message)'\)>/u)
    assert.match(text, /<script>alert\('xss0f1e2d3c4b5a-(?:name|message)-script'\)<\/script>/u)
    assert.ok(text.includes(marker), "the user search must find the payload by its marker")
  }
  assert.deepEqual(payloads.handlerFragments, ["xss0f1e2d3c4b5a-name", "xss0f1e2d3c4b5a-message"])
  assert.deepEqual(payloads.scriptBodies, [
    "alert('xss0f1e2d3c4b5a-name-script')",
    "alert('xss0f1e2d3c4b5a-message-script')",
  ])
  // The display name must fit the stored profile column without truncation.
  const userModel = await readFile(userModelUrl, "utf8")
  const limit = Number(
    userModel.match(/full_name: Mapped\[str \| None\] = mapped_column\(String\((\d+)\)/u)?.[1]
  )
  assert.ok(Number.isSafeInteger(limit) && payloads.displayName.length <= limit)
  for (const invalid of [undefined, "", "xss", "XSS0f1e2d3c4b5a", "xss0f1e2d3c4b5"]) {
    assert.throws(() => htmlInjectionPayloads(invalid), TypeError, `accepted ${String(invalid)}`)
  }
})

test("only a dialog-free DOM without payload-created elements is literal rendering", () => {
  assert.deepEqual(literalRenderVerdict({ dialogs: [], injectedElements: 0 }), {
    noDialog: true,
    noInjectedElement: true,
  })
  assert.deepEqual(literalRenderVerdict({ dialogs: ["xss"], injectedElements: 0 }), {
    noDialog: false,
    noInjectedElement: true,
  })
  assert.deepEqual(literalRenderVerdict({ dialogs: [], injectedElements: 1 }), {
    noDialog: true,
    noInjectedElement: false,
  })
  for (const observation of [{}, { dialogs: "none", injectedElements: 0.5 }, undefined]) {
    assert.deepEqual(literalRenderVerdict(observation), {
      noDialog: false,
      noInjectedElement: false,
    })
  }
})

test("the asserted surfaces render user text through React text nodes", async () => {
  const [chatWindow, chatArea, newChat, messengerLocale, spec] = await Promise.all([
    readFile(chatWindowUrl, "utf8"),
    readFile(chatAreaUrl, "utf8"),
    readFile(newChatUrl, "utf8"),
    readFile(messengerLocaleUrl, "utf8"),
    readFile(specUrl, "utf8"),
  ])
  assert.match(
    chatWindow,
    /<p className="wrap-break-word leading-relaxed whitespace-pre-wrap">\s*\{message\.text\}/u
  )
  assert.match(
    chatArea,
    /const otherParticipant = activeChat \? getOtherParticipant\(activeChat\) : undefined/u
  )
  assert.match(
    chatArea,
    /<h2 className="[^"]*">\s*\{activeChatDisplay\?\.name \?\? otherParticipant\?\.full_name\}/u
  )
  assert.match(newChat, /role="option"/u)
  assert.match(newChat, /\{user\.full_name\}/u)
  for (const source of [chatWindow, chatArea, newChat]) {
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|SafeHtml/u)
  }
  const messenger = JSON.parse(messengerLocale)
  for (const label of [
    messenger.newChat,
    messenger.searchUsers,
    messenger.typeMessage,
    messenger.aria.sendMessage,
    messenger.aria.messageList,
  ]) {
    assert.ok(spec.includes(`name: "${label}"`), `spec does not assert ${label}`)
  }
})

test("the live scenario stores, renders and probes both payloads without mocks", async () => {
  const spec = await readFile(specUrl, "utf8")
  assert.match(spec, /full_name: student\.fullName/u)
  assert.match(spec, /fullName: payloads\.displayName/u)
  assert.match(spec, /\.fill\(payloads\.message\)/u)
  assert.match(
    spec,
    /expect\(storedMessage\.content, "the backend stores the payload verbatim"\)\.toBe\(payloads\.message\)/u
  )
  assert.match(
    spec,
    /getByRole\("heading", \{ level: 2, name: payloads\.displayName, exact: true \}\)/u
  )
  assert.match(spec, /viewerLog\.getByText\(payloads\.message, \{ exact: true \}\)/u)
  assert.match(spec, /page\.on\("dialog"/u)
  assert.match(spec, /\.toEqual\(\{ noDialog: true, noInjectedElement: true \}\)/u)
  assert.match(spec, /`\/api\/v1\/chats\/\$\{encodeURIComponent\(chatId\)\}`/u)
  assert.match(spec, /`\/api\/v1\/users\/\$\{encodeURIComponent\(student\.id\)\}`/u)
  assert.doesNotMatch(spec, /page\.route\(|route\.fulfill\(|routeWebSocket|addInitScript/u)
  assert.doesNotMatch(spec, /loginAs\(page, "student"\)|waitForTimeout/u)
})

test("the live acceptance is collected and marked runnable in both Playwright projects", () => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url))
  const cli = fileURLToPath(new URL("../../node_modules/@playwright/test/cli.js", import.meta.url))
  // Listing loads the real fixtures and config without connecting to a live stand.
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "test",
      "--config=playwright.live.config.ts",
      `tests/e2e-live/${SPEC_FILE}`,
      "--list",
      "--forbid-only",
      "--reporter=json",
    ],
    {
      cwd,
      env: {
        ...process.env,
        TEST_PASSWORD: "p".repeat(24),
        LIVE_MAILPIT_URL: "http://127.0.0.1:25000",
      },
      encoding: "utf8",
      timeout: 30_000,
    }
  )
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  const tests = []
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (spec.file === SPEC_FILE) tests.push(...spec.tests)
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites) walk(suite)
  assert.deepEqual(tests.map((entry) => entry.projectName).sort(), ["desktop", "mobile"])
  for (const entry of tests) {
    assert.equal(entry.expectedStatus, "passed")
    assert.deepEqual(entry.annotations, [])
  }
})
