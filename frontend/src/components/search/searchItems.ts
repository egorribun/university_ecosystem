/** A row of the search dialog, whichever source answered it. */
export interface SearchItem {
  key: string
  kind: "news" | "events" | "chat" | "section" | "lesson" | "building" | "room" | "place"
  title: string
  summary: string
  url: string
}

export type SearchGroupId = "sections" | "schedule" | "campus" | "chats" | "content"

export interface SearchGroup {
  id: SearchGroupId
  items: SearchItem[]
}

/** A row the browser can match itself; `keywords` find it without being shown. */
export interface SearchEntry extends SearchItem {
  keywords?: string
  /** The short name people type for it, such as a building letter. */
  alias?: string
}

/** Rows per group for the sources answered in the browser and for chats. */
export const SEARCH_GROUP_LIMIT = 5

const normalize = (value: string): string => value.toLowerCase().replaceAll("ё", "е")

/**
 * The entries containing every word of the query, best first: the title starts
 * with the query or the query is the alias, a word of the title starts with the
 * first word, the title has all the words, the keywords have them. Ties keep the
 * order of `entries`.
 */
export function rankEntries(entries: readonly SearchEntry[], query: string): SearchItem[] {
  const words = normalize(query).split(/\s/).filter(Boolean)
  const [first] = words
  if (first === undefined) return []
  const phrase = words.join(" ")

  const ranked: { item: SearchItem; rank: number }[] = []
  for (const { keywords, alias, ...item } of entries) {
    const title = normalize(item.title)
    // A missing alias or keyword line joins as nothing.
    const text = normalize([item.title, alias, keywords].join(" "))
    if (!words.every((word) => text.includes(word))) continue
    let rank = 3
    if (title.startsWith(phrase) || (alias !== undefined && normalize(alias) === phrase)) rank = 0
    else if (words.every((word) => title.includes(word)))
      rank = title.split(/[^\p{L}\p{N}]/u).some((part) => part.startsWith(first)) ? 1 : 2
    ranked.push({ item, rank })
  }
  return ranked
    .sort((a, b) => a.rank - b.rank)
    .slice(0, SEARCH_GROUP_LIMIT)
    .map(({ item }) => item)
}
