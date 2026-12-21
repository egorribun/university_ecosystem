import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AxiosHeaders } from "axios"

const setTag = vi.fn()

const loadTraceModule = async () => {
  vi.resetModules()
  const [{ setLoggerClient }, { updateTraceContext }] = await Promise.all([
    import("@/app/logger"),
    import("@/api/interceptors/traceContext"),
  ])
  setLoggerClient({ setTag })
  return updateTraceContext
}

describe("updateTraceContext header resolution and environment config", () => {
  beforeEach(() => {
    setTag.mockReset()
    vi.unstubAllEnvs()
  })

  afterEach(async () => {
    const updateTraceContext = await loadTraceModule()
    updateTraceContext(undefined)
    vi.unstubAllEnvs()
    vi.resetModules()
    setTag.mockReset()
  })

  it("supports custom VITE_TRACE_HEADER case-insensitively and ignores default x-trace-id", async () => {
    vi.stubEnv("VITE_TRACE_HEADER", "traceparent")
    const updateTraceContext = await loadTraceModule()

    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    updateTraceContext({ Traceparent: traceparent, "x-trace-id": "ignored-default" })
    expect(setTag).toHaveBeenLastCalledWith("trace_id", traceparent)

    updateTraceContext({ "x-trace-id": "only-default" })
    expect(setTag).toHaveBeenLastCalledWith("trace_id", "")
  })

  it("falls back to x-trace-id when VITE_TRACE_HEADER is an empty string", async () => {
    vi.stubEnv("VITE_TRACE_HEADER", "")
    const updateTraceContext = await loadTraceModule()

    updateTraceContext({ "X-TRACE-ID": "fallback-trace" })
    expect(setTag).toHaveBeenLastCalledWith("trace_id", "fallback-trace")
  })

  it("trims unicode whitespace, handles AxiosHeaders instances, and clears on non-string or absent headers", async () => {
    const updateTraceContext = await loadTraceModule()

    updateTraceContext(new AxiosHeaders({ "X-Trace-Id": "trace-inst" }))
    expect(setTag).toHaveBeenLastCalledWith("trace_id", "trace-inst")

    updateTraceContext({ "x-trace-id": "\u2003trace-unicode\u2003" })
    expect(setTag).toHaveBeenLastCalledWith("trace_id", "trace-unicode")

    updateTraceContext({ "x-trace-id": "\u2003" })
    expect(setTag).toHaveBeenLastCalledWith("trace_id", "")

    updateTraceContext({ "x-trace-id": "before-clear" })
    expect(setTag).toHaveBeenLastCalledWith("trace_id", "before-clear")

    updateTraceContext({ "x-trace-id": ["a", "b"] })
    expect(setTag).toHaveBeenLastCalledWith("trace_id", "")

    updateTraceContext({ "x-trace-id": null })
    expect(setTag).toHaveBeenLastCalledWith("trace_id", "")
  })
})
