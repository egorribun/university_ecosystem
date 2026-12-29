import type { Token } from "marked"

/**
 * Deeper than this, an article body adds no formatting. The lexer, this renderer
 * and React recurse once per level, and a few thousand levels overflow the stack.
 */
export const MAX_ARTICLE_NESTING = 100

export const RAW_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

export const getRawHtmlTag = (
  source: string
): { name: string; closing: boolean; selfClosing: boolean } | null => {
  const match = /^<\s*(\/?)\s*([a-z][a-z\d:-]*)/i.exec(source)
  if (!match) return null
  const name = (match[2] as string).toLowerCase()
  return {
    name,
    closing: match[1] === "/",
    selfClosing: !match[1] && /(^<\s*[a-z][a-z\d:-]*|[\s"'])\/\s*>$/i.test(source),
  }
}

/**
 * For each raw tag that encloses inline content, the index of its token and of
 * the token closing it. A closing tag closes the latest open tag of its name and
 * abandons those opened after it; a tag that is never closed ends at its own
 * token. One pass serves all tags: searching forward from each of them reads a
 * long paragraph again for every unclosed one.
 */
export const matchRawHtmlTags = (tokens: readonly Token[]): ReadonlyMap<number, number> => {
  const closes = new Map<number, number>()
  const open: { name: string; index: number }[] = []
  // Where each name stands in `open`, so a closing tag finds its tag at once.
  const places = new Map<string, number[]>()
  tokens.forEach((token, index) => {
    if (token.type !== "html") return
    const tag = getRawHtmlTag(token.raw)
    if (!tag) return
    if (tag.closing) {
      const place = places.get(tag.name)?.at(-1)
      if (place === undefined) return
      closes.set(open[place]!.index, index)
      for (const abandoned of open.splice(place)) places.get(abandoned.name)!.pop()
    } else if (!tag.selfClosing && !RAW_VOID_TAGS.has(tag.name)) {
      const same = places.get(tag.name)
      if (same) same.push(open.length)
      else places.set(tag.name, [open.length])
      open.push({ name: tag.name, index })
    }
  })
  return closes
}
