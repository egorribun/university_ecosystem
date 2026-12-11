import { describe, expect, it } from "vitest"
import { resolveEventsTotal, type EventsTotalInput } from "../eventsCount"

const input = (overrides: Partial<EventsTotalInput> = {}): EventsTotalInput => ({
  tab: "active",
  narrowsClientSide: false,
  visibleCount: 12,
  serverTotal: 50,
  isComplete: false,
  ...overrides,
})

describe("resolveEventsTotal", () => {
  it("shows the server total while later pages are not loaded yet", () => {
    expect(resolveEventsTotal(input())).toBe(50)
    expect(resolveEventsTotal(input({ tab: "archive", serverTotal: 0, visibleCount: 0 }))).toBe(0)
  })

  it("never shows fewer events than are already on screen", () => {
    expect(resolveEventsTotal(input({ serverTotal: 10, visibleCount: 24 }))).toBe(24)
  })

  it("counts the visible events once the list is complete", () => {
    expect(resolveEventsTotal(input({ isComplete: true, visibleCount: 49 }))).toBe(49)
    expect(
      resolveEventsTotal(
        input({ isComplete: true, narrowsClientSide: true, visibleCount: 3, serverTotal: null })
      )
    ).toBe(3)
  })

  it("hides the count while client-side filters still miss pages", () => {
    expect(resolveEventsTotal(input({ narrowsClientSide: true }))).toBeUndefined()
  })

  it.each([null, undefined, -1, 1.5, Number.NaN])(
    "hides the count while an incomplete list has no usable total (%s)",
    (serverTotal) => {
      expect(resolveEventsTotal(input({ serverTotal }))).toBeUndefined()
    }
  )

  it("does not show a count on My events, whose pages carry no total", () => {
    expect(resolveEventsTotal(input({ tab: "my", isComplete: true }))).toBeUndefined()
  })
})
