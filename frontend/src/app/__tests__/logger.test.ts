import { describe, expect, it, beforeEach, afterEach, vi, type Mock } from "vitest"
import { withExpectedConsole } from "../../tests/strictConsole"

vi.mock("@sentry/react", () => ({
  addEventProcessor: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}))

let captureException: Mock
let captureMessage: Mock

describe("logger", () => {
  beforeEach(async () => {
    const sentry = await import("@sentry/react")
    const { setLoggerClient } = await import("../logger")
    captureException = sentry.captureException as unknown as Mock
    captureMessage = sentry.captureMessage as unknown as Mock
    captureException.mockClear()
    captureMessage.mockClear()
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    setLoggerClient({
      captureException,
      captureMessage,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("captures errors and forwards them to the console", async () => {
    const { logError } = await import("../logger")
    const error = new Error("logger failure")

    logError("Boom", error)

    expect(captureException).toHaveBeenCalledWith(
      error,
      expect.objectContaining({
        extra: expect.any(Object),
        tags: expect.objectContaining({ logger: "app", level: "error" }),
      })
    )
    expect(console.error).toHaveBeenCalledWith("Boom", error)
  })

  it("captures messages when no error object is provided", async () => {
    const { logError } = await import("../logger")

    logError("Only message")

    expect(captureMessage).toHaveBeenCalledWith("Only message", "error")
    expect(console.error).toHaveBeenCalledWith("Only message")
  })

  it("captures warning messages", async () => {
    const { logWarning } = await import("../logger")

    logWarning("Careful!", { context: true })

    expect(captureMessage).toHaveBeenCalledWith("Careful!", "warning")
    expect(console.warn).toHaveBeenCalledWith("Careful!", { context: true })
  })
})

describe("strictConsole preservation", () => {
  it("leaves strictConsole wrappers active after logger tests restore mocks", async () => {
    await withExpectedConsole("error", "strict-console-error-probe", () => {
      console.error("strict-console-error-probe")
    })
    await withExpectedConsole("warn", "strict-console-warn-probe", () => {
      console.warn("strict-console-warn-probe")
    })
  })
})
