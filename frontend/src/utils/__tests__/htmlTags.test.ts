import { describe, expect, it } from "vitest"
import { HTML_ELEMENTS, escapeTextAngles, startsTextAngle } from "@/utils/htmlTags"

describe("HTML_ELEMENTS", () => {
  it("lists living, obsolete, and foreign root HTML elements", () => {
    for (const name of [
      "a",
      "b",
      "p",
      "script",
      "svg",
      "math",
      "q",
      "xmp",
      "fencedframe",
      "selectedcontent",
    ]) {
      expect(HTML_ELEMENTS.has(name)).toBe(true)
    }
  })

  it("excludes unknown and non-root names", () => {
    for (const name of ["string", "y", "maction"]) {
      expect(HTML_ELEMENTS.has(name)).toBe(false)
    }
  })
})

describe("startsTextAngle", () => {
  it.each(["", "plain", "< 1", "<3", "<!-- c -->", "<?php", "<!DOCTYPE html>"])(
    "returns false for non-tag prefix %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )

  it.each(["<javascript:alert(1)>", "<DATA:text/html,x>", "<vbscript:x>", "<file:///etc/passwd>"])(
    "returns false for dangerous scheme %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )

  it.each(["<b>", "</b>", "<P>", "<SCRIPT>", "<img src=x>", "<q>"])(
    "returns false for known HTML element %j closing on its line",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )

  it.each(['<a\nhref="https://e.edu">', '<p\ntitle="x"\n>'])(
    "returns false for known HTML element %j spanning lines with an attribute value",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )

  it.each(["<b\nthen> y", "<p и q", "<a\nnext"])(
    "returns true for unclosed known HTML element %j without an attribute value",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it.each([
    "<y",
    "<String>",
    "</String>",
    "<ivanov@guu.ru>",
    "<https://guu.ru/schedule>",
    "<https://guu.ru/?a=1&b=2>",
    "</x-foo onclick=1>",
  ])("returns true for plain or closing unknown angle %j", (source) => {
    expect(startsTextAngle(source)).toBe(true)
  })

  it.each(["<foo bare>", "<foo bar"])(
    "returns true for unknown name with valueless attributes %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it.each(['<foo data-x="1">', "<foo title='ok'>", "<foo data-u=https://e.edu>"])(
    "returns true for unknown name with safe valued attribute %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it.each(["<foo   ", "<foo bar=1", '<foo a="unclosed', "<foo a='unclosed"])(
    "returns true for unknown name reaching end of input %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it.each([
    '<x-foo onclick="alert(1)">',
    '<maction xlink:href="https://e.edu">',
    "<x-foo style=color:red>",
    "<x-foo class=a>",
    "<x-foo id=a>",
    "<x-foo href=https://e.edu>",
    "<x-foo src=x>",
    "<x-foo srcdoc=x>",
    "<x-foo action=x>",
    "<x-foo formaction=x>",
    "<x-foo ONMOUSEOVER=x>",
  ])("returns false for unknown name with active valued attribute %j", (source) => {
    expect(startsTextAngle(source)).toBe(false)
  })

  it.each([
    '<custom-active data-action="javascript:alert(3)">',
    "<x-foo data-u='data:text/html,x'>",
    "<x-foo data-u=vbscript:x>",
    "<x-foo data-u=file:///x>",
  ])("returns false for unknown name with dangerous URL scheme value %j", (source) => {
    expect(startsTextAngle(source)).toBe(false)
  })

  it.each(["<x-foo onclick>", "<x-foo style>"])(
    "returns true for unknown name with valueless active attribute %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it("returns false for unknown name with empty active attribute value", () => {
    expect(startsTextAngle("<x-foo onclick=>")).toBe(false)
  })
})

describe("escapeTextAngles", () => {
  it("escapes text angles across comparisons, generics, autolinks, and unclosed tags", () => {
    expect(escapeTextAngles("x <y, List<String>, <ivanov@guu.ru>, </String>, x <b\nthen> y")).toBe(
      "x &lt;y, List&lt;String>, &lt;ivanov@guu.ru>, &lt;/String>, x &lt;b\nthen> y"
    )
  })

  it("preserves real HTML tags", () => {
    expect(escapeTextAngles("<b>bold</b>")).toBe("<b>bold</b>")
    expect(escapeTextAngles('<a\nhref="https://e.edu">link</a>')).toBe(
      '<a\nhref="https://e.edu">link</a>'
    )
  })

  it("preserves active unknown tags and dangerous scheme angles", () => {
    expect(escapeTextAngles('<maction xlink:href="javascript:alert(1)">')).toBe(
      '<maction xlink:href="javascript:alert(1)">'
    )
    expect(escapeTextAngles('<custom-active data-action="javascript:alert(3)">')).toBe(
      '<custom-active data-action="javascript:alert(3)">'
    )
    expect(escapeTextAngles("<javascript:alert(1)>")).toBe("<javascript:alert(1)>")
    expect(escapeTextAngles("<data:text/html,x>")).toBe("<data:text/html,x>")
  })

  it("leaves angle brackets before non-letters untouched", () => {
    expect(escapeTextAngles("2 < 3, I <3 it, <!-- c -->")).toBe("2 < 3, I <3 it, <!-- c -->")
  })

  it("handles mixed text containing both text angles and real tags", () => {
    expect(
      escapeTextAngles('List<String> in <b>bold</b> and x <y <a\nhref="https://e.edu">link</a>')
    ).toBe('List&lt;String> in <b>bold</b> and x &lt;y <a\nhref="https://e.edu">link</a>')
  })
})
