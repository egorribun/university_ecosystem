import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

import { parseWsMessage } from "@/api/schemas/wsMessage"

const read = (relativePath: string) => readFileSync(resolve(process.cwd(), relativePath), "utf8")

describe("API and WebSocket cleanup contracts", () => {
  it("does not read undeclared VITE_API_SCHEMA_VERSION in etagCache", () => {
    expect(read("src/api/interceptors/etagCache.ts")).not.toContain("VITE_API_SCHEMA_VERSION")
  })

  it("does not read undeclared VITE_APP_VERSION in queryClient", () => {
    expect(read("src/app/queryClient.ts")).not.toContain("VITE_APP_VERSION")
  })

  it("rejects retired online_list WebSocket frames", () => {
    const frame = JSON.stringify({
      type: "online_list",
      users: ["22222222-2222-4222-8222-222222222222"],
    })
    expect(parseWsMessage(frame)).toBeNull()
  })

  it("removes redundant envelope alias and unreachable chat_id fallback in wsMessage", () => {
    const source = read("src/api/schemas/wsMessage.ts")
    expect(source).not.toMatch(/\bparsedRecord\b/u)
    expect(source).not.toMatch(/:\s*streamMetadata\.source\.room\b/u)
  })

  it("removes redundant dynamic client import from notifications API", () => {
    expect(read("src/api/notifications.ts")).not.toContain('await import("@/api/client")')
  })
})

describe("Service worker and database cleanup contracts", () => {
  it("removes unused sanitizeValue helper and blocked key set from sw/utils", () => {
    const source = read("src/sw/utils.ts")
    expect(source).not.toContain("BLOCKED_SANITIZE_KEYS")
    expect(source).not.toMatch(/\bfunction sanitizeValue\b/u)
  })

  it("removes unused lazy database wrapper module", () => {
    expect(existsSync(resolve(process.cwd(), "src/db/lazy.ts"))).toBe(false)
  })

  it("removes pass-through queue processors while keeping SW testing hook and sync tags", () => {
    for (const file of ["src/sw/offline.ts", "src/sw.ts", "src/types/global.d.ts"]) {
      const source = read(file)
      expect(source, file).not.toContain("processPendingNavigations")
      expect(source, file).not.toContain("processPendingReports")
    }
    const entry = read("src/sw.ts")
    expect(entry).toContain("self.__SW_TESTING__")
    expect(entry).toContain("export const queueSyncTags")
  })

  it("removes test-only queue re-exports from service worker entry", () => {
    const entry = read("src/sw.ts")
    expect(entry).not.toMatch(/\bexport const queueStores\b/u)
    expect(entry).not.toMatch(/\bexport const queueProcessors\b/u)
    expect(entry).not.toMatch(/\bexport const queueSanitizers\b/u)
  })
})

describe("CSS token and map style cleanup contracts", () => {
  it("removes shadowed --motion-stagger-medium from primitives while keeping semantics value", () => {
    expect(read("src/styles/tokens/primitives.css")).not.toContain("--motion-stagger-medium")
    expect(read("src/styles/tokens/semantics.css")).toContain("--motion-stagger-medium: 0.08s;")
  })

  it("removes unused slate and blue-300 color primitives", () => {
    const primitives = read("src/styles/tokens/primitives.css")
    for (const token of [
      "--color-slate-50",
      "--color-slate-200",
      "--color-slate-300",
      "--color-slate-400",
      "--color-blue-300",
    ]) {
      expect(primitives).not.toContain(token)
    }
  })

  it("removes unused motion tokens and legacy mappings across CSS, theme tokens, and sync script", () => {
    const primitives = read("src/styles/tokens/primitives.css")
    for (const token of [
      "--motion-duration-shimmer",
      "--motion-nav-transition",
      "--motion-delay-none",
      "--motion-delay-base",
      "--motion-delay-long",
    ]) {
      expect(primitives).not.toContain(token)
    }

    const semantics = read("src/styles/tokens/semantics.css")
    for (const token of [
      "--motion-slide-sm",
      "--motion-slide-md",
      "--motion-slide-lg",
      "--motion-scale-in",
      "--motion-scale-out",
    ]) {
      expect(semantics).not.toContain(token)
    }

    const tokensTs = read("src/theme/tokens.ts")
    for (const pattern of [
      /\bdelayBase:/u,
      /\bdelayLong:/u,
      /\bdelayNone:/u,
      /\bdurationShimmer:/u,
      /\bnavTransition:/u,
      /\bscaleIn:/u,
      /\bscaleOut:/u,
      /\bslideLg:/u,
      /\bslideMd:/u,
      /\bslideSm:/u,
      /\bstaggerDelay:/u,
    ]) {
      expect(tokensTs).not.toMatch(pattern)
    }

    const syncScript = read("scripts/sync-tokens.mjs")
    expect(syncScript).not.toContain('if (suffix === "stagger-medium") return "staggerDelay"')
    expect(syncScript).not.toContain('if (suffix === "nav-transition") return "navTransition"')
  })

  it("removes orphaned .map-building-pin--active::after rule", () => {
    expect(read("src/styles/tokens/map.css")).not.toContain(".map-building-pin--active::after")
  })
})

describe("Hook and form cleanup contracts", () => {
  it("removes write-only locale field from NewsEditSession", () => {
    const source = read("src/components/news/NewsCard.tsx")
    expect(source).not.toMatch(/type NewsEditSession = \{[^}]*\blocale:/su)
    expect(source).not.toContain("locale: language")
  })

  it("removes write-only listboxRef from Select", () => {
    expect(read("src/components/ui/Select.tsx")).not.toContain("listboxRef")
  })

  it("removes unused errorId prop from Field in NewsFormDialog", () => {
    expect(read("src/features/news/components/NewsFormDialog.tsx")).not.toContain("errorId")
  })

  it("removes unused fetchMoreError from useNotifications return object", () => {
    expect(read("src/hooks/useNotifications.ts")).not.toMatch(/\bfetchMoreError\s*:/u)
  })

  it("removes duplicate superseded navigation test in useNotifications.test.tsx", () => {
    const source = read("src/hooks/__tests__/useNotifications.test.tsx")
    const hasFirst = source.includes(
      "does not navigate after an older same-target request is superseded"
    )
    const hasSecond = source.includes(
      "does not navigate when an older same-target mutation succeeds after a newer attempt"
    )
    expect(hasFirst && hasSecond).toBe(false)
  })

  it("removes unused isLoading from useNewsInteraction", () => {
    const source = read("src/hooks/useNewsInteraction.ts")
    expect(source).not.toContain("const isLoading = interactionsQuery.isLoading")
    expect(source).not.toMatch(/^\s*isLoading,/mu)
  })

  it("keeps internal replay checkpoint limit and key helper non-exported", () => {
    const source = read("src/hooks/chatReplayCheckpoints.ts")
    expect(source).not.toMatch(/^export const REPLAY_CHECKPOINT_USER_LIMIT\b/mu)
    expect(source).not.toMatch(/^export function replayCheckpointKey\b/mu)
  })
})

describe("Component cleanup contracts", () => {
  it("removes dead dash-list-item class from dashboard list cards while preserving padding classes", () => {
    const eventsCard = read("src/components/dashboard/EventsCard.tsx")
    const newsCardList = read("src/components/dashboard/NewsCardList.tsx")
    const scheduleCard = read("src/components/dashboard/ScheduleCard.tsx")

    expect(eventsCard).not.toContain("dash-list-item")
    expect(eventsCard).toContain("px-0 py-0")
    expect(newsCardList).not.toContain("dash-list-item")
    expect(scheduleCard).not.toContain("dash-list-item")
    expect(scheduleCard).toContain("px-0 py-0")
  })

  it("removes unused delay prop and fade delay token from FadeSection and StoryList while keeping data-fade", () => {
    const fadeSection = read("src/components/motion/FadeSection.tsx")
    expect(fadeSection).not.toContain("--fade-delay")
    expect(fadeSection).not.toMatch(/\bdelay\s*:\s*string\b/u)
    expect(fadeSection).toContain("data-fade")

    const storyList = read("src/components/stories/StoryList.tsx")
    expect(storyList).not.toContain("FADE_DELAY_MS")
    expect(storyList).not.toContain("--fade-delay")
  })

  it("removes unused page-fade class, delay variable, and imports from PageFadeIn while keeping markers", () => {
    const source = read("src/components/motion/PageFadeIn.tsx")
    expect(source).not.toContain("--page-fade-delay")
    expect(source).not.toContain("CSSProperties")
    expect(source).not.toContain("motionTokens")
    expect(source).not.toMatch(/className="[^"]*\bpage-fade\b/u)
    expect(source).toContain("relative min-h-full")
    expect(source).toContain("data-page-fade")
    expect(source).toContain("data-ready")
  })

  it("removes dead accent, lesson-card, and grid-room classes from LessonCard", () => {
    const source = read("src/components/schedule/LessonCard.tsx")
    expect(source).not.toContain("sched-accent-default")
    expect(source).not.toContain("sched-lesson-card")
    expect(source).toContain("sched-card-item")
    expect(source).not.toContain("sched-grid-room")
  })

  it("removes dead sched-flip-active class from FlipCountdown while keeping flipping state", () => {
    const source = read("src/components/schedule/FlipCountdown.tsx")
    expect(source).not.toContain("sched-flip-active")
    expect(source).toContain("flipping")
  })

  it("removes dead map-amenities class from MapSidebar", () => {
    expect(read("src/components/map/MapSidebar.tsx")).not.toContain("map-amenities")
  })

  it("removes dead pin and popup wrapper classes from map markers", () => {
    const buildingMarker = read("src/components/map/BuildingMarker.tsx")
    expect(buildingMarker).not.toContain("map-pin-svg")
    expect(buildingMarker).not.toContain("map-popup-title-block")
    expect(read("src/components/map/EventMarker.tsx")).not.toContain("map-event-pin-svg")
  })

  it("removes dead nav-active class from NavbarOverflowMenu while keeping active utility classes", () => {
    const source = read("src/components/navbar/NavbarOverflowMenu.tsx")
    expect(source).not.toMatch(/\bnav-active\b(?!-color)/u)
    expect(source).toContain("text-(--nav-active-color) bg-(--bg-surface-hover)")
  })

  it("removes dead profile-detail-row class from DetailRow", () => {
    expect(read("src/components/profile/DetailRow.tsx")).not.toContain("profile-detail-row")
  })

  it("removes unused about and about_en draft fields from EventCreateDialog", () => {
    const source = read("src/components/events/EventCreateDialog.tsx")
    expect(source).not.toMatch(/\babout(?:_en)?\s*:/u)
  })

  it("removes stale AI-powered search foundation comment from SearchDialog", () => {
    expect(read("src/components/search/SearchDialog.tsx")).not.toContain(
      "AI-powered search foundation"
    )
  })
})
