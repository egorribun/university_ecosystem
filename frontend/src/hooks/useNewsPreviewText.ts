import { useEffect, useState } from "react"
import { sanitizeNewsText } from "@/utils/sanitize"
import { markdownToPreviewText } from "@/utils/markdownPreview"

/**
 * Plain-text previews (sanitized, Markdown syntax removed) by their localized
 * source text. Only the client effect below fills it, so server renders and the
 * first hydration of a feed (which renders every card before any card effect
 * runs) still start empty and match the server HTML. A card remounted by
 * Back/Forward renders its known preview in the first commit instead of
 * growing a frame later, so the router restores scroll on the final layout
 * rather than having scroll anchoring shift it by the preview's height. The
 * news feed and the dashboard share it, so a body previewed on one is known
 * to the other.
 */
const SANITIZED_PREVIEW_CACHE_LIMIT = 100
const sanitizedPreviewCache = new Map<string, string>()

function rememberSanitizedPreview(source: string, text: string): void {
  // Re-inserting keeps the map in least-recently-sanitized order.
  sanitizedPreviewCache.delete(source)
  sanitizedPreviewCache.set(source, text)
  if (sanitizedPreviewCache.size > SANITIZED_PREVIEW_CACHE_LIMIT) {
    // The map is over its limit, so it always has an oldest entry.
    sanitizedPreviewCache.delete(sanitizedPreviewCache.keys().next().value as string)
  }
}

/**
 * The words of a news body for a card preview: the sanitizer strips markup,
 * then the Markdown syntax is dropped. Empty until the sanitizer settles,
 * unless the body was previewed before.
 */
export function useNewsPreviewText(source: string): string {
  const [preview, setPreview] = useState(() => sanitizedPreviewCache.get(source) ?? "")

  useEffect(() => {
    let mounted = true
    void sanitizeNewsText(source).then((text) => {
      // Bodies are Markdown; a card preview shows only their words.
      const next = markdownToPreviewText(text)
      rememberSanitizedPreview(source, next)
      if (mounted) setPreview(next)
    })
    return () => {
      mounted = false
    }
  }, [source])

  return preview
}
