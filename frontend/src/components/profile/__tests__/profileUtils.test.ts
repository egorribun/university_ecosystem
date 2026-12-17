import { describe, expect, it, vi } from "vitest"
import {
  buildVCardString,
  formatAchievementDate,
  parseAchievements,
  serializeAchievementDrafts,
} from "@/components/profile/profileUtils"

describe("profileUtils", () => {
  it("rejects protocol-relative achievement URLs without credentials while preserving URLs ending in double slashes", () => {
    const [protocolRelative] = parseAchievements("Award | GUU | 2026 | //evil.example/award")
    expect(protocolRelative).toMatchObject({
      name: "Award",
      issuer: "GUU",
      date: "2026",
      url: undefined,
    })

    const [trailingSlashes] = parseAchievements("Award | GUU | 2026 | https://example.test/award//")
    expect(trailingSlashes).toMatchObject({
      name: "Award",
      issuer: "GUU",
      date: "2026",
      url: "https://example.test/award//",
    })
  })

  it("trims surrounding whitespace from parsed achievement record keys and fallback names", () => {
    expect(parseAchievements("  Award | GUU  ,  Mentor  ")).toEqual([
      {
        key: "Award | GUU-0",
        name: "Award",
        issuer: "GUU",
        date: undefined,
        url: undefined,
      },
      {
        key: "Mentor-1",
        name: "Mentor",
        issuer: undefined,
        date: undefined,
        url: undefined,
      },
    ])

    expect(parseAchievements("  | Faculty  ")).toEqual([
      {
        key: "| Faculty-0",
        name: "| Faculty",
        issuer: "Faculty",
        date: undefined,
        url: undefined,
      },
    ])
  })

  it("collapses consecutive line and pipe separators inside serialized fields to a single space", () => {
    expect(
      serializeAchievementDrafts([
        { name: "Line1\r\nLine2||Line3\n\nLine4", issuer: "", date: "", url: "" },
      ])
    ).toBe("Line1 Line2 Line3 Line4")
  })

  it("joins multiple records with newlines even when the first record contains a comma or semicolon", () => {
    expect(
      serializeAchievementDrafts([
        { name: "Olympiad, 1st", issuer: "", date: "", url: "" },
        { name: "Mentor", issuer: "", date: "", url: "" },
      ])
    ).toBe("Olympiad, 1st\nMentor")

    expect(
      serializeAchievementDrafts([
        { name: "Track; Honors", issuer: "", date: "", url: "" },
        { name: "Mentor", issuer: "", date: "", url: "" },
      ])
    ).toBe("Track; Honors\nMentor")
  })

  it.each([
    ["circa 2026-04", "en-US", null, "circa 2026-04"],
    ["Award 2026-04-15", "en-US", null, "Award 2026-04-15"],
    ["+002026-04-30T22:30:00Z", "en-US", "UTC", "+002026-04-30T22:30:00Z"],
    ["2026-00", "en-US", null, "2026-00"],
    ["2026-12", "en-US", null, "December 2026"],
  ] as const)(
    "keeps prefixed or out-of-range achievement dates verbatim while formatting December (%s)",
    (value, locale, timeZone, expected) => {
      expect(formatAchievementDate(value, locale, timeZone)).toBe(expected)
    }
  )

  it("strips carriage returns and line feeds from the page URL in vCards without inserting replacement text", () => {
    vi.stubGlobal("window", {
      location: { href: "https://campus.example/profile\r\nTEL:911" },
    })
    try {
      const lines = buildVCardString({ full_name: "Ada" }).split("\r\n")
      expect(lines).toContain("URL:https://campus.example/profileTEL:911")
      expect(lines.some((line) => line.startsWith("TEL:"))).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
