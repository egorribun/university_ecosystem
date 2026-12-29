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

type ScanState = {
  seen: Map<number, Attributes>
  // The stretch of the last element name read: it holds every "<" inside it.
  nameFrom: number
  nameEnd: number
  otherInName: number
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

const findUnclosedWordAngles = (source: string, state: ScanState): ReadonlySet<number> => {
  const angleRegex = /<(?=\/?[a-z])/gi
  const nameEndRegex = /[\t\n\f\r />]/g
  const realOpen = new Map<string, number>()
  const wordOpen = new Map<string, number[]>()
  const unclosed = new Set<number>()
  let localNameFrom = 0
  let localNameEnd = -1
  let localOtherInName = -1
  let pastTagEnd = 0

  for (let match = angleRegex.exec(source); match !== null; match = angleRegex.exec(source)) {
    const offset = match.index
    if (offset < pastTagEnd) continue
    const closing = source[offset + 1] === "/"
    const start = offset + (closing ? 2 : 1)
    if (start > localNameEnd || start < localNameFrom) {
      localNameFrom = start
      nameEndRegex.lastIndex = start
      const nameEndMatch = nameEndRegex.exec(source)
      localNameEnd = nameEndMatch ? nameEndMatch.index : source.length
      localOtherInName = -1
      let scan = source.indexOf("<", start)
      while (scan !== -1 && scan < localNameEnd) {
        const next = source.indexOf("<", scan + 1)
        const segEnd = next !== -1 && next < localNameEnd ? next : localNameEnd
        if (OTHER_ELEMENTS.has(source.slice(scan + 1, segEnd).toLowerCase())) {
          localOtherInName = scan
        }
        scan = next
      }
    }
    const name = source.slice(start, Math.min(localNameEnd, start + 32)).toLowerCase()
    if (start <= localOtherInName || DANGEROUS_SCHEME.test(name)) {
      continue
    }
    const isWordText = WORD_TEXT_ELEMENTS.has(name)
    const tracksTagEnd = !closing && (OTHER_ELEMENTS.has(name) || COMPARABLE_ELEMENTS.has(name))
    if (!tracksTagEnd && !isWordText) {
      continue
    }
    const read = readAttributes(source, localNameEnd, state)
    if (
      tracksTagEnd &&
      read.ended &&
      !read.angled &&
      (!read.multiline || read.active || read.quoted)
    ) {
      pastTagEnd = Math.max(pastTagEnd, read.end)
    }
    if (!isWordText) {
      continue
    }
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
      if (
        localNameEnd < source.length &&
        source[localNameEnd] === ">" &&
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
  return unclosed
}

const isTextAngleAt = (source: string, offset: number, state: ScanState): boolean => {
  const closing = source[offset + 1] === "/"
  const start = offset + (closing ? 2 : 1)
  if (start > state.nameEnd || start < state.nameFrom) {
    state.nameFrom = start
    NAME_END.lastIndex = start
    const match = NAME_END.exec(source)
    state.nameEnd = match ? match.index : source.length
    state.otherInName = -1
    let scan = source.indexOf("<", start)
    while (scan !== -1 && scan < state.nameEnd) {
      const next = source.indexOf("<", scan + 1)
      const segEnd = next !== -1 && next < state.nameEnd ? next : state.nameEnd
      if (OTHER_ELEMENTS.has(source.slice(scan + 1, segEnd).toLowerCase())) {
        state.otherInName = scan
      }
      scan = next
    }
  }
  // No element name is nearly this long.
  const name = source.slice(start, Math.min(state.nameEnd, start + 32)).toLowerCase()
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
