import * as v from "valibot"
import { describe, expect, it } from "vitest"

import { newsSearchSchema } from "@/features/news/searchSchema"

describe("newsSearchSchema contracts", () => {
  it("coerces numeric and boolean q and cat params to strings and drops non-scalars", () => {
    expect(v.parse(newsSearchSchema, { q: 12, cat: true, sort: "newest" })).toEqual({
      q: "12",
      cat: "true",
      sort: "newest",
    })

    expect(v.parse(newsSearchSchema, { q: ["a"], cat: { nested: 1 }, sort: "popular" })).toEqual({
      q: undefined,
      cat: undefined,
      sort: "popular",
    })
  })

  it("treats omitted search params as undefined without throwing", () => {
    expect(v.parse(newsSearchSchema, {})).toEqual({
      q: undefined,
      cat: undefined,
      sort: undefined,
    })
  })
})
