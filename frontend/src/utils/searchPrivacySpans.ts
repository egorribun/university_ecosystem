import type { SpanProcessor } from "@opentelemetry/sdk-trace-base"

import { hideSearchTextInEvent } from "@/utils/searchPrivacy"

/** Hides the searched words and link secrets in a finished span before `next` queues it for export. */
export function hidingSearchText(next: SpanProcessor): SpanProcessor {
  return {
    onStart: (span, context) => next.onStart(span, context),
    onEnd: (span) => {
      const records = [span.attributes, ...span.events.map((event) => event.attributes ?? {})]
      for (const record of records) Object.assign(record, hideSearchTextInEvent({ ...record }))
      next.onEnd(span)
    },
    forceFlush: () => next.forceFlush(),
    shutdown: () => next.shutdown(),
  }
}
