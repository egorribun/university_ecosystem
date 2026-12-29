import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const STORAGE_KEY = "schedule-ui-preferences"

type DevtoolsWindow = Window & { __REDUX_DEVTOOLS_EXTENSION__?: unknown }

async function loadStore() {
  vi.resetModules()
  return (await import("../scheduleUIStore")).useScheduleUIStore
}

function storedState(): unknown {
  const raw = window.localStorage.getItem(STORAGE_KEY)
  return raw === null ? null : (JSON.parse(raw) as { state: unknown }).state
}

describe("scheduleUIStore", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    window.localStorage.clear()
  })

  it("hides and shows weekdays one at a time without touching the others", async () => {
    const store = await loadStore()

    store.getState().toggleWeekday(0)
    store.getState().toggleWeekday(2)
    store.getState().toggleWeekday(4)
    expect(store.getState().hiddenWeekdays).toEqual([0, 2, 4])

    store.getState().toggleWeekday(2)
    expect(store.getState().hiddenWeekdays).toEqual([0, 4])
  })

  it("persists only the display preferences under the schedule key", async () => {
    const store = await loadStore()

    store.getState().toggleWeekday(3)
    store.getState().togglePastLessons()
    store.getState().toggleCompactMode()
    store.getState().setWeekOffset(5)

    expect(storedState()).toEqual({
      hiddenWeekdays: [3],
      showPastLessons: false,
      compactMode: true,
    })
  })

  it("restores the stored preferences on the next visit and starts at the current week", async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          hiddenWeekdays: [5, 6],
          showPastLessons: false,
          compactMode: true,
        },
        version: 0,
      })
    )

    const store = await loadStore()

    expect(store.getState()).toMatchObject({
      hiddenWeekdays: [5, 6],
      showPastLessons: false,
      compactMode: true,
      weekOffset: 0,
    })
  })

  it("puts every preference back to its default on reset, including the week", async () => {
    const store = await loadStore()
    store.getState().toggleWeekday(1)
    store.getState().togglePastLessons()
    store.getState().toggleCompactMode()
    store.getState().nextWeek()

    store.getState().resetPreferences()

    expect(store.getState()).toMatchObject({
      weekOffset: 0,
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
    })
    expect(storedState()).toEqual({
      hiddenWeekdays: [],
      showPastLessons: true,
      compactMode: false,
    })
  })

  it.each([999999999, Number.NaN, 1.5])(
    "ignores invalid week offset %p without changing the existing offset",
    async (invalidOffset) => {
      const store = await loadStore()
      store.getState().setWeekOffset(2)

      store.getState().setWeekOffset(invalidOffset)

      expect(store.getState().weekOffset).toBe(2)
    }
  )

  it("clamps nextWeek and previousWeek at the representable week offset bounds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date("2026-06-15T12:00:00Z"))
      const store = await loadStore()

      store.getState().setWeekOffset(14282767)
      store.getState().nextWeek()
      expect(store.getState().weekOffset).toBe(14282767)

      store.getState().setWeekOffset(-14288623)
      expect(store.getState().weekOffset).toBe(-14288623)
      store.getState().previousWeek()
      expect(store.getState().weekOffset).toBe(-14288623)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("scheduleUIStore in Redux DevTools", () => {
  const host = window as DevtoolsWindow

  afterEach(() => {
    Reflect.deleteProperty(host, "__REDUX_DEVTOOLS_EXTENSION__")
    window.localStorage.clear()
  })

  it("connects as ScheduleUIStore and labels every action with its own name", async () => {
    const connection = {
      init: vi.fn(),
      send: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
      unsubscribe: vi.fn(),
      error: vi.fn(),
    }
    const connect = vi.fn(() => connection)
    host.__REDUX_DEVTOOLS_EXTENSION__ = { connect }

    const store = await loadStore()

    expect(connect).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ name: "ScheduleUIStore" }))

    connection.send.mockClear()
    const actions = store.getState()
    actions.setWeekOffset(3)
    actions.nextWeek()
    actions.previousWeek()
    actions.goToCurrentWeek()
    actions.toggleWeekday(2)
    actions.togglePastLessons()
    actions.toggleCompactMode()
    actions.resetPreferences()

    expect(connection.send.mock.calls.map(([action]) => action)).toEqual([
      { type: "setWeekOffset" },
      { type: "nextWeek" },
      { type: "previousWeek" },
      { type: "goToCurrentWeek" },
      { type: "toggleWeekday" },
      { type: "togglePastLessons" },
      { type: "toggleCompactMode" },
      { type: "resetPreferences" },
    ])
  })
})
