import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { setImmediate as settled } from "node:timers/promises"
import { URL } from "node:url"
import { observeNewChat, reportNewChatFailure } from "./messenger-new-chat-diagnostic.ts"

const specUrl = new URL("./messenger-reconnect-ordering.live.spec.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)

test("live direct-message reconnect proves ordered, exactly-once replay for unique users", async () => {
  let spec
  try {
    spec = await readFile(specUrl, "utf8")
  } catch {
    assert.fail("a dedicated live direct-message reconnect-ordering scenario must exist")
  }

  const config = await readFile(configUrl, "utf8")
  const requireMatch = (pattern, message, source = spec) => assert.ok(pattern.test(source), message)

  requireMatch(/testDir:\s*["']\.\/tests\/e2e-live["']/u, "the live config owns this spec", config)
  requireMatch(/testMatch:\s*\/\.\*\\\.live\\\.spec\\\.ts\$\//u, "the spec is discoverable", config)
  requireMatch(
    /test\.use\(\{\s*trace:\s*["']off["'],\s*screenshot:\s*["']off["']/u,
    "live chat payloads and login requests are excluded from traces"
  )
  requireMatch(/randomUUID\(\)/u, "each run uses a fresh identity")
  requireMatch(/live-messenger-reconnect-sender-/u, "sender identity is unique per run")
  requireMatch(/live-messenger-reconnect-receiver-/u, "receiver identity is unique per run")
  requireMatch(/stubBreachedPasswordLookup/u, "password checks stay inside the test")
  requireMatch(/pathname\.endsWith\(["']\/auth\/register["']\)/u, "users register in the live app")
  requireMatch(/\/api\/v1\/users\/me/u, "both logged-in identities are confirmed")
  requireMatch(
    /new Set\(\[sender\.id, receiver\.id\]\)\.size\)\.toBe\(2\)/u,
    "sender and receiver are distinct generated users"
  )

  requireMatch(/newContext\(/u, "the receiver has an isolated browser context")
  requireMatch(/page\.on\(["']websocket["']/u, "the scenario observes the real WebSocket")
  requireMatch(/socket\.on\(["']framesent["']/u, "room joins are observed on the socket")
  requireMatch(/socket\.on\(["']framereceived["']/u, "message frames are observed on the socket")
  requireMatch(
    /admission: createRoomAdmissionObserver\(\)/u,
    "each observed socket tracks the hub's room admission ACK"
  )
  requireMatch(
    /admittedToRoom\(receiverSocket, activeChatId\)\)\.toBe\(true\)\s+const baseline = await sendLiveMessage\(/u,
    "the baseline is sent only after the hub admits the receiver to the room"
  )
  requireMatch(
    /admittedToRoom\(receiverSocket, activeChatId\)\)\.toBe\(true\)\s+const afterReconnect = await sendLiveMessage\(/u,
    "the post-reconnect message waits for the reconnected socket's admission"
  )
  requireMatch(/setOffline\(true\)/u, "the real receiver transport is disconnected")
  requireMatch(/setOffline\(false\)/u, "the receiver transport is reconnected")
  requireMatch(/navigator\.onLine/u, "the browser confirms its offline state")
  requireMatch(/\/api\/v1\/chats\/\$\{chatId\}\/messages/u, "DM messages use the live API")

  requireMatch(
    /const offlineMessages = \[[\s\S]*?sendLiveMessage\([\s\S]*?offlineMessageIds/u,
    "multiple distinct messages are sent only after the receiver disconnects"
  )
  requireMatch(
    /replayedFrames\.map\(\(message\) => message\.id\)\)\.toEqual\(offlineMessageIds\)/u,
    "the missed messages must be replayed in their send order"
  )
  requireMatch(
    /new Set\(replayedFrames\.map\(\(message\) => message\.id\)\)\.size\)\.toBe\(offlineMessageIds\.length\)/u,
    "the replay set must contain no duplicate ids"
  )
  requireMatch(
    /replayedFrames\.every\(\(message\) => message\.replayed\)\)\.toBe\(true\)/u,
    "the observed WebSocket frames must be marked as replayed"
  )
  requireMatch(
    /baselineSequence\)\.toBeLessThan\(replaySequences\[0\]!\)/u,
    "replay follows the baseline"
  )
  requireMatch(
    /replaySequences\[0\]!\)\.toBeLessThan\(replaySequences\[1\]!\)/u,
    "replay sequence is ordered"
  )
  requireMatch(
    /allTestDeliveries\.map\(\(message\) => message\.id\)\)\.toEqual\(expectedMessageIds\)/u,
    "baseline, replay, and post-reconnect frames are observed in send order"
  )
  requireMatch(
    /allTestDeliveries\)\.toHaveLength\(expectedMessageIds\.length\)/u,
    "baseline, replay, and post-reconnect frames have no duplicates or omissions"
  )
  requireMatch(
    /receiverLog\.getByText\(message\.content,\s*\{\s*exact:\s*true\s*\}\)\)\.toHaveCount\(1\)/u,
    "each replayed message appears once in the receiver UI"
  )

  requireMatch(/deleteOwnedLiveMessage\(/u, "messages are removed through sender-owned UI actions")
  requireMatch(/deleteOnlyCreatedChat\(/u, "cleanup deletes only the generated direct chat")
  requireMatch(/deleteOnlyCreatedAccount\(/u, "cleanup deletes only generated accounts")
  requireMatch(/X-CSRF-Token/u, "administrative cleanup is CSRF protected")
  assert.doesNotMatch(spec, /useMockApi|page\.route\(|routeWebSocket\(|fulfill\(/u)
})

const receiver = "Receiver-private-marker"
const desktop = { project: { name: "desktop" }, retry: 0 }

const response = (path, status, body, method = "GET") => ({
  url: () => `https://stand-private-marker${path}`,
  status: () => status,
  request: () => ({ method: () => method }),
  json: async () => {
    if (body instanceof Error) throw body
    return body
  },
})

function page(counts = {}, value = receiver) {
  let listener
  const locator = (count, extra = {}) => ({ count: async () => count, ...extra })
  return {
    on: (_event, callback) => {
      listener = callback
    },
    answer: (...args) => listener(response(...args)),
    getByRole: (role) => {
      if (role === "textbox") {
        return locator(counts.fields ?? 1, { inputValue: async () => value })
      }
      if (role === "option") {
        return locator(counts.options ?? 0, {
          filter: () => locator(counts.matching ?? 0),
        })
      }
      return locator(counts.dialogs ?? 1, {
        getByRole: (inside) => locator(inside === "alert" ? 1 : 2),
      })
    },
  }
}

async function report(target, observation, identity = desktop) {
  const lines = []
  await reportNewChatFailure(target, observation, receiver, identity, (line) => lines.push(line))
  return lines
}

test("the record holds counts and status codes, never names or addresses", async () => {
  const target = page({ options: 40 })
  const observation = observeNewChat(target)
  target.answer("/api/v1/users/me", 200, { id: "id-private-marker" })
  observation.dialogOpened()
  target.answer("/api/v1/users/me", 503, {})
  target.answer("/api/v1/users?limit=10&full_name=x", 200, [{ full_name: receiver }])
  target.answer("/api/v1/users?limit=10&full_name=x", 429, { detail: "private-marker" })
  target.answer("/api/v1/users?limit=10&full_name=x", 500, new Error("private-marker"))
  target.answer("/api/v1/users?limit=10", 200, [])
  target.answer("/api/v1/users?full_name=x", 200, [], "POST")
  target.answer("/api/v1/chats", 200, [])
  await settled()

  const lines = await report(target, observation)

  assert.equal(lines.length, 1)
  assert.equal(lines[0].includes("private-marker"), false)
  assert.deepEqual(JSON.parse(lines[0].slice("UE_LIVE_RECONNECT_V1 ".length)), {
    schema: 5,
    scenario: "new-chat-search",
    project: "desktop",
    attempt: 0,
    dialogs: 1,
    searchKept: true,
    options: 32,
    matching: 0,
    alerts: 1,
    statuses: 2,
    searches: [
      { status: 200, results: 1 },
      { status: 429, results: null },
      { status: 500, results: null },
    ],
    identity: [
      { status: 200, afterDialog: false },
      { status: 503, afterDialog: true },
    ],
  })
})

test("a closed or emptied dialog is told apart, and the lists stay short", async () => {
  for (const [counts, value, kept] of [
    [{ fields: 0, dialogs: 0 }, "", null],
    [{}, "", false],
  ]) {
    const target = page(counts, value)
    const observation = observeNewChat(target)
    for (let index = 0; index < 6; index += 1) {
      target.answer("/api/v1/users/me", 200, {})
      target.answer("/api/v1/users?full_name=x", 200, [])
    }
    const record = JSON.parse(
      (await report(target, observation))[0].slice("UE_LIVE_RECONNECT_V1 ".length)
    )
    assert.equal(record.searchKept, kept)
    assert.equal(record.searches.length, 4)
    assert.equal(record.identity.length, 4)
  }
})

test("reporting never replaces the assertion failure", async () => {
  const target = page()
  const observation = observeNewChat(target)
  assert.deepEqual(await report(target, observation, { project: { name: "other" }, retry: 0 }), [])
  assert.deepEqual(
    await report(target, observation, { project: { name: "desktop" }, retry: 2 }),
    []
  )
  target.getByRole = () => {
    throw new Error("page closed")
  }
  assert.deepEqual(await report(target, observation), [])
})

test("the live scenario reports before it rethrows the failed pick", async () => {
  const spec = await readFile(specUrl, "utf8")
  assert.match(
    spec,
    /const observation = observeNewChat\(page\)\s+await page\.goto\("\/messenger"\)/u
  )
  assert.match(
    spec,
    /await expect\(receiverOption\)\.toHaveCount\(1\)\s+\} catch \(error\) \{\s+await reportNewChatFailure\(page, observation, receiverName, testInfo\)\s+throw error/u
  )
})
