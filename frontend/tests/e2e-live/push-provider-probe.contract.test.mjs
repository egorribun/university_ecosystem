import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers"
import { runInNewContext } from "node:vm"
import { expect } from "@playwright/test"

import {
  classifyProbeResponse,
  formatResubscribeLine,
  rateLimitWaitMs,
  requireProviderAcceptedSubscription,
} from "./push-provider-probe.mjs"

const summary = (sent, removed, failed = 0) => ({
  total: 1,
  sent,
  removed,
  failed,
  detail: null,
})

const fakeRun = (responses) => {
  const requests = []
  const waits = []
  const adminPage = {
    evaluate: async (_callback, argument) => {
      requests.push(argument)
      const next = responses.shift()
      if (!next) throw new Error("unexpected probe")
      return next
    },
    waitForTimeout: async (ms) => {
      waits.push(ms)
    },
  }
  const recipientPage = { evaluate: async () => 1 }
  return { adminPage, recipientPage, requests, waits }
}

const options = (run, overrides = {}) => ({
  adminPage: run.adminPage,
  recipientPage: run.recipientPage,
  recipientId: "00000000-0000-4000-8000-000000000001",
  endpoint: "first-endpoint",
  project: "mobile",
  retry: 0,
  probeCase: "topics",
  ...overrides,
})

test("probe responses map to closed classes for exactly one subscription", () => {
  assert.equal(classifyProbeResponse(200, summary(1, 0)), "sent")
  assert.equal(classifyProbeResponse(200, summary(0, 1)), "gone")
  assert.equal(classifyProbeResponse(200, summary(0, 0, 1)), "failed")
  assert.equal(classifyProbeResponse(429, null), "rate-limited")
  assert.equal(classifyProbeResponse(200, { ...summary(1, 0), total: 2 }), "unavailable")
  assert.equal(classifyProbeResponse(200, { total: 1, sent: "1" }), "unavailable")
  assert.equal(classifyProbeResponse(403, summary(1, 0)), "unavailable")
  assert.equal(classifyProbeResponse(200, null), "unavailable")
})

test("the rate-limit wait honours a bounded Retry-After hint", () => {
  assert.equal(rateLimitWaitMs({ retry_after: 4 }), 5_000)
  assert.equal(rateLimitWaitMs({ detail: { retry_after: 9 } }), 10_000)
  assert.equal(rateLimitWaitMs({ retry_after: 600 }), 65_000)
  assert.equal(rateLimitWaitMs({ retry_after: "4" }), 65_000)
  assert.equal(rateLimitWaitMs(null), 65_000)
})

test("a resubscribe record carries only closed project, retry and scenario classes", () => {
  assert.equal(
    formatResubscribeLine({ project: "mobile", retry: 1, probeCase: "topics" }),
    "UE_LIVE_PUSH_RECIPIENT_V1 project=mobile retry=1 scenario=setup check=provider-gone subscription=changed\n"
  )
  assert.equal(
    formatResubscribeLine({ project: "desktop", retry: 0, probeCase: "reply" }),
    "UE_LIVE_PUSH_RECIPIENT_V1 project=desktop retry=0 scenario=reply check=provider-gone subscription=changed\n"
  )
  assert.equal(formatResubscribeLine({ project: "tablet", retry: 0, probeCase: "chat" }), null)
  assert.equal(formatResubscribeLine({ project: "mobile", retry: 2, probeCase: "chat" }), null)
  assert.equal(formatResubscribeLine({ project: "mobile", retry: 0, probeCase: "toString" }), null)
})

test("an accepted subscription records the request and observed notification", async () => {
  const run = fakeRun([{ status: 200, body: summary(1, 0) }])
  const lines = []
  let resubscribes = 0
  const result = await requireProviderAcceptedSubscription(
    options(run, {
      resubscribe: async () => {
        resubscribes += 1
        return "second-endpoint"
      },
      emit: (line) => lines.push(line),
    })
  )
  assert.deepEqual(result, { endpoint: "first-endpoint", resubscribed: false })
  assert.equal(resubscribes, 0)
  assert.deepEqual(lines, [
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=request1 outcome=started http=none\n",
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=request1 outcome=sent http=200\n",
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=poll outcome=started http=none\n",
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=poll outcome=shown http=none\n",
  ])
  assert.deepEqual(run.waits, [15_000], "a new subscription settles before its first probe")
  assert.equal(run.requests[0].userId, "00000000-0000-4000-8000-000000000001")
  assert.match(run.requests[0].probeTag, /^live-push-provider-probe-[0-9a-f-]{36}$/u)
})

test("a provider rejection resubscribes once, is reported, and the new endpoint is used", async () => {
  const run = fakeRun([
    { status: 200, body: summary(0, 1) },
    { status: 200, body: summary(1, 0) },
  ])
  const lines = []
  let resubscribes = 0
  const result = await requireProviderAcceptedSubscription(
    options(run, {
      resubscribe: async () => {
        resubscribes += 1
        run.waits.push("resubscribe")
        return "second-endpoint"
      },
      emit: (line) => lines.push(line),
    })
  )
  assert.deepEqual(result, { endpoint: "second-endpoint", resubscribed: true })
  assert.equal(resubscribes, 1)
  assert.deepEqual(
    run.waits,
    [15_000, "resubscribe", 15_000],
    "the replacement subscription also settles before it is probed"
  )
  const resubscriptions = lines.filter((line) => line.startsWith("UE_LIVE_PUSH_RECIPIENT_V1 "))
  assert.equal(resubscriptions.length, 1)
  assert.match(resubscriptions[0], /scenario=setup check=provider-gone subscription=changed\n$/u)
  assert.notEqual(run.requests[0].probeTag, run.requests[1].probeTag)
})

test("a second provider rejection resubscribes again and uses the third endpoint", async () => {
  const run = fakeRun([
    { status: 200, body: summary(0, 1) },
    { status: 200, body: summary(0, 1) },
    { status: 200, body: summary(1, 0) },
  ])
  const lines = []
  let resubscribes = 0
  const result = await requireProviderAcceptedSubscription(
    options(run, {
      resubscribe: async () => {
        resubscribes += 1
        return resubscribes === 1 ? "second-endpoint" : "third-endpoint"
      },
      emit: (line) => lines.push(line),
    })
  )
  assert.deepEqual(result, { endpoint: "third-endpoint", resubscribed: true })
  assert.equal(resubscribes, 2)
  assert.equal(
    lines.filter((line) => line.startsWith("UE_LIVE_PUSH_RECIPIENT_V1 ")).length,
    2,
    "each resubscribe is reported"
  )
  assert.deepEqual(run.waits, [15_000, 15_000, 15_000], "every probe follows a settle")
  assert.equal(new Set(run.requests.map((request) => request.probeTag)).size, 3)
})

test("a third provider rejection fails instead of resubscribing again", async () => {
  const run = fakeRun([
    { status: 200, body: summary(0, 1) },
    { status: 200, body: summary(0, 1) },
    { status: 200, body: summary(0, 1) },
  ])
  let resubscribes = 0
  await assert.rejects(
    requireProviderAcceptedSubscription(
      options(run, {
        resubscribe: async () => {
          resubscribes += 1
          return `endpoint-${resubscribes}`
        },
        emit: () => {},
      })
    ),
    /did not accept the test-owned subscription: gone/u
  )
  assert.equal(resubscribes, 2, "a test never resubscribes more than twice")
  assert.equal(run.requests.length, 3)
})

test("a rate-limited probe waits once and is sent again without resubscribing", async () => {
  const run = fakeRun([
    { status: 429, body: { retry_after: 3 } },
    { status: 200, body: summary(1, 0) },
  ])
  const result = await requireProviderAcceptedSubscription(
    options(run, {
      resubscribe: async () => assert.fail("a rate limit is not a provider rejection"),
      emit: () => {},
    })
  )
  assert.deepEqual(result, { endpoint: "first-endpoint", resubscribed: false })
  assert.deepEqual(run.waits, [15_000, 4_000])
})

test("an unavailable or failed probe fails without resubscribing", async () => {
  for (const response of [
    { status: 0, body: null },
    { status: 200, body: summary(0, 0, 1) },
  ]) {
    const run = fakeRun([response])
    await assert.rejects(
      requireProviderAcceptedSubscription(
        options(run, {
          resubscribe: async () => assert.fail("only a provider rejection resubscribes"),
          emit: () => {},
        })
      ),
      /did not accept the test-owned subscription/u
    )
  }
})

test("a diagnostic sink failure cannot change the acceptance result", async () => {
  const run = fakeRun([
    { status: 200, body: summary(0, 1) },
    { status: 200, body: summary(1, 0) },
  ])
  const result = await requireProviderAcceptedSubscription(
    options(run, {
      resubscribe: async () => "second-endpoint",
      emit: () => {
        throw new Error("sink closed")
      },
    })
  )
  assert.equal(result.endpoint, "second-endpoint")
})

test("probe response diagnostics distinguish HTTP and invalid accounting without private data", async () => {
  for (const [response, outcome, http] of [
    [{ status: 0, body: null, csrfMissing: true }, "unavailable", "csrf-missing"],
    [{ status: 401, body: { detail: "private" } }, "unavailable", "401"],
    [{ status: 403, body: { detail: "private" } }, "unavailable", "403"],
    [{ status: 503, body: { detail: "private" } }, "unavailable", "other"],
    [
      { status: 200, body: { total: 2, sent: 1, removed: 0, failed: 0 } },
      "invalid-accounting",
      "200",
    ],
    [
      { status: 200, body: { total: 2, sent: 2, removed: 0, failed: 0 } },
      "unexpected-total",
      "200",
    ],
    [{ status: 200, body: { total: 0, sent: 0, removed: 0, failed: 0 } }, "zero-results", "200"],
    [{ status: 200, body: null }, "invalid-accounting", "200"],
    [
      { status: 200, body: { total: 1, sent: -1, removed: 0, failed: 2 } },
      "invalid-accounting",
      "200",
    ],
    [{ status: 200, body: summary(0, 0, 1) }, "failed", "200"],
  ]) {
    const run = fakeRun([response])
    const lines = []
    await assert.rejects(
      requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) }))
    )
    assert.match(lines[1], new RegExp(` step=request1 outcome=${outcome} http=${http}\\n$`, "u"))
    assert.doesNotMatch(lines.join(""), /private|endpoint|00000000|probe-/u)
  }
})

test("contradictory successful accounting is diagnosed without changing acceptance", async () => {
  const run = fakeRun([{ status: 200, body: { total: 1, sent: 1, removed: 1, failed: 0 } }])
  const lines = []
  const result = await requireProviderAcceptedSubscription(
    options(run, { emit: (line) => lines.push(line) })
  )
  assert.equal(result.endpoint, "first-endpoint")
  assert.match(lines[1], / step=request1 outcome=invalid-accounting http=200\n$/u)
  assert.match(lines.at(-1), / step=poll outcome=shown http=none\n$/u)
})

test("missing CSRF produces its own closed HTTP class before any fetch", async () => {
  const run = fakeRun([])
  let fetches = 0
  run.adminPage.evaluate = (callback, argument) =>
    runInNewContext(`(${callback.toString()})(${JSON.stringify(argument)})`, {
      document: { cookie: "other=value" },
      fetch: () => {
        fetches += 1
        throw new Error("unexpected fetch")
      },
    })
  const lines = []
  await assert.rejects(
    requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) }))
  )
  assert.equal(fetches, 0)
  assert.match(lines[1], / step=request1 outcome=unavailable http=csrf-missing\n$/u)
})

test("rate-limited requests report the first response and the existing second request separately", async () => {
  const run = fakeRun([
    { status: 429, body: { retry_after: 3 } },
    { status: 200, body: summary(1, 0) },
  ])
  const lines = []
  await requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) }))
  assert.match(lines[1], / step=request1 outcome=rate-limited http=429\n$/u)
  assert.match(lines[2], / step=request2 outcome=started http=none\n$/u)
  assert.match(lines[3], / step=request2 outcome=sent http=200\n$/u)
  assert.deepEqual(run.waits, [15_000, 4_000])
})

test("a pending or rejected request reports its stage and rethrows the original error", async () => {
  const run = fakeRun([])
  const original = new Error("private request detail")
  let rejectRequest
  run.adminPage.evaluate = () =>
    new Promise((_resolve, reject) => {
      rejectRequest = reject
    })
  const lines = []
  const pending = requireProviderAcceptedSubscription(
    options(run, { emit: (line) => lines.push(line) })
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(lines[0], / step=request1 outcome=started http=none\n$/u)
  assert.equal(lines.length, 1)
  rejectRequest(original)
  await assert.rejects(pending, (error) => error === original)
  assert.match(lines[1], / step=request1 outcome=error http=none\n$/u)
  assert.doesNotMatch(lines.join(""), /private|endpoint|00000000/u)
})

test("probe diagnostics distinguish a browser read error from an empty or pending poll", async () => {
  const originalPoll = expect.poll
  const pollError = new Error("private poll failure")
  let completeRead = false
  expect.poll = (callback, pollOptions) => {
    assert.equal(pollOptions.timeout, 60_000)
    return {
      toBeGreaterThan: async (expected) => {
        assert.equal(expected, 0)
        const read = callback()
        if (completeRead) await read
        throw pollError
      },
    }
  }
  try {
    for (const [read, expected] of [
      [async () => 0, "ended-empty"],
      [() => new Promise(() => {}), "ended-pending"],
      [async () => undefined, "ended-unknown"],
    ]) {
      completeRead = expected !== "ended-pending"
      const run = fakeRun([{ status: 200, body: summary(1, 0) }])
      run.recipientPage.evaluate = read
      const lines = []
      await assert.rejects(
        requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) })),
        (error) => error === pollError
      )
      assert.match(lines.at(-1), new RegExp(` step=poll outcome=${expected} http=none\\n$`, "u"))
      assert.doesNotMatch(lines.join(""), /endpoint|00000000|probe-/u)
    }
  } finally {
    expect.poll = originalPoll
  }

  const run = fakeRun([{ status: 200, body: summary(1, 0) }])
  const original = new Error("private-read-error")
  run.recipientPage.evaluate = async () => {
    throw original
  }
  const lines = []
  await assert.rejects(
    requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) })),
    (error) => error === original
  )
  assert.match(lines.at(-1), / step=poll outcome=error http=none\n$/u)
  assert.doesNotMatch(lines.join(""), /private|endpoint|00000000/u)
})

test("invalid diagnostic context cannot be included in a probe record", async () => {
  for (const invalid of [
    { project: "private-project" },
    { retry: 2 },
    { probeCase: "private-case" },
    {
      probeCase: {
        toString: () => {
          throw new Error("private-coercion")
        },
      },
    },
  ]) {
    const run = fakeRun([{ status: 200, body: summary(1, 0) }])
    const lines = []
    const result = await requireProviderAcceptedSubscription(
      options(run, { ...invalid, emit: (line) => lines.push(line) })
    )
    assert.equal(result.endpoint, "first-endpoint")
    assert.deepEqual(lines, [])
  }
})
