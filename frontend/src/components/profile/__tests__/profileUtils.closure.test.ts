import { describe, expect, it, vi } from "vitest"

import {
  buildVCardString,
  formatAchievementDate,
  parseAchievementDrafts,
  parseAchievements,
  serializeAchievementDrafts,
} from "@/components/profile/profileUtils"
import type { User } from "@/types/User"

describe("achievement records", () => {
  it("splits line-based records on line breaks only, so names keep commas", () => {
    expect(
      parseAchievements("Olympiad, first place|GUU|2026-04\nDean's list; spring|Faculty")
    ).toMatchObject([
      { name: "Olympiad, first place", issuer: "GUU", date: "2026-04" },
      { name: "Dean's list; spring", issuer: "Faculty", date: undefined },
    ])
    // Values without a line break keep the older comma/semicolon separators.
    expect(parseAchievements("Award|GUU, Mentor; Speaker").map((item) => item.name)).toEqual([
      "Award",
      "Mentor",
      "Speaker",
    ])
    expect(parseAchievements("A\r\n\r\n ,; \rB").map((item) => item.name)).toEqual(["A", "B"])
  })

  it("round-trips editor drafts through the stored string", () => {
    const stored = "Hackathon winner|Student council|2026-04|https://example.test/a\nMentor"
    const drafts = parseAchievementDrafts(stored)
    expect(drafts).toEqual([
      {
        name: "Hackathon winner",
        issuer: "Student council",
        date: "2026-04",
        url: "https://example.test/a",
      },
      { name: "Mentor", issuer: "", date: "", url: "" },
    ])
    expect(serializeAchievementDrafts(drafts)).toBe(stored)
    // The editor keeps the raw link; only the read-only list sanitises it.
    expect(parseAchievementDrafts("Award|GUU|2026|javascript:alert(1)")[0]?.url).toBe(
      "javascript:alert(1)"
    )
  })

  it("serialises drafts without empty records, trailing fields or separators in fields", () => {
    expect(serializeAchievementDrafts([])).toBe("")
    expect(
      serializeAchievementDrafts([
        { name: "  ", issuer: "", date: "", url: "" },
        { name: "Award", issuer: "", date: "2026-04", url: "" },
        { name: "", issuer: "Only issuer", date: "", url: "" },
        { name: "Two\nlines | here", issuer: "", date: "", url: "" },
      ])
    ).toBe("Award||2026-04\n|Only issuer\nTwo lines here")
    // A lone record with a comma is marked as line-based by a trailing break.
    expect(serializeAchievementDrafts([{ name: "A, B", issuer: "", date: "", url: "" }])).toBe(
      "A, B\n"
    )
    expect(serializeAchievementDrafts([{ name: "Plain", issuer: "", date: "", url: "" }])).toBe(
      "Plain"
    )
  })

  it.each([
    ["2026-04", "en-US", null, "April 2026"],
    ["2026-04", "ru", null, "апрель 2026 г."],
    ["2026-04-15", "en-US", null, "April 15, 2026"],
    // Calendar values never shift with the zone.
    ["2026-01", "en-US", "Pacific/Kiritimati", "January 2026"],
    ["2026-01-01", "en-US", "Pacific/Pago_Pago", "January 1, 2026"],
    // An instant is placed on the campus calendar: 22:30 UTC is already
    // 1 May in Moscow.
    ["2026-04-30T22:30:00Z", "en-US", "Europe/Moscow", "May 1, 2026"],
    ["2026-04-30T22:30:00Z", "en-US", "UTC", "April 30, 2026"],
    // Without a zone, or for anything else, the value is shown as written.
    ["2026-04-30T22:30:00Z", "en-US", null, "2026-04-30T22:30:00Z"],
    ["2026-13", "en-US", null, "2026-13"],
    ["2026-02-30", "en-US", null, "2026-02-30"],
    ["2026-13-01", "en-US", null, "2026-13-01"],
    ["2026-04-30Tlater", "en-US", "UTC", "2026-04-30Tlater"],
    ["2026", "en-US", "UTC", "2026"],
    ["  ", "en-US", "UTC", ""],
    [undefined, "en-US", "UTC", ""],
  ] as const)("formats the achievement date %s (%s, %s)", (value, locale, zone, expected) => {
    expect(formatAchievementDate(value, locale, zone)).toBe(expected)
  })
})

describe("profileUtils closure paths", () => {
  it("parses null, empty, and delimited achievement records", () => {
    expect(parseAchievements(null)).toEqual([])
    expect(parseAchievements("  , ;\n  ")).toEqual([])
    expect(parseAchievements("Dean's list | GUU | 2026 | https://example.test\nMentor")).toEqual([
      {
        key: "Dean's list | GUU | 2026 | https://example.test-0",
        name: "Dean's list",
        issuer: "GUU",
        date: "2026",
        url: "https://example.test",
      },
      { key: "Mentor-1", name: "Mentor", issuer: undefined, date: undefined, url: undefined },
    ])

    expect(parseAchievements("| Faculty | 2026")).toEqual([
      {
        key: "| Faculty | 2026-0",
        name: "| Faculty | 2026",
        issuer: "Faculty",
        date: "2026",
        url: undefined,
      },
    ])
  })

  it.each([
    "https://example.test/award",
    "http://example.test/award",
    "/awards/2026",
    "awards/2026",
    "../awards/2026",
    "?award=2026",
    "#award",
  ])("preserves safe achievement URL spelling: %s", (url) => {
    const [achievement] = parseAchievements(`Award | Faculty | 2026 | ${url}`)
    expect(achievement).toMatchObject({ name: "Award", issuer: "Faculty", date: "2026", url })
  })

  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "https://user:pass@example.test/award",
    "https://user@example.test/award",
    "//user:pass@example.test/award",
    "https://example.test/a\tb",
    "https://example.test/a\u0000b",
    "https://example.test/a\u007fb",
    "https://example.test/a\u0085b",
    "https://[::1",
  ])("omits an unsafe achievement URL without dropping its record: %s", (url) => {
    const [achievement] = parseAchievements(`Award | Faculty | 2026 | ${url}`)
    expect(achievement).toMatchObject({
      name: "Award",
      issuer: "Faculty",
      date: "2026",
      url: undefined,
    })
  })

  it("takes the organization and the title from the fields the server sends", () => {
    const fromServer: Partial<User> = {
      full_name: "Ada Lovelace",
      profile_department: "Mathematics",
      profile_status: "Student",
    }

    const lines = buildVCardString(fromServer).split("\r\n")

    expect(lines).toContain("ORG:Mathematics")
    expect(lines).toContain("TITLE:Student")
  })

  it("builds vCards with optional contact fields", () => {
    const full = buildVCardString({
      full_name: "Ada Lovelace",
      email: "ada@example.test",
      institute: "GUU",
      profile_department: "Computer Science",
      position: "Researcher",
      profile_status: "Student",
    })
    expect(full).toContain("FN:Ada Lovelace")
    expect(full).toContain("EMAIL:ada@example.test")
    expect(full).toContain("ORG:GUU")
    expect(full).toContain("TITLE:Researcher")
    expect(full).toContain(`URL:${window.location.href}`)
    expect(full).toMatch(/^BEGIN:VCARD\r\nVERSION:4\.0/)
    expect(full.endsWith("END:VCARD")).toBe(true)

    expect(buildVCardString({ full_name: null, email: null })).toBe(
      `BEGIN:VCARD\r\nVERSION:4.0\r\nFN:\r\nURL:${window.location.href}\r\nEND:VCARD`
    )
  })

  it("uses department/status fallbacks and supports server-side vCards", () => {
    const partial = buildVCardString({
      full_name: "Server User",
      institute: "",
      profile_department: "Mathematics; Physics, Lab\\Wing\r\nCampus",
      position: "",
      profile_status: "Student",
    })
    expect(partial.split("\r\n")).toContain("ORG:Mathematics\\; Physics\\, Lab\\\\Wing\\nCampus")
    expect(partial).toContain("TITLE:Student")

    vi.stubGlobal("window", undefined)
    try {
      expect(buildVCardString({ full_name: "SSR User" })).toBe(
        "BEGIN:VCARD\r\nVERSION:4.0\r\nFN:SSR User\r\nEND:VCARD"
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("escapes structured-text delimiters and line breaks only in the organization component", () => {
    const vCard = buildVCardString({
      full_name: "Ada Lovelace",
      email: "ada@example.test",
      institute: "Faculty; Institute, North\\South\r\nCampus",
      position: "Researcher",
    })

    const lines = vCard.split("\r\n")
    expect(lines).toContain("FN:Ada Lovelace")
    expect(lines).toContain("EMAIL:ada@example.test")
    expect(lines).toContain("ORG:Faculty\\; Institute\\, North\\\\South\\nCampus")
    expect(lines).toContain("TITLE:Researcher")
  })

  it("neutralizes vCard newline and delimiter injection in name, email, and title fields", () => {
    const vCard = buildVCardString({
      full_name: "Ada\r\nTEL:911;Evil,Name\\Test",
      email: "ada@example.test\r\nTEL:555",
      position: "Lead\nNOTE:Injected;Role,One\\Two",
    })

    const lines = vCard.split("\r\n")
    expect(lines).toContain("FN:Ada\\nTEL:911\\;Evil\\,Name\\\\Test")
    expect(lines).toContain("EMAIL:ada@example.testTEL:555")
    expect(lines).toContain("TITLE:Lead\\nNOTE:Injected\\;Role\\,One\\\\Two")
    expect(lines.some((line) => line.startsWith("TEL:"))).toBe(false)
    expect(lines.some((line) => line.startsWith("NOTE:"))).toBe(false)
  })
})
