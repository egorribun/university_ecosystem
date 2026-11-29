import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers"
import { runInNewContext } from "node:vm"
import { expect, test as playwrightTest } from "@playwright/test"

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
    assert.ok([25_000, 35_000].includes(pollOptions.timeout))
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

test("failed readiness polls report only closed elapsed and slot buckets", async () => {
  const oldPoll = expect.poll
  const oldInfo = playwrightTest.info
  const oldPerformance = globalThis.performance
  const original = new Error("private poll failure")
  let now = 1_000
  let slot = 0
  let elapsed = 0
  let samplePause = 0
  globalThis.performance = { now: () => now, timeOrigin: oldPerformance.timeOrigin }
  playwrightTest.info = () => {
    now += samplePause
    return {
      timeout: 240_000,
      _deadline: () => ({ timeout: 240_000, deadline: now + slot + 250 }),
    }
  }
  expect.poll = (callback, pollOptions) => {
    assert.ok([25_000, 35_000].includes(pollOptions.timeout))
    return {
      toBeGreaterThan: async (expected) => {
        assert.equal(expected, 0)
        assert.equal(await callback(), 0)
        // The whole poll window elapses in the final phase; the first phase ends at the resend point.
        if (pollOptions.timeout === 35_000) now += elapsed
        throw original
      },
    }
  }
  try {
    for (const [remaining, duration, expectedSlot, expectedElapsed, pause = 0] of [
      [25_000, 12_000, "lt55s", "lt55s"],
      [54_999, 54_999, "lt55s", "lt55s"],
      [55_000, 55_000, "55to65s", "55to60s"],
      [64_999, 59_999, "55to65s", "55to60s"],
      [65_000, 60_000, "ge65s", "ge60s"],
      [75_000, 61_000, "ge65s", "ge60s"],
      [30_000, 10_000, "unknown", "lt55s", 1_500],
    ]) {
      now = 1_000
      slot = remaining
      elapsed = duration
      samplePause = pause
      // The first response is the probe; the second is consumed by the resend probe.
      const run = fakeRun([
        { status: 200, body: summary(1, 0) },
        { status: 200, body: summary(0, 0, 1) },
      ])
      run.recipientPage.evaluate = async () => 0
      const lines = []
      await assert.rejects(
        requireProviderAcceptedSubscription(
          options(run, { probeCase: "reply", emit: (line) => lines.push(line) })
        ),
        (error) => error === original
      )
      assert.equal(run.requests.length, 2, "a failed first poll sends one resend probe")
      assert.deepEqual(run.waits, [15_000])
      assert.ok(
        lines.includes(
          `UE_LIVE_PUSH_PROBE_TIMING_V1 project=mobile retry=0 case=reply attempt=1 measurement=elapsed value=${expectedElapsed}\n`
        )
      )
      assert.ok(
        lines.includes(
          `UE_LIVE_PUSH_PROBE_TIMING_V1 project=mobile retry=0 case=reply attempt=1 measurement=slot value=${expectedSlot}\n`
        )
      )
      assert.match(lines.at(-1), / step=poll outcome=ended-empty http=none\n$/u)
      assert.doesNotMatch(lines.join(""), /private|endpoint|00000000|probe-/u)
    }
  } finally {
    globalThis.performance = oldPerformance
    playwrightTest.info = oldInfo
    expect.poll = oldPoll
  }
})

test("unavailable clocks and failing diagnostic sinks preserve the original poll error", async () => {
  const oldPoll = expect.poll
  const oldInfo = playwrightTest.info
  const oldPerformance = globalThis.performance
  const original = new Error("private poll failure")
  globalThis.performance = {
    now: () => {
      throw new Error("private clock failure")
    },
  }
  playwrightTest.info = () => {
    throw new Error("private slot failure")
  }
  expect.poll = (callback) => ({
    toBeGreaterThan: async () => {
      await callback()
      throw original
    },
  })
  try {
    const run = fakeRun([{ status: 200, body: summary(1, 0) }])
    run.recipientPage.evaluate = async () => 0
    const lines = []
    await assert.rejects(
      requireProviderAcceptedSubscription(
        options(run, {
          emit: (line) => {
            lines.push(line)
            if (line.includes("PROBE_TIMING")) throw new Error("private sink failure")
          },
        })
      ),
      (error) => error === original
    )
    assert.ok(lines.some((line) => line.includes("measurement=elapsed value=unknown")))
    assert.ok(lines.some((line) => line.includes("measurement=slot value=unknown")))
    assert.match(lines.at(-1), / step=poll outcome=ended-empty http=none\n$/u)
    assert.doesNotMatch(lines.join(""), /private|endpoint|00000000/u)
  } finally {
    globalThis.performance = oldPerformance
    playwrightTest.info = oldInfo
    expect.poll = oldPoll
  }
})

test("clock failure after poll start produces unknown elapsed without changing the error", async () => {
  const oldPoll = expect.poll
  const oldInfo = playwrightTest.info
  const oldPerformance = globalThis.performance
  const original = new Error("private poll failure")
  let mode = "valid"
  globalThis.performance = {
    now: () => {
      if (mode === "throw") throw new Error("private clock failure")
      if (mode === "not-finite") return Number.NaN
      if (mode === "backward") return 500
      return 1_000
    },
  }
  playwrightTest.info = () => {
    throw new Error("private slot failure")
  }
  expect.poll = (callback) => ({
    toBeGreaterThan: async () => {
      await callback()
      mode = nextMode
      throw original
    },
  })
  let nextMode = ""
  try {
    for (nextMode of ["throw", "not-finite", "backward"]) {
      mode = "valid"
      const run = fakeRun([{ status: 200, body: summary(1, 0) }])
      run.recipientPage.evaluate = async () => 0
      const lines = []
      await assert.rejects(
        requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) })),
        (error) => error === original
      )
      assert.ok(lines.some((line) => line.includes("measurement=elapsed value=unknown")))
      assert.match(lines.at(-1), / step=poll outcome=ended-empty http=none\n$/u)
      assert.doesNotMatch(lines.join(""), /private|endpoint|00000000/u)
    }
  } finally {
    globalThis.performance = oldPerformance
    playwrightTest.info = oldInfo
    expect.poll = oldPoll
  }
})

test("invalid context cannot emit a failed poll timing marker", async () => {
  const oldPoll = expect.poll
  const original = new Error("private poll failure")
  expect.poll = (callback) => ({
    toBeGreaterThan: async () => {
      await callback()
      throw original
    },
  })
  try {
    for (const invalid of [
      { project: "private-project" },
      { retry: 2 },
      { probeCase: "private-case" },
      {
        probeCase: {
          toString: () => {
            throw new Error("private coercion")
          },
        },
      },
    ]) {
      const run = fakeRun([{ status: 200, body: summary(1, 0) }])
      run.recipientPage.evaluate = async () => 0
      const lines = []
      await assert.rejects(
        requireProviderAcceptedSubscription(
          options(run, { ...invalid, emit: (line) => lines.push(line) })
        ),
        (error) => error === original
      )
      assert.deepEqual(lines, [])
    }
  } finally {
    expect.poll = oldPoll
  }
})

// Each expect.poll phase reads the page once: a number is the count it sees, an Error is a read failure.
const scriptedPoll = (recipientPage, phases) => {
  const timeouts = []
  const originalPoll = expect.poll
  expect.poll = (callback, pollOptions) => ({
    toBeGreaterThan: async (expected) => {
      assert.equal(expected, 0)
      timeouts.push(pollOptions.timeout)
      const phase = phases.shift()
      assert.notEqual(phase, undefined, "no unexpected poll phase")
      recipientPage.evaluate = async () => {
        if (phase instanceof Error) throw phase
        return phase
      }
      if ((await callback()) > 0) return
      throw new Error("the probe is not shown yet")
    },
  })
  return { timeouts, restore: () => (expect.poll = originalPoll) }
}

const isPollLine = (outcome) => (line) => line.includes(` step=poll outcome=${outcome} http=none\n`)

test("a probe shown in the first poll phase is not resent", async () => {
  const run = fakeRun([{ status: 200, body: summary(1, 0) }])
  const poll = scriptedPoll(run.recipientPage, [1])
  const lines = []
  let result
  try {
    result = await requireProviderAcceptedSubscription(
      options(run, { emit: (line) => lines.push(line) })
    )
  } finally {
    poll.restore()
  }
  assert.equal(result.endpoint, "first-endpoint")
  assert.deepEqual(poll.timeouts, [25_000])
  assert.equal(run.requests.length, 1)
  assert.equal(lines.filter((line) => line.includes(" step=resend ")).length, 0)
  assert.equal(lines.filter(isPollLine("shown")).length, 1)
})

test("a probe not shown in the first phase is resent with the same tag and shown in the second", async () => {
  const run = fakeRun([
    { status: 200, body: summary(1, 0) },
    { status: 200, body: summary(1, 0) },
  ])
  const poll = scriptedPoll(run.recipientPage, [0, 1])
  const lines = []
  let result
  try {
    result = await requireProviderAcceptedSubscription(
      options(run, { emit: (line) => lines.push(line) })
    )
  } finally {
    poll.restore()
  }
  assert.equal(result.endpoint, "first-endpoint")
  assert.equal(result.resubscribed, false)
  assert.deepEqual(poll.timeouts, [25_000, 35_000])
  assert.equal(
    poll.timeouts.reduce((sum, ms) => sum + ms, 0),
    60_000
  )
  assert.equal(run.requests.length, 2)
  assert.equal(run.requests[1].probeTag, run.requests[0].probeTag)
  assert.deepEqual(run.waits, [15_000])
  assert.deepEqual(lines, [
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=request1 outcome=started http=none\n",
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=request1 outcome=sent http=200\n",
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=poll outcome=started http=none\n",
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=resend outcome=started http=none\n",
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=resend outcome=sent http=200\n",
    "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=poll outcome=shown http=none\n",
  ])
})

test("a failed resend never decides the outcome; the poll alone does", async () => {
  // The resend throws (no response left): the second phase still decides success.
  {
    const run = fakeRun([{ status: 200, body: summary(1, 0) }])
    const poll = scriptedPoll(run.recipientPage, [0, 1])
    const lines = []
    try {
      await requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) }))
    } finally {
      poll.restore()
    }
    assert.ok(
      lines.includes(
        "UE_LIVE_PUSH_PROBE_V1 project=mobile retry=0 case=topics attempt=1 step=resend outcome=error http=none\n"
      )
    )
    assert.equal(lines.filter(isPollLine("shown")).length, 1)
  }
  // The resend is rate-limited and the second phase ends empty: the poll decides failure.
  {
    const run = fakeRun([
      { status: 200, body: summary(1, 0) },
      { status: 429, body: { retry_after: 3 } },
    ])
    const poll = scriptedPoll(run.recipientPage, [0, 0])
    const lines = []
    try {
      await assert.rejects(
        requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) })),
        /the probe is not shown yet/u
      )
    } finally {
      poll.restore()
    }
    assert.deepEqual(poll.timeouts, [25_000, 35_000])
    assert.match(lines.at(-1), / step=poll outcome=ended-empty http=none\n$/u)
    assert.ok(lines.some((line) => line.includes(" step=resend outcome=rate-limited http=429\n")))
  }
})

test("a read error in the first poll phase is not resent and is rethrown", async () => {
  const run = fakeRun([{ status: 200, body: summary(1, 0) }])
  const original = new Error("private-read-error")
  const poll = scriptedPoll(run.recipientPage, [original])
  const lines = []
  try {
    await assert.rejects(
      requireProviderAcceptedSubscription(options(run, { emit: (line) => lines.push(line) })),
      (error) => error === original
    )
  } finally {
    poll.restore()
  }
  assert.deepEqual(poll.timeouts, [25_000])
  assert.equal(run.requests.length, 1)
  assert.equal(lines.filter((line) => line.includes(" step=resend ")).length, 0)
  assert.match(lines.at(-1), / step=poll outcome=error http=none\n$/u)
  assert.doesNotMatch(lines.join(""), /private|endpoint|00000000/u)
})
