import { describe, expect, it } from "vitest"
import { rankEntries, SEARCH_GROUP_LIMIT, type SearchEntry } from "@/components/search/searchItems"

const entry = (title: string, extra: Partial<SearchEntry> = {}): SearchEntry => ({
  key: title,
  kind: "section",
  title,
  summary: "",
  url: `/${title}`,
  ...extra,
})

const titles = (entries: SearchEntry[], query: string) =>
  rankEntries(entries, query).map((item) => item.title)

describe("rankEntries", () => {
  it("puts the title prefix first, then a word, then a substring, then keywords", () => {
    const entries = [
      entry("Lecture room", { keywords: "hall of fame" }),
      entry("Marshall museum"),
      entry("Main hall"),
      entry("Hall of residence"),
    ]

    expect(titles(entries, "hall")).toEqual([
      "Hall of residence",
      "Main hall",
      "Marshall museum",
      "Lecture room",
    ])
  })

  it("keeps the given order between equally good entries", () => {
    const entries = [entry("Room B"), entry("Room A"), entry("Room C")]

    expect(titles(entries, "room")).toEqual(["Room B", "Room A", "Room C"])
  })

  it("requires every word of the query, in any order", () => {
    const entries = [entry("Main building"), entry("Main library"), entry("Sports building")]

    expect(titles(entries, "building main")).toEqual(["Main building"])
    expect(titles(entries, "main pool")).toEqual([])
  })

  it("finds words split between the title and the keywords", () => {
    const entries = [entry("Algebra", { keywords: "monday B-101" })]

    expect(titles(entries, "algebra monday")).toEqual(["Algebra"])
  })

  it("ranks a title holding every word above one that needs its keywords", () => {
    const entries = [entry("Main", { keywords: "library" }), entry("City library of Main street")]

    expect(titles(entries, "main library")).toEqual(["City library of Main street", "Main"])
  })

  it("does not join the end of one field to the start of the next", () => {
    const entries = [entry("Abc", { keywords: "def" }), entry("Ghi", { alias: "jkl" })]

    expect(titles(entries, "cd")).toEqual([])
    expect(titles(entries, "ij")).toEqual([])
  })

  it("starts words after any punctuation", () => {
    const entries = [entry("Корпус x101"), entry("ГУК-101 · Зал")]

    expect(titles(entries, "101")).toEqual(["ГУК-101 · Зал", "Корпус x101"])
  })

  it("ignores case, extra spaces and the difference between ё and е", () => {
    const entries = [entry("Зачётная книжка"), entry("Учебный план")]

    expect(titles(entries, "  ЗАЧЕТНАЯ    книжка ")).toEqual(["Зачётная книжка"])
    expect(titles([entry("Зачетная книжка")], "зачётная")).toEqual(["Зачетная книжка"])
  })

  it("treats a query with extra spaces as the title prefix it spells", () => {
    const entries = [entry("The main hall"), entry("Main hall")]

    expect(titles(entries, "main    hall")).toEqual(["Main hall", "The main hall"])
  })

  it("puts the entry whose short name was typed before titles that only contain it", () => {
    const entries = [
      entry("Room A in the annex"),
      entry("Main building", { alias: "A" }),
      entry("Annex", { alias: "AB" }),
    ]

    expect(titles(entries, "a")).toEqual(["Main building", "Annex", "Room A in the annex"])
    expect(titles(entries, "ab")).toEqual(["Annex"])
  })

  it("gives no head start to a short name that was not typed", () => {
    const entries = [entry("The annex building", { alias: "x" }), entry("Building main")]

    expect(titles(entries, "building")).toEqual(["Building main", "The annex building"])
  })

  it("finds nothing for a query of spaces", () => {
    expect(rankEntries([entry("Anything")], "   ")).toEqual([])
  })

  it("returns five entries at most, the best ones", () => {
    const entries = [...[1, 2, 3, 4, 5, 6].map((n) => entry(`A hall ${n}`)), entry("Hall")]

    expect(SEARCH_GROUP_LIMIT).toBe(5)
    expect(titles(entries, "hall")).toEqual([
      "Hall",
      "A hall 1",
      "A hall 2",
      "A hall 3",
      "A hall 4",
    ])
  })

  it("hands out rows without what was only used to find them", () => {
    const entries = [entry("Main building", { alias: "A", keywords: "address" })]

    expect(rankEntries(entries, "main")).toStrictEqual([
      {
        key: "Main building",
        kind: "section",
        title: "Main building",
        summary: "",
        url: "/Main building",
      },
    ])
  })
})
