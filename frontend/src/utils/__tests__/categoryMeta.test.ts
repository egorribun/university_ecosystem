import { describe, expect, it } from "vitest"
import { resolveCategoryMeta, type CategoryMetaRule } from "@/utils/categoryMeta"

type SampleCategory = "lecture" | "workshop" | "other"

const RULES: readonly CategoryMetaRule<SampleCategory>[] = [
  { id: "lecture", labelKey: "events:categories.lecture", color: "blue" },
  { id: "workshop", labelKey: "events:categories.workshop", color: "emerald" },
]

const FALLBACK: CategoryMetaRule<SampleCategory> = {
  id: "other",
  labelKey: "events:categories.other",
  color: "slate",
}

describe("resolveCategoryMeta", () => {
  it("returns labelKey and color for a matching rule", () => {
    expect(resolveCategoryMeta("lecture", RULES, FALLBACK)).toEqual({
      labelKey: "events:categories.lecture",
      color: "blue",
    })
    expect(resolveCategoryMeta("workshop", RULES, FALLBACK)).toEqual({
      labelKey: "events:categories.workshop",
      color: "emerald",
    })
  })

  it("falls back to fallback metadata when category is not in rules", () => {
    expect(resolveCategoryMeta("other", RULES, FALLBACK)).toEqual({
      labelKey: "events:categories.other",
      color: "slate",
    })
    expect(resolveCategoryMeta("other", [], FALLBACK)).toEqual({
      labelKey: "events:categories.other",
      color: "slate",
    })
  })
})
