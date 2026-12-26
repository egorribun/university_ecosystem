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

const OTHER_ELEMENTS: ReadonlySet<string> = new Set(
  [...HTML_ELEMENTS].filter((name) => !COMPARABLE_ELEMENTS.has(name))
)

const LETTER_ANGLE_START = /^<(\/?)[a-z]/i
const LETTER_ANGLE = /<(?=\/?[a-z])/gi
// The name ends at HTML white space, "/" or ">", matching HTML tokenization and the API.
const NAME_END = /[\t\n\f\r />]/g
const DANGEROUS_SCHEME = /^(?:javascript|data|vbscript|file):/i
// Sticky attribute tokens matching the backend _ATTRIBUTE pattern.
const ATTR_GAP = /[\t\n\f\r /]*/y
const ATTR_NAME = /[^\t\n\f\r />][^\t\n\f\r />=]*/y
const ATTR_EQ = /[\t\n\f\r ]*=[\t\n\f\r ]*/y
const ATTR_VALUE = /"[^"]*"?|'[^']*'?|[^\t\n\f\r >]*/y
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
const TRAILING_HTML_SPACE = /[\t\n\f\r ]+$/

type Attributes = {
  valued: boolean
  active: boolean
  quoted: boolean
  angled: boolean
  multiline: boolean
  ended: boolean
}

type PendingAttribute = {
  start: number
  end: number
  blankEnd: number
  name: string
  value: string | undefined
}

type ScanState = {
  seen: Map<number, Attributes>
  nameEnd: number
  otherInName: number
  visibleEnd: number
}

const createScanState = (source: string): ScanState => ({
  seen: new Map(),
  nameEnd: -1,
  otherInName: -1,
  visibleEnd: source.replace(TRAILING_HTML_SPACE, "").length,
})

const isQuotedValue = (value: string | undefined): value is string =>
  value !== undefined &&
  value.length > 1 &&
  (value[0] === '"' || value[0] === "'") &&
  value[value.length - 1] === value[0]

/**
 * Reads the attributes from `startPosition` on, evaluating each position at most
 * once across all angle brackets in the source.
 */
const readAttributes = (
  source: string,
  startPosition: number,
  seen: Map<number, Attributes>
): Attributes => {
  const path: PendingAttribute[] = []
  let position = startPosition
  let found: Attributes
  for (;;) {
    const cached = seen.get(position)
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
        }
      } else {
        found = {
          valued: false,
          active: false,
          quoted: true,
          angled: false,
          multiline: false,
          ended: false,
        }
      }
      seen.set(position, found)
      break
    }
    const nameEnd = ATTR_NAME.lastIndex
    const name = source.slice(nameStart, nameEnd)
    ATTR_EQ.lastIndex = nameEnd
    let end = nameEnd
    let value: string | undefined
    let blankEnd = nameEnd
    if (ATTR_EQ.test(source)) {
      const valueStart = ATTR_EQ.lastIndex
      ATTR_VALUE.lastIndex = valueStart
      ATTR_VALUE.test(source)
      end = ATTR_VALUE.lastIndex
      value = source.slice(valueStart, end)
      blankEnd = isQuotedValue(value) ? valueStart : end
    }
    path.push({ start: position, end, blankEnd, name, value })
    position = end
  }
  for (const item of path.reverse()) {
    const quoted = isQuotedValue(item.value)
    const unquoted = quoted || item.value === undefined ? item.name : `${item.name} ${item.value}`
    const isActive =
      item.value !== undefined &&
      (ACTIVE_ATTRIBUTE.test(item.name) || UNSAFE_SCHEME_VALUE.test(item.value))
    found = {
      valued: found.valued || item.value !== undefined,
      active: found.active || isActive,
      quoted: found.quoted && quoted,
      angled: found.angled || NEXT_ANGLE.test(unquoted),
      multiline: found.multiline || source.slice(item.start, item.end).includes("\n"),
      ended: found.ended && !BLANK_LINE.test(source.slice(item.start, item.blankEnd)),
    }
    seen.set(item.start, found)
  }
  return found
}

const isTextAngleAt = (source: string, offset: number, state: ScanState): boolean => {
  const closing = source[offset + 1] === "/"
  const start = offset + (closing ? 2 : 1)
  if (start > state.nameEnd) {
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
    const read = readAttributes(source, state.nameEnd, state.seen)
    return !(read.active && read.ended && !read.angled)
  }
  if (closing) {
    const read = readAttributes(source, state.nameEnd, state.seen)
    return !((read.ended && !read.angled) || state.nameEnd >= state.visibleEnd)
  }
  const read = readAttributes(source, state.nameEnd, state.seen)
  return !(read.ended && !read.angled && (!read.multiline || read.active || read.quoted))
}

/** True when the "<" that starts `source` is text rather than the start of a tag. */
export const startsTextAngle = (source: string): boolean => {
  if (!LETTER_ANGLE_START.test(source)) return false
  return isTextAngleAt(source, 0, createScanState(source))
}

/** Escapes each "<" that readers see, before a tag stripper reads `source`. */
export const escapeTextAngles = (source: string): string => {
  const state = createScanState(source)
  return source.replace(LETTER_ANGLE, (angle, offset: number) =>
    isTextAngleAt(source, offset, state) ? "&lt;" : angle
  )
}
