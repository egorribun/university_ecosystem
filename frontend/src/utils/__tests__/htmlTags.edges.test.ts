import { describe, expect, it, vi } from "vitest"
import { escapeTextAngles, startsTextAngle } from "@/utils/htmlTags"

describe("escapeTextAngles and startsTextAngle fast boundary checks", () => {
  it("skips consecutive whitespace characters between attributes", () => {
    expect(startsTextAngle("<x-foo  onclick=1>")).toBe(false)
  })

  it.each([
    ["><x/onclick=1", ">&lt;x/onclick=1"],
    ['><x/onclick="1', '>&lt;x/onclick="1'],
  ])("escapes unclosed active attribute angle following '>' in %j", (source, expected) => {
    expect(escapeTextAngles(source)).toBe(expected)
  })

  it("keeps a non-element name containing a known element substring as text", () => {
    expect(startsTextAngle("<xscript")).toBe(true)
  })

  it("scans repeated opening angles sharing trailing whitespace in linear work", () => {
    const work = (size: number): number => {
      const nativeTest = RegExp.prototype.test
      let characters = 0
      const spy = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (
        this: RegExp,
        text: string
      ) {
        const from = this.lastIndex
        const found = nativeTest.call(this, text)
        if (found && (this.sticky || this.global)) characters += this.lastIndex - from
        return found
      })
      try {
        escapeTextAngles("<b".repeat(size) + " ".repeat(4 * size) + ">")
      } finally {
        spy.mockRestore()
      }
      return characters
    }

    expect(work(400)).toBeLessThanOrEqual(2.5 * work(200))
  })
})

describe("startsTextAngle delimiter and anchor boundaries", () => {
  it("requires the opening angle bracket at the start of the string", () => {
    expect(startsTextAngle("plain <x>")).toBe(false)
  })

  it.each(["<b >", "<b\t>", "<b\f>", "<b\r>", "<b/>", "<b x=1 >"])(
    "closes comparable HTML tag across HTML whitespace or slash in %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )

  it.each(["<b\tx=1>", "<b\fx=1>", "<b\rx=1>", "<b/x=1>"])(
    "ends element name at each HTML delimiter in %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )

  it.each(["<foo-data:1>", "<javascript>"])(
    "requires a leading dangerous scheme name followed by a colon in %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it.each([
    "<x-foo a\tonclick=1>",
    "<x-foo a\fonclick=1>",
    "<x-foo a\ronclick=1>",
    "<x-foo a/onclick=1>",
    '<x-foo a="1"onclick=1>',
    "<x-foo =1 onclick=1>",
  ])("parses active attribute after delimiter, zero gap, or leading '=' in %j", (source) => {
    expect(startsTextAngle(source)).toBe(false)
  })

  it.each([
    "<x-foo onclick = 1>",
    "<x-foo onclick\t=\t1>",
    "<x-foo onclick\n=\n1>",
    "<x-foo onclick\f=\f1>",
    "<x-foo onclick\r=\r1>",
  ])("accepts HTML whitespace around '=' in %j", (source) => {
    expect(startsTextAngle(source)).toBe(false)
  })

  it("keeps '/' inside an unquoted attribute value", () => {
    expect(startsTextAngle("<x-foo data-a=1/onclick=1>")).toBe(true)
  })

  it.each(["</b\t", "</b\n", "</b\f", "</b\r"])(
    "ignores trailing HTML whitespace on an unclosed closing comparable tag %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )
})

describe("startsTextAngle active attribute and URL scheme checks", () => {
  it.each([
    '<x-foo data-action="1">',
    '<x-foo identity="1">',
    "<x-foo on=1>",
    '<x-foo data-u="https://e.edu/?r=javascript:1">',
    '<x-foo data-u="javascript">',
  ])("leaves safe attribute name or non-leading/colonless scheme as text in %j", (source) => {
    expect(startsTextAngle(source)).toBe(true)
  })
})

describe("startsTextAngle attribute folding and nested angle boundaries", () => {
  it.each(["<b x>", "<b x=1>", "<b x y=1>\n", '<b a="<x>">', '<b a="&lt;x>">'])(
    "keeps single-line comparable tag or quoted angle value %j as a tag",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )

  it.each(["<b x=1\n>", '<b x=1 y="2\n3">', "<b a=<x>"])(
    "escapes comparable tag with trailing/quoted newline or unquoted '<' in %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it.each(["<x-foo data-a=\"x' onclick=1>", "<x-foo data-a='x\" onclick=1>"])(
    "closes quoted attribute values only with the matching quote kind in %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it.each(['<b a="1\n" b=2>', '<b &lt;q="2" a="1">', '<b\nx=1 y="2">', '<x-foo\n\nonclick="1">'])(
    "combines attribute flags across attribute order in %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(true)
    }
  )

  it.each(["<scr<SCRIPT>alert(1)</SCRIPT>", "<x<div<y>", "<selectedcontent>"])(
    "recognizes nested, uppercase, and longest known HTML element names in %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )
})

describe("escapeTextAngles comment and nested-name boundaries", () => {
  it("closes a word-preceded tag after a comment with a quote-led attribute", () => {
    expect(escapeTextAngles('x<b><!-- a="1 --></b>">')).toBe('x<b><!-- a="1 --></b>">')
  })

  it("pairs a closing tag with a nested tag having a quoteless valued attribute", () => {
    expect(escapeTextAngles("x<b><a<b v=1></b>")).toBe("x&lt;b>&lt;a<b v=1></b>")
  })
})
