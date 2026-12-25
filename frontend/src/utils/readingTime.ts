import { escapeTextAngles } from "@/utils/htmlTags"

/**
 * Estimate reading time in minutes from text content.
 * Strips HTML tags before counting words. Returns null for empty content.
 * Average reading speed: 220 words/min (accommodates multilingual text).
 */
export function estimateReadingTime(content: string): number | null {
  const text = escapeTextAngles(content)
    // Only what can open a tag: in "a < b" and "x <y" the sign is part of the text.
    .replace(/<[A-Za-z!/?][^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!text) return null
  // The text is already collapsed to single spaces and trimmed.
  const words = text.split(" ").length
  return Math.max(1, Math.round(words / 220))
}
