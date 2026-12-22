import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base"
import { describe, expect, it, vi } from "vitest"

import { hidingSearchText } from "@/utils/searchPrivacySpans"

const TYPED = "zzanna"

describe("hidingSearchText", () => {
  it("hides the searched words in everything a span exports", async () => {
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({
      spanProcessors: [hidingSearchText(new SimpleSpanProcessor(exporter))],
    })
    const span = provider.getTracer("test").startSpan("GET", {
      attributes: {
        "http.url": `/api/v1/search?q=${TYPED}&type=all`,
        "url.full": `https://host.test/news?q=${TYPED}`,
        "url.query": `search=${TYPED}`,
        "http.status_code": 200,
      },
    })
    span.addEvent("fetchStart", { "http.url": `/users?full_name=${TYPED}` })
    span.addEvent("open")
    span.end()

    const [exported] = exporter.getFinishedSpans()
    expect(exported?.attributes).toEqual({
      "http.url": "/api/v1/search?q=REDACTED&type=all",
      "url.full": "https://host.test/news?q=REDACTED",
      "url.query": "search=REDACTED",
      "http.status_code": 200,
    })
    expect(exported?.events.map((event) => event.attributes)).toEqual([
      { "http.url": "/users?full_name=REDACTED" },
      {},
    ])
    await provider.shutdown()
  })

  it("passes the life of the span processor through", async () => {
    const next = {
      onStart: vi.fn(),
      onEnd: vi.fn(),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    }
    const provider = new BasicTracerProvider({ spanProcessors: [hidingSearchText(next)] })

    provider.getTracer("test").startSpan("click").end()
    // An event built by another SDK may come without any attributes.
    const bare = { attributes: {}, events: [{ name: "open", time: [0, 0] }] }
    hidingSearchText(next).onEnd(bare as unknown as ReadableSpan)
    await provider.forceFlush()
    await provider.shutdown()

    expect(next.onStart).toHaveBeenCalledOnce()
    expect(next.onEnd).toHaveBeenCalledTimes(2)
    expect(next.onEnd).toHaveBeenLastCalledWith(bare)
    expect(next.forceFlush).toHaveBeenCalledOnce()
    expect(next.shutdown).toHaveBeenCalledOnce()
  })
})
