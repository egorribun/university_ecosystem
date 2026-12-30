import * as v from "valibot"
import { isValidWeekOffset } from "@/utils/scheduleUtils"

/**
 * Schedule route search-param schema — URL-sync.
 *
 * Only `w`, `lesson`, and `group` are URL-synced. compactMode /
 * showPastLessons / hiddenWeekdays stay in Zustand `useScheduleUIStore`
 * because they are user preferences, not shareable view state — the store
 * persists them to localStorage for cross-session continuity.
 *
 *   w — signed integer offset from current week (0 = this week, -1 =
 *       previous, +1 = next). Absent when w=0 (clean URL).
 *
 *   lesson — a lesson whose details to open once, as the search dialog links
 *       it; the page removes it from the URL after opening them.
 *
 *   group — the group whose timetable holds that lesson, for a viewer whose
 *       own group it is not; removed from the URL together with `lesson`.
 *
 * Accept BOTH number and numeric-string for `w`.
 *
 * Per the Map URL-sync gotcha (`features/map/schema.ts`),
 * TanStack Router's `parseSearch` coerces numeric-looking URL params to
 * numbers — so `?w=1` arrives at the route's `validateSearch` as the
 * NUMBER `1`, not the string `"1"`. The previous schema `v.string` then
 * rejected with "Invalid type: Expected string but received 1", crashing
 * the route's SSR with a 500. The `?w=N` URL is reachable via
 * `ScheduleSettingsPanel` / `ScheduleMobileView` (updating `useScheduleUIStore`,
 * which `useScheduleURLSync` syncs via `useURLState.setParam("w", number | "")`;
 * manually constructed string URLs also need the string branch).
 *
 * Same union pattern as `frontend/src/features/map/schema.ts`
 * `v.union([v.number(), v.pipe(v.string(), v.transform(parseFloat))])`
 * with an additional integer regex guard on the string variant (week
 * offset must be a signed integer; map coords can be floats).
 */
// `v.fallback` discards every validation issue, so the checks carry no messages.
export const scheduleSearchSchema = v.object({
  group: v.fallback(v.optional(v.string()), undefined),
  lesson: v.fallback(v.optional(v.string()), undefined),
  w: v.fallback(
    v.optional(
      v.pipe(
        v.union([
          v.pipe(v.number(), v.integer()),
          v.pipe(
            v.string(),
            v.regex(/^-?\d+$/),
            v.transform((s) => Number.parseInt(s, 10))
          ),
        ]),
        v.check((offset) => isValidWeekOffset(offset))
      )
    ),
    undefined
  ),
})
