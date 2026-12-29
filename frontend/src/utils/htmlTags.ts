/**
 * News bodies keep a "<" that belongs to no tag, as in "x <y", "List<String>" or
 * "<name@host>". This tells such a "<" from the tags the API kept, so that
 * readers see it.
 */

// Elements an HTML parser knows, living and obsolete, with the roots of the two
// foreign vocabularies. The API lists the same names (app/utils/sanitization.py).
export const HTML_ELEMENTS: ReadonlySet<string> = new Set(
  (
    "a abbr acronym address applet area article aside audio b base basefont bdi bdo " +
    "bgsound big blink blockquote body br button canvas caption center cite code col " +
    "colgroup data datalist dd del details dfn dialog dir div dl dt em embed " +
    "fencedframe fieldset figcaption figure font footer form frame frameset h1 h2 h3 " +
    "h4 h5 h6 head header hgroup hr html i iframe image img input ins isindex kbd " +
    "keygen label legend li link listing main map mark marquee math menu menuitem " +
    "meta meter multicol nav nextid nobr noembed noframes noscript object ol " +
    "optgroup option output p param picture plaintext portal pre progress q rb rp rt " +
    "rtc ruby s samp script search section select selectedcontent slot small source " +
    "spacer span strike strong style sub summary sup svg table tbody td template " +
    "textarea tfoot th thead time title tr track tt u ul var video wbr xmp"
  ).split(" ")
)

// Formatting names that also serve as variables, as in "x <b". The API lists the
// same names.
export const COMPARABLE_ELEMENTS: ReadonlySet<string> = new Set(
  "a b blockquote br code em h1 h2 h3 h4 h5 h6 i li ol p pre q s strike strong u ul".split(" ")
)

// Non-void comparable tags that can appear bare right after a word, as in "List<A>".
const WORD_TEXT_ELEMENTS: ReadonlySet<string> = new Set(
  [...COMPARABLE_ELEMENTS].filter((name) => name !== "br")
)
const WORD_CHAR_BEFORE = /[\p{L}\p{N}_]$/u
const isWordCharBefore = (source: string, offset: number): boolean =>
  offset > 0 && WORD_CHAR_BEFORE.test(source.slice(Math.max(0, offset - 2), offset))

const OTHER_ELEMENTS: ReadonlySet<string> = new Set(
  [...HTML_ELEMENTS].filter((name) => !COMPARABLE_ELEMENTS.has(name))
)
// HTML elements whose content is raw text or RCDATA until their matching end tag.
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "plaintext",
])
const RAW_TEXT_END_PATTERNS: ReadonlyMap<string, RegExp> = new Map([
  ["script", /<\/script[\t\n\f\r />]/gi],
  ["style", /<\/style[\t\n\f\r />]/gi],
  ["textarea", /<\/textarea[\t\n\f\r />]/gi],
  ["title", /<\/title[\t\n\f\r />]/gi],
  ["xmp", /<\/xmp[\t\n\f\r />]/gi],
  ["iframe", /<\/iframe[\t\n\f\r />]/gi],
  ["noembed", /<\/noembed[\t\n\f\r />]/gi],
  ["noframes", /<\/noframes[\t\n\f\r />]/gi],
  ["noscript", /<\/noscript[\t\n\f\r />]/gi],
])

const LETTER_ANGLE_START = /^<(\/?)[a-z]/i
const LETTER_ANGLE = /<(?=\/?[a-z])/gi
// The name ends at HTML white space, "/" or ">", matching HTML tokenization and the API.
const NAME_END = /[\t\n\f\r />]/g
const DANGEROUS_SCHEME = /^(?:javascript|data|vbscript|file):/i
// Sticky attribute tokens matching the backend _ATTRIBUTE pattern. valueEnd reads
// the value: a pattern would read an unquoted one again for every "<" inside it, in
// time that grows with the square of the length.
const ATTR_GAP = /[\t\n\f\r /]*/y
const ATTR_NAME = /[^\t\n\f\r />][^\t\n\f\r />=]*/y
const ATTR_EQ = /[\t\n\f\r ]*=[\t\n\f\r ]*/y
// What ends an unquoted value.
const VALUE_END = /[\t\n\f\r >]/g
// What closes a tag after its last attribute.
const TAG_END = /[\t\n\f\r /]*>/y
// A blank line ends a paragraph: what seems to be one tag across it is prose.
const BLANK_LINE = /\n[\t\f\r ]*\n/
// Another "<", typed or already a reference, as no real tag has outside quotes.
const NEXT_ANGLE = /<|&lt;/
// Mirrors the backend active-attribute check and keeps raw tags with dangerous
// URL schemes in attribute values routed to the HTML sanitizer.
const ACTIVE_ATTRIBUTE =
  /^(?:on[a-z]+|style|class|id|(?:xlink:)?href|src|srcdoc|action|formaction)$/i
const UNSAFE_SCHEME_VALUE = /^["']?[\t\n\f\r ]*(?:javascript|data|vbscript|file):/i
const HTML_SPACE = "\t\n\f\r "

type Attributes = {
  valued: boolean
  active: boolean
  quoted: boolean
  angled: boolean
  multiline: boolean
  ended: boolean
  readonly end: number
}

type PendingAttribute = {
  start: number
  end: number
  nameStart: number
  nameEnd: number
  valueStart: number | undefined
}

type TagNameScan = {
  // The stretch of the last element name read: it holds every "<" inside it.
  nameFrom: number
  nameEnd: number
  otherInName: number
}

type ScanState = TagNameScan & {
  seen: Map<number, Attributes>
  // Both are computed only when needed: the Markdown lexer asks about many "<".
  visibleEnd: number | undefined
  valueEnds: number[] | undefined
  unclosedWordAngles: ReadonlySet<number> | undefined
}

const createScanState = (): ScanState => ({
  seen: new Map(),
  nameFrom: 0,
  nameEnd: -1,
  otherInName: -1,
  visibleEnd: undefined,
  valueEnds: undefined,
  unclosedWordAngles: undefined,
})

const visibleLength = (source: string): number => {
  let end = source.length
  while (end > 0 && HTML_SPACE.includes(source.charAt(end - 1))) end -= 1
  return end
}

const unquotedValueEnds = (source: string): number[] => {
  const ends: number[] = []
  VALUE_END.lastIndex = 0
  while (VALUE_END.test(source)) ends.push(VALUE_END.lastIndex - 1)
  ends.push(source.length)
  return ends
}

const isQuote = (character: string): boolean => character === '"' || character === "'"

/** Where the attribute value that starts at `start` ends. */
const valueEnd = (source: string, start: number, state: ScanState): number => {
  const quote = source.charAt(start)
  if (isQuote(quote)) {
    // Only this value reads up to the next quote of its kind.
    const closing = source.indexOf(quote, start + 1)
    return closing === -1 ? source.length : closing + 1
  }
  const ends = (state.valueEnds ??= unquotedValueEnds(source))
  let low = 0
  let high = ends.length - 1
  while (low < high) {
    const middle = (low + high) >> 1
    if (ends[middle]! < start) low = middle + 1
    else high = middle
  }
  return ends[low]!
}

/**
 * Reads the attributes from `startPosition` on, evaluating each position at most
 * once across all angle brackets in the source. Values are sliced, never copied:
 * many of them can overlap.
 */
const readAttributes = (source: string, startPosition: number, state: ScanState): Attributes => {
  const path: PendingAttribute[] = []
  let position = startPosition
  let found: Attributes
  for (;;) {
    const cached = state.seen.get(position)
    if (cached !== undefined) {
      found = cached
      break
    }
    ATTR_GAP.lastIndex = position
    ATTR_GAP.test(source)
    const nameStart = ATTR_GAP.lastIndex
    ATTR_NAME.lastIndex = nameStart
    if (!ATTR_NAME.test(source)) {
      TAG_END.lastIndex = position
      if (TAG_END.test(source)) {
        const gap = source.slice(position, TAG_END.lastIndex)
        found = {
          valued: false,
          active: false,
          quoted: true,
          angled: false,
          multiline: gap.includes("\n"),
          ended: !BLANK_LINE.test(gap),
          end: TAG_END.lastIndex,
        }
      } else {
        found = {
          valued: false,
          active: false,
          quoted: true,
          angled: false,
          multiline: false,
          ended: false,
          end: position,
        }
      }
      state.seen.set(position, found)
      break
    }
    const nameEnd = ATTR_NAME.lastIndex
    ATTR_EQ.lastIndex = nameEnd
    let end = nameEnd
    let valueStart: number | undefined
    if (ATTR_EQ.test(source)) {
      valueStart = ATTR_EQ.lastIndex
      end = valueEnd(source, valueStart, state)
    }
    path.push({ start: position, end, nameStart, nameEnd, valueStart })
    position = end
  }
  for (const { start, end, nameStart, nameEnd, valueStart } of path.reverse()) {
    const name = source.slice(nameStart, nameEnd)
    const value = valueStart === undefined ? undefined : source.slice(valueStart, end)
    const quoteLed = value !== undefined && isQuote(value.charAt(0))
    const quoted = quoteLed && value.length > 1 && value.endsWith(value.charAt(0))
    // An unquoted value holds no line break, so only the part before it can.
    const linesEnd = valueStart === undefined || quoteLed ? end : valueStart
    const blankEnd = quoted ? valueStart : linesEnd
    const isActive =
      value !== undefined && (ACTIVE_ATTRIBUTE.test(name) || UNSAFE_SCHEME_VALUE.test(value))
    const angled =
      NEXT_ANGLE.test(name) || (value !== undefined && !quoted && NEXT_ANGLE.test(value))
    found = {
      valued: found.valued || value !== undefined,
      active: found.active || isActive,
      quoted: found.quoted && quoted,
      angled: found.angled || angled,
      multiline: found.multiline || source.slice(start, linesEnd).includes("\n"),
      ended: found.ended && !BLANK_LINE.test(source.slice(start, blankEnd)),
      end: found.end,
    }
    state.seen.set(start, found)
  }
  return found
}

const scanTagName = (source: string, start: number, cursor: TagNameScan): string => {
  if (start > cursor.nameEnd || start < cursor.nameFrom) {
    cursor.nameFrom = start
    NAME_END.lastIndex = start
    const match = NAME_END.exec(source)
    cursor.nameEnd = match ? match.index : source.length
    cursor.otherInName = -1
    let scan = source.indexOf("<", start)
    while (scan !== -1 && scan < cursor.nameEnd) {
      const next = source.indexOf("<", scan + 1)
      const segEnd = next !== -1 && next < cursor.nameEnd ? next : cursor.nameEnd
      if (OTHER_ELEMENTS.has(source.slice(scan + 1, segEnd).toLowerCase())) {
        cursor.otherInName = scan
      }
      scan = next
    }
  }
  // No element name is nearly this long.
  return source.slice(start, Math.min(cursor.nameEnd, start + 32)).toLowerCase()
}

const advancePastComments = (
  source: string,
  offset: number,
  pastTagEnd: number,
  commentSearch: number
): [number, number] => {
  let cursor = commentSearch < pastTagEnd ? pastTagEnd : commentSearch
  while (cursor < offset) {
    const commentStart = source.indexOf("<!--", cursor)
    if (commentStart === -1) {
      cursor = source.length
      break
    }
    if (commentStart >= offset) {
      cursor = commentStart
      break
    }
    const closeIdx = source.indexOf("-->", commentStart + 4)
    if (closeIdx === -1) {
      return [source.length, source.length]
    }
    pastTagEnd = closeIdx + 3
    cursor = pastTagEnd
  }
  return [pastTagEnd, cursor]
}

const rawTextEnd = (source: string, name: string, start: number): number => {
  if (name === "plaintext") return source.length
  const pattern = RAW_TEXT_END_PATTERNS.get(name)!
  pattern.lastIndex = start
  const match = pattern.exec(source)
  if (!match) return source.length
  const after = pattern.lastIndex
  if (source[after - 1] === ">") return after
  const close = source.indexOf(">", after)
  return close === -1 ? source.length : close + 1
}

const findUnclosedWordAngles = (source: string, state: ScanState): ReadonlySet<number> => {
  const angleRegex = /<(?=\/?[a-z])/gi
  const realOpen = new Map<string, number>()
  const wordOpen = new Map<string, number[]>()
  const unclosed = new Set<number>()
  const cursor: TagNameScan = { nameFrom: 0, nameEnd: -1, otherInName: -1 }
  let pastTagEnd = 0
  let commentSearch = 0
  // Every "<" inside one long name asks about the same attributes: search them for a quote once.
  let quotelessNameEnd = -1

  for (let match = angleRegex.exec(source); match !== null; match = angleRegex.exec(source)) {
    const offset = match.index
    if (offset < pastTagEnd) continue
    const advanced = advancePastComments(source, offset, pastTagEnd, commentSearch)
    pastTagEnd = advanced[0]
    commentSearch = advanced[1]
    if (offset < pastTagEnd) continue
    const closing = source[offset + 1] === "/"
    const start = offset + (closing ? 2 : 1)
    const name = scanTagName(source, start, cursor)
    if (start <= cursor.otherInName || DANGEROUS_SCHEME.test(name)) {
      continue
    }
    if (OTHER_ELEMENTS.has(name)) {
      if (!closing) {
        const read = readAttributes(source, cursor.nameEnd, state)
        if (read.ended && !read.angled) {
          pastTagEnd = RAW_TEXT_ELEMENTS.has(name) ? rawTextEnd(source, name, read.end) : read.end
        }
      }
      continue
    }
    if (!COMPARABLE_ELEMENTS.has(name)) {
      if (!closing && cursor.nameEnd !== quotelessNameEnd) {
        const read = readAttributes(source, cursor.nameEnd, state)
        if (read.ended && !read.angled && read.valued) {
          const attrs = source.slice(cursor.nameEnd, read.end)
          if (attrs.includes('"') || attrs.includes("'")) pastTagEnd = read.end
          else quotelessNameEnd = cursor.nameEnd
        }
      }
      continue
    }
    const isWordText = WORD_TEXT_ELEMENTS.has(name)
    if (closing && !isWordText) continue
    const read = readAttributes(source, cursor.nameEnd, state)
    if (closing) {
      if (read.ended && !read.angled) {
        const openCount = realOpen.get(name) ?? 0
        if (openCount > 0) {
          realOpen.set(name, openCount - 1)
        } else {
          const stack = wordOpen.get(name)
          const popped = stack?.pop()
          if (popped !== undefined) unclosed.delete(popped)
        }
      }
    } else if (read.ended && !read.angled && (!read.multiline || read.active || read.quoted)) {
      pastTagEnd = read.end
      if (isWordText) {
        if (
          cursor.nameEnd < source.length &&
          source[cursor.nameEnd] === ">" &&
          isWordCharBefore(source, offset)
        ) {
          let stack = wordOpen.get(name)
          if (!stack) {
            stack = []
            wordOpen.set(name, stack)
          }
          stack.push(offset)
          unclosed.add(offset)
        } else {
          realOpen.set(name, (realOpen.get(name) ?? 0) + 1)
        }
      }
    }
  }
  return unclosed
}

const isTextAngleAt = (source: string, offset: number, state: ScanState): boolean => {
  const closing = source[offset + 1] === "/"
  const start = offset + (closing ? 2 : 1)
  const name = scanTagName(source, start, state)
  if (OTHER_ELEMENTS.has(name) || start <= state.otherInName || DANGEROUS_SCHEME.test(name)) {
    return false
  }
  if (!COMPARABLE_ELEMENTS.has(name)) {
    if (closing) return true
    const read = readAttributes(source, state.nameEnd, state)
    return !(read.active && read.ended && !read.angled)
  }
  if (closing) {
    const read = readAttributes(source, state.nameEnd, state)
    if (read.ended && !read.angled) return false
    return state.nameEnd < (state.visibleEnd ??= visibleLength(source))
  }
  const read = readAttributes(source, state.nameEnd, state)
  if (!(read.ended && !read.angled && (!read.multiline || read.active || read.quoted))) {
    return true
  }
  if (
    WORD_TEXT_ELEMENTS.has(name) &&
    state.nameEnd < source.length &&
    source[state.nameEnd] === ">" &&
    isWordCharBefore(source, offset)
  ) {
    return (state.unclosedWordAngles ??= findUnclosedWordAngles(source, state)).has(offset)
  }
  return false
}

/**
 * Judges the "<" that starts a suffix of `whole`, with one scan for all of them:
 * judged alone, every suffix reads a long text again.
 */
export const createTextAngleJudge = (whole: string): ((suffix: string) => boolean) => {
  const state = createScanState()
  return (suffix) =>
    LETTER_ANGLE_START.test(suffix) && isTextAngleAt(whole, whole.length - suffix.length, state)
}

/** True when the "<" that starts `source` is text rather than the start of a tag. */
export const startsTextAngle = (source: string): boolean => createTextAngleJudge(source)(source)

/** Escapes each "<" that readers see, before a tag stripper reads `source`. */
export const escapeTextAngles = (source: string): string => {
  const state = createScanState()
  return source.replace(LETTER_ANGLE, (angle, offset: number) =>
    isTextAngleAt(source, offset, state) ? "&lt;" : angle
  )
}
