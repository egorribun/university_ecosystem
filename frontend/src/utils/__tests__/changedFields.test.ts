import { describe, expect, it } from "vitest"

import { changedFields } from "@/utils/changedFields"

describe("changedFields", () => {
  const opened = { title: "Fair", speaker: "", seats: 10, note: null as string | null }

  it("returns nothing for untouched values", () => {
    expect(changedFields({ ...opened }, opened)).toStrictEqual({})
  })

  it("returns only the entries that differ, emptied ones included", () => {
    expect(changedFields({ ...opened, title: "", speaker: "Ada" }, opened)).toStrictEqual({
      title: "",
      speaker: "Ada",
    })
  })

  it("tells null, zero and an empty text apart", () => {
    expect(changedFields({ ...opened, seats: 0, note: "" }, opened)).toStrictEqual({
      seats: 0,
      note: "",
    })
  })
})
