/** A line with "[", later "](", later ")": the outline of a Markdown link. */
function hasLinkOutline(line: string): boolean {
  // One pass. The pattern /\[.+\]\(.+\)/ gives the same answer, but tries every
  // pair of positions and needs minutes for a long line of "[x](".
  const open = line.indexOf("[")
  const middle = open < 0 ? -1 : line.indexOf("](", open + 2)
  return middle >= 0 && line.indexOf(")", middle + 3) >= 0
}

/**
 * Detects whether content uses Markdown syntax.
 * If no Markdown features detected, applies legacy plain-text rendering
 * (drop-cap on first paragraph, > pull-quotes).
 */
export function hasMarkdownSyntax(text: string): boolean {
  return (
    /^#{1,6}\s/m.test(text) ||
    /\*[^*]+\*/m.test(text) ||
    /^[-*+]\s/m.test(text) ||
    /^\d+\.\s/m.test(text) ||
    // The line breaks that "." does not cross.
    text.split(/[\n\r\u2028\u2029]/).some(hasLinkOutline) ||
    /^```/m.test(text) ||
    /\|.*\|.*\|/m.test(text) ||
    /^---+$/m.test(text)
  )
}
