import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const SSR_LAYOUT_EFFECT_FILES = [
  "src/components/ui/SEO.tsx",
  "src/hooks/useScrollRestoration.ts",
  "src/components/events/EventCard/EventCardHero.tsx",
  "src/components/news/NewsCardHero.tsx",
  "src/components/schedule/ScheduleMiniCalendar.tsx",
  "src/hooks/useEventRegistration.ts",
  "src/components/stories/useStoryPlayback.ts",
] as const

describe("SSR isomorphic layout effect parity (QA-014)", () => {
  it.each(SSR_LAYOUT_EFFECT_FILES)(
    "%s uses useIsomorphicLayoutEffect instead of bare react useLayoutEffect",
    (relativePath) => {
      const source = readFileSync(resolve(process.cwd(), relativePath), "utf8")
      expect(source).not.toMatch(/\buseLayoutEffect\b/)
      expect(source).toContain("useIsomorphicLayoutEffect")
    }
  )
})
