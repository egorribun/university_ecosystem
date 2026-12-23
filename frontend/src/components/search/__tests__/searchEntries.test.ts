import { describe, expect, it, vi } from "vitest"
import { getCampusEntries } from "@/components/search/campusEntries"
import { getScheduleEntries, type LessonLabels } from "@/components/search/scheduleEntries"
import { getSectionEntries } from "@/components/search/sectionEntries"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import * as campusData from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"

const { getCampusBuildings } = campusData

const key = (name: string) => name

describe("getSectionEntries", () => {
  const settings = "navigation:menu.settings"
  const under = (tab: string) => `${settings} · settings:tabs.${tab}`
  const setting = (id: string, tab: string, title: string, summary: string, keywords = "") => ({
    key: `section:settings:${id}`,
    kind: "section",
    title,
    summary,
    url: `/settings?tab=${tab}`,
    keywords,
  })
  const page = (url: string, title: string) => ({
    key: `section:${url}`,
    kind: "section",
    title,
    summary: "",
    url,
  })

  const shared = [
    page("/dashboard", "navigation:menu.dashboard"),
    page("/news", "navigation:menu.news"),
    page("/schedule", "navigation:menu.schedule"),
    page("/events", "navigation:menu.events"),
    page("/activity", "navigation:menu.activity"),
    page("/map", "navigation:menu.map"),
  ]
  const own = [
    page("/messenger", "messenger:title"),
    page("/settings", settings),
    setting("account", "account", "settings:tabs.account", settings),
    setting("general", "general", "settings:tabs.general", settings),
    setting("security", "security", "settings:tabs.security", settings, "settings:security.title"),
    setting("notifications", "notifications", "settings:tabs.notifications", settings),
    setting("sessions", "sessions", "settings:tabs.sessions", settings, "settings:sessions.title"),
    setting(
      "theme",
      "general",
      "settings:appearance.theme.title",
      under("general"),
      "settings:appearance.theme.subtitle"
    ),
    setting(
      "language",
      "general",
      "settings:appearance.language.title",
      under("general"),
      "settings:appearance.language.subtitle"
    ),
    setting("email", "security", "settings:security.email.title", under("security")),
    setting("password", "security", "settings:security.password.title", under("security")),
    setting("recovery", "security", "settings:security.recovery.title", under("security")),
    setting("push", "notifications", "settings:notifications.push.title", under("notifications")),
    setting(
      "quiet-hours",
      "notifications",
      "settings:notifications.toggles.dnd.label",
      under("notifications")
    ),
  ]

  it("lists the pages of the menu, messages and every setting", () => {
    expect(getSectionEntries(key, "student")).toEqual([...shared, ...own])
  })

  it("adds the admin pages for an admin", () => {
    expect(getSectionEntries(key, "admin")).toEqual([
      ...shared,
      page("/admin/notifications", "navigation:menu.notificationsAdmin"),
      page("/admin/stories", "navigation:menu.stories"),
      page("/admin/users", "navigation:menu.users"),
      page("/admin/feature-flags", "navigation:menu.featureFlags"),
      page("/admin/audit", "navigation:menu.audit"),
      ...own,
    ])
  })
})

describe("getScheduleEntries", () => {
  const labels: LessonLabels = {
    weekdays: ["monday", "tuesday"],
    day: (weekday) => weekday.toUpperCase(),
    type: (type, display) => display ?? type ?? "",
    parity: (parity) => `${parity} week`,
  }
  const lesson = (patch: Partial<Lesson>): Lesson => ({
    id: "1",
    weekday: "monday",
    parity: "both",
    start_time: null,
    end_time: null,
    ...patch,
  })

  it("describes a lesson with everything it has", () => {
    const full = lesson({
      id: "a b",
      parity: "even",
      start_time: "09:00:00",
      end_time: "10:30:00",
      subject: "Algebra",
      teacher: "Noether",
      room: "B-101",
      lesson_type: "lecture",
      lesson_type_display: "Lecture",
    })
    const summary = "MONDAY · 09:00–10:30 · B-101 · Noether · Lecture · even week"

    expect(getScheduleEntries([full], labels)).toEqual([
      {
        key: "lesson:a b",
        kind: "lesson",
        title: "Algebra",
        summary,
        url: "/schedule?lesson=a%20b",
        keywords: summary,
      },
    ])
  })

  it("leaves no empty separators for what a lesson lacks", () => {
    const [bare] = getScheduleEntries([lesson({ end_time: "10:30:00" })], labels)
    expect(bare!.summary).toBe("MONDAY · 10:30")
  })

  it("names a lesson without a subject by its type", () => {
    const [untitled] = getScheduleEntries([lesson({ lesson_type: "lab" })], labels)
    expect(untitled!.title).toBe("lab")
  })

  it("orders by the day of the week and then by the start, leaving the input alone", () => {
    const lessons = [
      lesson({ id: "tue", weekday: "tuesday", start_time: "08:00:00" }),
      lesson({ id: "mon-late", start_time: "12:00:00" }),
      lesson({ id: "mon-early", start_time: "09:00:00" }),
      lesson({ id: "mon-untimed" }),
    ]

    expect(getScheduleEntries(lessons, labels).map((found) => found.key)).toEqual([
      "lesson:mon-untimed",
      "lesson:mon-early",
      "lesson:mon-late",
      "lesson:tue",
    ])
    expect(lessons[0]!.id).toBe("tue")
  })

  const orderOf = (lessons: Lesson[]) =>
    getScheduleEntries(lessons, labels).map((found) => found.key)

  it("orders two lessons of one day by their start", () => {
    const late = lesson({ id: "late", start_time: "12:00:00" })
    const early = lesson({ id: "early", start_time: "09:00:00" })

    expect(orderOf([late, early])).toEqual(["lesson:early", "lesson:late"])
  })

  it("puts a start it cannot read before the timed lessons of that day, however given", () => {
    const unread = lesson({ id: "unread", start_time: "soon" })
    const timed = lesson({ id: "timed", start_time: "09:00:00" })

    for (const given of [
      [unread, timed],
      [timed, unread],
    ]) {
      expect(orderOf(given)).toEqual(["lesson:unread", "lesson:timed"])
    }
  })
})

describe("getCampusEntries", () => {
  const t = (name: string, options: { ns: "map" }) => `${options.ns}:${name}`
  const entries = getCampusEntries("en", t)
  const byKey = (id: string) => entries.find((found) => found.key === id)
  const buildings = getCampusBuildings("en")

  it("lists every building, place and room once", () => {
    const rooms = buildings.flatMap((building) => building.floors.flatMap((floor) => floor.rooms))

    expect(entries).toHaveLength(buildings.length + CAMPUS_POIS.length + rooms.length)
    expect(new Set(entries.map((found) => found.key)).size).toBe(entries.length)
  })

  it("describes a building by its name, address and letter", () => {
    const [main] = buildings

    expect(byKey(`building:${main!.letter}`)).toEqual({
      key: `building:${main!.letter}`,
      kind: "building",
      title: main!.name,
      summary: main!.address,
      url: `/map?place=${encodeURIComponent(main!.letter)}`,
      alias: main!.letter,
      keywords: main!.address,
    })
  })

  it("takes the name and category of a place from the map translations", () => {
    expect(byKey("place:metro-vykhino")).toEqual({
      key: "place:metro-vykhino",
      kind: "place",
      title: "map:poi.items.metro-vykhino.name",
      summary: "map:poi.categories.transport",
      url: "/map?place=metro-vykhino",
      keywords: "map:poi.categories.transport",
    })
  })

  it("describes a room by its id and name, within its building", () => {
    const [main] = buildings
    const room = main!.floors[0]!.rooms[0]!
    expect(room.name).toBeTruthy()

    expect(byKey(`room:${room.id}`)).toEqual({
      key: `room:${room.id}`,
      kind: "room",
      title: `${room.id} · ${room.name}`,
      summary: main!.name,
      url: `/map?place=${encodeURIComponent(room.id)}`,
      keywords: `${main!.letter} ${room.number} ${main!.name}`,
    })
  })

  it("names a room without a name by its id", () => {
    const [main] = buildings
    const room = { ...main!.floors[0]!.rooms[0]!, name: undefined }
    vi.spyOn(campusData, "getCampusBuildings").mockReturnValueOnce([
      { ...main!, floors: [{ ...main!.floors[0]!, rooms: [room] }] },
    ])

    const found = getCampusEntries("en", t).find((entry) => entry.kind === "room")

    expect(found?.title).toBe(room.id)
  })
})
