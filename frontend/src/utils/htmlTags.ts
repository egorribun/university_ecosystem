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

const TAG_NAME = /<\/?[a-z][^\s/<>]*/iy
// A kept tag closes on its line, or has an attribute value that may span lines.
const COMPLETE_TAG = /<[^<>\n]*>|<[^<>]*=/y
const DANGEROUS_SCHEME = /^(?:javascript|data|vbscript|file):/i
// Sticky attribute tokens; stopping at "<" or ">" keeps scanning linear.
const ATTR_GAP = /[\t\n\f\r /]*/y
const ATTR_NAME = /[^\t\n\f\r /<>][^\t\n\f\r /<>=]*/y
const ATTR_EQ = /[\t\n\f\r ]*=[\t\n\f\r ]*/y
const ATTR_VALUE = /"[^"]*"?|'[^']*'?|[^\t\n\f\r <>]*/y
// Mirrors the backend active-attribute check and keeps raw tags with dangerous
// URL schemes in attribute values routed to the HTML sanitizer.
const ACTIVE_ATTRIBUTE =
  /^(?:on[a-z]+|style|class|id|(?:xlink:)?href|src|srcdoc|action|formaction)$/i
const UNSAFE_SCHEME_VALUE = /^["']?\s*(?:javascript|data|vbscript|file):/i

const hasUnsafeUnknownAttribute = (source: string, start: number): boolean => {
  let position = start
  while (position < source.length) {
    ATTR_GAP.lastIndex = position
    ATTR_GAP.test(source)
    const nameStart = ATTR_GAP.lastIndex
    ATTR_NAME.lastIndex = nameStart
    if (!ATTR_NAME.test(source)) return false
    const attrName = source.slice(nameStart, ATTR_NAME.lastIndex)
    position = ATTR_NAME.lastIndex
    ATTR_EQ.lastIndex = position
    if (!ATTR_EQ.test(source)) continue
    const valueStart = ATTR_EQ.lastIndex
    ATTR_VALUE.lastIndex = valueStart
    ATTR_VALUE.test(source)
    const attrValue = source.slice(valueStart, ATTR_VALUE.lastIndex)
    if (ACTIVE_ATTRIBUTE.test(attrName) || UNSAFE_SCHEME_VALUE.test(attrValue)) {
      return true
    }
    position = ATTR_VALUE.lastIndex
  }
  return false
}

const isTextAngleAt = (source: string, offset: number): boolean => {
  TAG_NAME.lastIndex = offset
  if (!TAG_NAME.test(source)) return false
  const closing = source[offset + 1] === "/"
  const name = source.slice(offset + (closing ? 2 : 1), TAG_NAME.lastIndex).toLowerCase()
  if (DANGEROUS_SCHEME.test(name)) return false
  if (HTML_ELEMENTS.has(name)) {
    COMPLETE_TAG.lastIndex = offset
    return !COMPLETE_TAG.test(source)
  }
  return closing || !hasUnsafeUnknownAttribute(source, TAG_NAME.lastIndex)
}

/** True when the "<" that starts `source` is text rather than the start of a tag. */
export const startsTextAngle = (source: string): boolean => isTextAngleAt(source, 0)

/** Escapes each "<" that readers see, before a tag stripper reads `source`. */
export const escapeTextAngles = (source: string): string =>
  source.replace(/<(?=\/?[a-z])/gi, (angle, offset: number) =>
    isTextAngleAt(source, offset) ? "&lt;" : angle
  )
