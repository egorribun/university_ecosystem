import { escapeTextAngles } from "@/utils/htmlTags"

/**
 * Estimate reading time in minutes from text content.
 * Strips HTML tags before counting words. Returns null for empty content.
 * Average reading speed: 220 words/min (accommodates multilingual text).
 */
export function estimateReadingTime(content: string): number | null {
  const source = escapeTextAngles(content)
  // No tag ends after the last ">", and a search from each "<" there reads on to
  // the end of the text.
  const tagsEnd = source.lastIndexOf(">") + 1
  // Only what can open a tag: in "a < b" and "x <y" the sign is part of the text.
  const stripped = source.slice(0, tagsEnd).replace(/<[A-Za-z!/?][^>]*>/g, " ")
  const text = (stripped + source.slice(tagsEnd)).replace(/\s+/g, " ").trim()
  if (!text) return null
  // The text is already collapsed to single spaces and trimmed.
  const words = text.split(" ").length
  return Math.max(1, Math.round(words / 220))
}
