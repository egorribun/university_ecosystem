import * as v from "valibot"

import { searchChoice, searchText } from "@/utils/searchParams"

/**
 * News route search-param schema — URL-sync. Kept apart from the form schema:
 * the route is part of the start bundle, the form and its photo rules are not.
 *
 * Mirrors Events' convention (`q/cat/sort/...`) so cross-page UX is
 * consistent: refresh preserves filters, share links preserve filters,
 * and users can bookmark a filtered view.
 *
 * Keys intentionally short — the URL bar has limited screen real estate
 * on mobile and these surface in share-sheet previews.
 *
 *   q    — free-text search query (no length cap — client-side validates)
 *   cat  — category slug | "all" | "saved" (bookmarks view)
 *   sort — "newest" | "popular"
 */
export const newsSearchSchema = v.object({
  q: searchText(),
  cat: searchText(),
  sort: searchChoice(["newest", "popular"]),
})
