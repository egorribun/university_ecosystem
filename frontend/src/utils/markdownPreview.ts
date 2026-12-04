/**
 * Plain-text excerpt of a news body for card previews.
 *
 * News bodies are Markdown (the detail page renders them with `marked`). A
 * two-line preview has no room for structure, so this keeps the words and
 * drops the syntax: heading, list and quote markers, emphasis, code fences,
 * rules and table pipes, and link or image syntax collapsed to its text.
 *
 * Each block (heading, paragraph, list item, quote, table row) reads as a
 * sentence: a block that does not already end in punctuation is closed with a
 * full stop, so a heading no longer runs straight into the text below it.
 *
 * The input is sanitizer output: `strip_html` has removed every tag and
 * serialized the remaining text HTML-escaped. The result is only ever rendered
 * as a React text node, so decoding those entities cannot create markup.
 */

// A card shows a few lines at most, so only the start of a long body is read.
// The bound also caps the backtracking of the emphasis pattern below.
const SOURCE_LIMIT = 2000

// Markdown backslash escapes stand for literal ASCII punctuation. Each escaped
// character waits in the Private Use Area so no syntax rule below can match it.
const ESCAPED_PUNCTUATION = /\\([!-/:-@[-`{-~])/g
const PARKED_PUNCTUATION = /[\ue021-\ue07e]/g
const PARKED_OFFSET = 0xe000

// Fences, reference definitions, rules, setext underlines and table delimiter
// rows carry no words of their own.
const DROPPED_LINE = /^\s*(?:(?:`{3,}|~{3,}).*|\[[^\]]+\]:\s.*|[\s|:=*_~`#>+-]*)$/
// One quote, heading, list or task marker. Nested markers (`> - [x] item`) are
// removed one at a time, which keeps the pattern free of nested quantifiers.
const BLOCK_MARKER = /^\s*(?:>|(?:#{1,6}|[-*+]|\d{1,9}[.)]|\[[ xX]\])(?=\s|$))\s*/
const TABLE_ROW = /^\s*\|/
const LINK_OR_IMAGE = /!?\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g
const CODE_SPAN = /`+([^`]+)`+/g
// Neither delimiter may touch a word, so snake_case and 2*3*4 survive. The
// leading character is captured rather than looked behind for older Safari.
const EMPHASIS = /(^|[^\p{L}\p{N}])(\*{1,3}|_{1,3}|~~)(?=\S)(.*?\S)\2(?![\p{L}\p{N}])/gu
const SPACES = /[^\S\u00a0]+/g
// A block that already ends in punctuation (. ! ? … : ; , – —), possibly
// followed by closing quotes or brackets (" ' » ” ’ ) ]), needs no full stop.
const CLOSED_BLOCK = /[.!?\u2026:;,\u2013\u2014]["'\u00bb\u201d\u2019)\]]*$/

const stripBlockMarkers = (line: string): string => {
  let content = line
  // Every match removes at least the marker character, so the loop ends.
  while (BLOCK_MARKER.test(content)) content = content.replace(BLOCK_MARKER, "")
  return content
}

const stripInlineSyntax = (line: string): string =>
  line
    .replace(LINK_OR_IMAGE, "$1")
    .replace(CODE_SPAN, "$1")
    // A second pass unwraps emphasis nested inside emphasis.
    .replace(EMPHASIS, "$1$3")
    .replace(EMPHASIS, "$1$3")

export function markdownToPreviewText(source: string): string {
  const text = source
    .slice(0, SOURCE_LIMIT)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, "\u00a0")
    // Last, so an escaped entity such as `&amp;lt;` stays literal text.
    .replace(/&amp;/g, "&")
    .replace(ESCAPED_PUNCTUATION, (_escape, char: string) =>
      String.fromCharCode(PARKED_OFFSET + char.charCodeAt(0))
    )

  // A heading or table row is a block of its own. A list item, or a quote
  // after anything but a quote, opens a block. Other lines continue the open
  // block, as Markdown soft line breaks do; a dropped line closes it.
  const blocks: string[] = []
  // "" while no block is open, ">" in a quote paragraph, "p" in any other.
  let open = ""
  for (const line of text.split("\n")) {
    if (DROPPED_LINE.test(line)) {
      open = ""
      continue
    }
    const content = stripBlockMarkers(line)
    const markers = line.slice(0, line.length - content.length)
    const isTableRow = TABLE_ROW.test(content)
    const words = stripInlineSyntax(isTableRow ? content.replace(/\|/g, " ") : content)
    const ownBlock = isTableRow || markers.includes("#")
    const item = !ownBlock && /[^\s>]/.test(markers)
    const quote = !ownBlock && !item && markers !== ""
    if (open && !ownBlock && !item && (!quote || open === ">")) {
      blocks[blocks.length - 1] += ` ${words}`
    } else {
      blocks.push(words)
    }
    open = ownBlock ? "" : quote ? ">" : item ? "p" : open || "p"
  }

  const sentences = blocks
    .map((block) =>
      block
        .replace(SPACES, " ")
        .trim()
        .replace(PARKED_PUNCTUATION, (char) =>
          String.fromCharCode(char.charCodeAt(0) - PARKED_OFFSET)
        )
    )
    .filter(Boolean)
  return sentences
    .map((sentence, index) =>
      index === sentences.length - 1 || CLOSED_BLOCK.test(sentence) ? sentence : `${sentence}.`
    )
    .join(" ")
}
