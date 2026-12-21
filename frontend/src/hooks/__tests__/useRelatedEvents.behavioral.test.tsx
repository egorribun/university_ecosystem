import { cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { acceptBrowserSessionGeneration, isCurrentBrowserSession } from "@/stores/sessionEpoch"
import type { Event } from "@/types/Event"
import { useRelatedEvents } from "../useRelatedEvents"
import { readRelatedWithPages, renderRelatedSsrIds } from "./relatedListTestHelpers"

function makeEvent(id: string, eventType: string): Event {
  return {
    id,
    title: `Event ${id}`,
    created_at: "2026-01-01T00:00:00Z",
    created_by: "organizer-1",
    starts_at: "2026-02-01T09:00:00Z",
    ends_at: "2026-02-01T11:00:00Z",
    is_active: true,
    event_type: eventType,
  }
}

describe("useRelatedEvents behavioral contracts", () => {
  beforeEach(() => {
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  it("renders cached related events during SSR when window and localStorage are unavailable", () => {
    const html = renderRelatedSsrIds(
      [
        {
          key: ["events", "list", "en"],
          pages: [
            {
              items: [
                makeEvent("current", "lecture"),
                makeEvent("ssr-related-1", "lecture"),
                makeEvent("ssr-related-2", "seminar"),
              ],
            },
          ],
        },
      ],
      () => useRelatedEvents("current", "lecture", 2)
    )

    expect(html).toBe("<span>ssr-related-1,ssr-related-2</span>")
  })

  it("returns no related events while the cached lists belong to another browser session", () => {
    const entries = [
      {
        key: ["events", "list", "en"],
        pages: [
          {
            items: [
              makeEvent("current", "lecture"),
              makeEvent("lecture-1", "lecture"),
              makeEvent("seminar-1", "seminar"),
            ],
          },
        ],
      },
    ]
    expect(
      readRelatedWithPages(entries, () => useRelatedEvents("current", "lecture", 2)).map(
        (item) => item.id
      )
    ).toEqual(["lecture-1", "seminar-1"])

    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "other-tab-nonce", hash: "other-account-hash" })
    )
    expect(isCurrentBrowserSession()).toBe(false)

    expect(readRelatedWithPages(entries, () => useRelatedEvents("current", "lecture", 2))).toEqual(
      []
    )
  })

  it("fills the remaining slots with other categories without repeating the same-category matches", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["events", "list", "en"],
          pages: [
            {
              items: [
                makeEvent("current", "lecture"),
                makeEvent("lecture-1", "lecture"),
                makeEvent("seminar-1", "seminar"),
                makeEvent("seminar-2", "seminar"),
                makeEvent("seminar-3", "seminar"),
              ],
            },
          ],
        },
      ],
      () => useRelatedEvents("current", "lecture", 3)
    )

    expect(related.map((item) => item.id)).toEqual(["lecture-1", "seminar-1", "seminar-2"])
  })

  it("deduplicates repeated event ids across cached queries and pages", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["events", "list", "query-a"],
          pages: [
            { items: [makeEvent("current", "lecture"), makeEvent("dup-1", "lecture")] },
            { items: [makeEvent("dup-1", "lecture"), makeEvent("unique-2", "seminar")] },
          ],
        },
        {
          key: ["events", "list", "query-b"],
          pages: [{ items: [makeEvent("dup-1", "lecture"), makeEvent("unique-3", "lecture")] }],
        },
      ],
      () => useRelatedEvents("current", "lecture", 4)
    )

    expect(related.map((item) => item.id)).toEqual(["dup-1", "unique-3", "unique-2"])
  })

  it("truncates same-category matches strictly to limit when more matches exist", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["events", "list", "en"],
          pages: [
            {
              items: [
                makeEvent("current", "lecture"),
                makeEvent("lecture-1", "lecture"),
                makeEvent("lecture-2", "lecture"),
                makeEvent("lecture-3", "lecture"),
                makeEvent("lecture-4", "lecture"),
              ],
            },
          ],
        },
      ],
      () => useRelatedEvents("current", "lecture", 2)
    )

    expect(related.map((item) => item.id)).toEqual(["lecture-1", "lecture-2"])
  })

  it("returns an empty list when limit is NaN instead of returning uncapped items", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["events", "list", "en"],
          pages: [
            {
              items: [
                makeEvent("current", "lecture"),
                makeEvent("lecture-1", "lecture"),
                makeEvent("seminar-1", "seminar"),
              ],
            },
          ],
        },
      ],
      () => useRelatedEvents("current", "lecture", Number.NaN)
    )

    expect(related).toEqual([])
  })

  it("returns an empty list without backfilling other categories when limit is negative", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["events", "list", "en"],
          pages: [
            {
              items: [
                makeEvent("current", "lecture"),
                makeEvent("seminar-1", "seminar"),
                makeEvent("seminar-2", "seminar"),
                makeEvent("seminar-3", "seminar"),
              ],
            },
          ],
        },
      ],
      () => useRelatedEvents("current", "lecture", -1)
    )

    expect(related).toEqual([])
  })
})
