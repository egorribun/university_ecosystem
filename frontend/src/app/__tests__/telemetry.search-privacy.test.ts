import type { ReadableSpan } from "@opentelemetry/sdk-trace-base"
import { describe, expect, it, vi } from "vitest"

const exported = vi.hoisted(() => [] as ReadableSpan[])
vi.mock("@opentelemetry/exporter-trace-otlp-http", () => ({
  OTLPTraceExporter: class {
    export(spans: ReadableSpan[], done: (result: { code: number }) => void) {
      exported.push(...spans)
      done({ code: 0 })
    }
    forceFlush() {
      return Promise.resolve()
    }
    shutdown() {
      return Promise.resolve()
    }
  },
}))
// The spans are made by hand below; nothing has to patch fetch or the history.
vi.mock("@opentelemetry/instrumentation", () => ({ registerInstrumentations: vi.fn() }))

import { getTracer, initTelemetry } from "@/app/telemetry"

describe("browser telemetry", () => {
  it("exports no searched words", () => {
    initTelemetry({
      DEV: true,
      VITE_OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.test/v1/traces",
    } as unknown as ImportMetaEnv)

    getTracer()
      .startSpan("GET", {
        attributes: { "url.full": "https://host.test/api/v1/search?q=zzanna&type=all" },
      })
      .end()

    expect(exported.map((span) => span.attributes)).toEqual([
      { "url.full": "https://host.test/api/v1/search?q=REDACTED&type=all" },
    ])
  })
})
