import { cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useRelatedNews } from "../useRelatedNews"
import { readRelatedWithPages, renderRelatedSsrIds } from "./relatedListTestHelpers"

function makeNews(id: string, title: string, content: string): NewsItem {
  return {
    id,
    title,
    content,
    created_at: "2026-01-01T00:00:00Z",
  }
}

describe("useRelatedNews behavioral contracts", () => {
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

  it("renders cached related news during SSR when window and localStorage are unavailable", () => {
    const html = renderRelatedSsrIds(
      [
        {
          key: ["news", "list", "en"],
          pages: [
            {
              items: [
                makeNews("current", "Exam schedule", "Semester lecture dates"),
                makeNews("ssr-news-1", "Lecture update", "Exam room changed"),
                makeNews("ssr-news-2", "Football match", "Campus tournament finals"),
              ],
            },
          ],
        },
      ],
      () => useRelatedNews("current", "education", 2)
    )

    expect(html).toBe("<span>ssr-news-1,ssr-news-2</span>")
  })

  it("deduplicates repeated news ids across cached queries and pages", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["news", "list", "query-a"],
          pages: [
            {
              items: [
                makeNews("current", "Exam note", "Semester schedule"),
                makeNews("dup-1", "Lecture series", "Diploma exam info"),
              ],
            },
            {
              items: [
                makeNews("dup-1", "Lecture series", "Diploma exam info"),
                makeNews("unique-2", "Football cup", "Sport tournament"),
              ],
            },
          ],
        },
        {
          key: ["news", "list", "query-b"],
          pages: [
            {
              items: [
                makeNews("dup-1", "Lecture series", "Diploma exam info"),
                makeNews("unique-3", "Scholarship notice", "Education grant"),
              ],
            },
          ],
        },
      ],
      () => useRelatedNews("current", "education", 4)
    )

    expect(related.map((item) => item.id)).toEqual(["dup-1", "unique-3", "unique-2"])
  })

  it("truncates same-category matches strictly to limit when more matches exist", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["news", "list", "en"],
          pages: [
            {
              items: [
                makeNews("current", "Exam schedule", "Semester dates"),
                makeNews("edu-1", "Lecture 1", "Exam prep"),
                makeNews("edu-2", "Lecture 2", "Diploma rules"),
                makeNews("edu-3", "Lecture 3", "Scholarship update"),
                makeNews("edu-4", "Lecture 4", "Education seminar"),
              ],
            },
          ],
        },
      ],
      () => useRelatedNews("current", "education", 2)
    )

    expect(related.map((item) => item.id)).toEqual(["edu-1", "edu-2"])
  })

  it("returns an empty list when limit is NaN instead of returning uncapped items", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["news", "list", "en"],
          pages: [
            {
              items: [
                makeNews("current", "Exam schedule", "Semester dates"),
                makeNews("edu-1", "Lecture 1", "Exam prep"),
                makeNews("sport-1", "Basketball", "Tournament"),
              ],
            },
          ],
        },
      ],
      () => useRelatedNews("current", "education", Number.NaN)
    )

    expect(related).toEqual([])
  })

  it("returns an empty list without backfilling other categories when limit is negative", () => {
    const related = readRelatedWithPages(
      [
        {
          key: ["news", "list", "en"],
          pages: [
            {
              items: [
                makeNews("current", "Exam schedule", "Semester dates"),
                makeNews("sport-1", "Football cup", "Campus tournament"),
                makeNews("sport-2", "Basketball finals", "Sport competition"),
                makeNews("sport-3", "Swimming meet", "University sport"),
              ],
            },
          ],
        },
      ],
      () => useRelatedNews("current", "education", -1)
    )

    expect(related).toEqual([])
  })
})
