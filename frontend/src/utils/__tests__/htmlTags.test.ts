import { describe, expect, it, vi } from "vitest"
import { lexArticle } from "@/utils/articleLexer"
import {
  COMPARABLE_ELEMENTS,
  HTML_ELEMENTS,
  createTextAngleJudge,
  escapeTextAngles,
  startsTextAngle,
} from "@/utils/htmlTags"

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

describe("COMPARABLE_ELEMENTS", () => {
  it("names only elements that a parser knows", () => {
    expect([...COMPARABLE_ELEMENTS].filter((name) => !HTML_ELEMENTS.has(name))).toEqual([])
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

describe("startsTextAngle for what only looks like a tag", () => {
  it.each([
    "<b и c = d",
    "<s then total = 5",
    "<p (при t = 0)",
    "<b onclick=1",
    "<y id = 5 и далее",
    "<x-foo onclick=1 and more",
    "<b x = 1\nи y > 0",
    "<b и c = d\n\nитого e > f",
    '<b class="a"\n\n> y',
    '<b и c = d, см. <a href="https://e.edu">',
    '<b a="1" &lt;q="2">',
    "</s и c = d",
  ])("returns true for %j", (source) => {
    expect(startsTextAngle(source)).toBe(true)
  })

  it.each(['<b\ntitle="x"\n>', "<p\nclass=x>", "</b\n>", '<b x=1\nonmouseover="alert(1)">'])(
    "returns false for the complete tag %j",
    (source) => {
      expect(startsTextAngle(source)).toBe(false)
    }
  )

  it("reads a no-break space as part of the name, as the API does", () => {
    expect(startsTextAngle("<b\u00a0x>")).toBe(true)
  })

  it("keeps the link that follows a formatting letter in prose", () => {
    expect(escapeTextAngles('a <b и c = d, <a href="https://e.edu">l</a>')).toBe(
      'a &lt;b и c = d, <a href="https://e.edu">l</a>'
    )
  })

  it.each([
    "<script\n>alert(1)</script>",
    "<div\n>x</div>",
    "<table\n><tr><td>a</td></tr></table>",
    "<script\nalert(1)",
    "<div\n",
    "<scr<script>alert(1)</script>",
    "<" + "a".repeat(26) + "<script>x",
    "<a<b<script>x",
    "</b",
    "</b   ",
    '<a title="\n\n">x</a>',
    "<b\n>bold</b>",
    '<x-foo onclick="1" data-x="2">',
  ])("returns false for tag or unclosed HTML element %j", (source) => {
    expect(startsTextAngle(source)).toBe(false)
  })

  it.each([
    "<div<x>",
    "<x<y<z",
    "</b \u00a0",
    "</b &lt;x>",
    "<b\n\n>",
    '<b и c = "d > 0\n\nmore',
    "<b a=&lt;x>",
    '<x-foo data-url="javascript:alert(1)"',
  ])("returns true for non-tag or broken angle %j", (source) => {
    expect(startsTextAngle(source)).toBe(true)
  })

  it("escapes the outer angle when an active unknown tag contains another angle", () => {
    expect(escapeTextAngles("<x <y onclick=1>")).toBe("&lt;x <y onclick=1>")
    expect(escapeTextAngles("<p>Если a <y id = 5 и далее</p>")).toBe(
      "<p>Если a &lt;y id = 5 и далее</p>"
    )
  })

  it.each(["<x", "<x\n", "<b ", "<x a=1 ", " <x b=' \"z=' c=\""])(
    "scans unclosed angles in linear work for %j",
    (angle) => {
      const originalTest = RegExp.prototype.test
      const work = (size: number): number => {
        let calls = 0
        RegExp.prototype.test = function (this: RegExp, input: string): boolean {
          calls += 1
          return originalTest.call(this, input)
        }
        try {
          escapeTextAngles(angle.repeat(size) + " ".repeat(4 * size) + ">")
        } finally {
          RegExp.prototype.test = originalTest
        }
        return calls
      }
      expect(work(400)).toBeLessThanOrEqual(2.5 * work(200))
    }
  )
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

/** Characters the scanning tokens read while `read` goes through `source`. */
const tokenWork = (source: string, read: (body: string) => unknown = escapeTextAngles): number => {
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
    read(source)
  } finally {
    spy.mockRestore()
  }
  return characters
}

describe("escapeTextAngles on a long body", () => {
  it.each(["<a/x=", "<x/y="])(
    "takes work in proportion to the length for unquoted values that hold every later %s",
    (angle) => {
      expect(tokenWork(angle.repeat(400))).toBeLessThanOrEqual(2.5 * tokenWork(angle.repeat(200)))
    }
  )
})

describe("lexArticle on a long body", () => {
  // One paragraph, then one block after another: Marked asks about each "<" with
  // all the text that follows it.
  it.each(["if a<b and ", "<b x=1>w</b> ", "<x a=1 ", "</b <", '<b x=" ', "<a/x=", "<x y\n\n"])(
    "reads the text once, not again at every angle of %j",
    (angle) => {
      const work = (size: number) => tokenWork(angle.repeat(size), lexArticle)

      expect(work(400)).toBeLessThanOrEqual(2.5 * work(200))
    }
  )
})

describe("createTextAngleJudge", () => {
  const whole = 'a <b y <x<div x> <b x=1>w</b> <y onclick=1> <i\n\nz <q "<b> List<a<a> </b <'
  const angles = [...whole.matchAll(/</g)].map((match) => whole.slice(match.index))
  const wordPreceded = "<a> </b <"

  it.each([
    ["first to last", angles],
    ["last to first", [...angles].reverse()],
  ])("answers consistently regardless of query order, asked %s", (_order, suffixes) => {
    const judge = createTextAngleJudge(whole)
    const singleShot = suffixes.map((suffix) => createTextAngleJudge(whole)(suffix))

    expect(suffixes.map(judge)).toEqual(singleShot)
  })

  it("matches startsTextAngle when a suffix is not preceded by a word character", () => {
    const judge = createTextAngleJudge(whole)
    const nonWordSuffixes = angles.filter((suffix) => {
      const before = whole[whole.length - suffix.length - 1] ?? ""
      return !/[\p{L}\p{N}_]/u.test(before)
    })

    expect(nonWordSuffixes.length).toBeGreaterThan(0)
    expect(nonWordSuffixes.map(judge)).toEqual(nonWordSuffixes.map(startsTextAngle))
  })

  it("marks an unclosed word-preceded angle in context while standalone input keeps it", () => {
    const judge = createTextAngleJudge(whole)

    expect(judge(wordPreceded)).toBe(true)
    expect(startsTextAngle(wordPreceded)).toBe(false)
  })
})

describe("word-adjacent bare tag-like text", () => {
  it.each([
    ["List<A>", "List&lt;A>"],
    ["List<B>", "List&lt;B>"],
    ["List<I>", "List&lt;I>"],
    ["List<S>", "List&lt;S>"],
    ["List<U>", "List&lt;U>"],
    ["List<P>", "List&lt;P>"],
    ["List<Q>", "List&lt;Q>"],
    ["List<a>", "List&lt;a>"],
    ["List<b>", "List&lt;b>"],
    ["Type<Em>", "Type&lt;Em>"],
    ["Box<StRoNg>", "Box&lt;StRoNg>"],
    ["Список<A>", "Список&lt;A>"],
    ["Vec2<B>", "Vec2&lt;B>"],
    ["my_list<I>", "my_list&lt;I>"],
  ])("escapes unclosed bare tag-like text %j", (source, expected) => {
    expect(escapeTextAngles(source)).toBe(expected)
    const judge = createTextAngleJudge(source)
    expect(judge(source.slice(source.indexOf("<")))).toBe(true)
  })

  it("escapes nested and repeated bare tag-like generic names", () => {
    const nested = "Pair<List<A>, Map<P, Q>>"
    expect(escapeTextAngles(nested)).toBe("Pair&lt;List&lt;A>, Map&lt;P, Q>>")
    const nestedJudge = createTextAngleJudge(nested)
    for (const match of nested.matchAll(/</g)) {
      expect(nestedJudge(nested.slice(match.index))).toBe(true)
    }

    const repeated = "List<B> and List<B>"
    expect(escapeTextAngles(repeated)).toBe("List&lt;B> and List&lt;B>")
    const repeatedJudge = createTextAngleJudge(repeated)
    for (const match of repeated.matchAll(/</g)) {
      expect(repeatedJudge(repeated.slice(match.index))).toBe(true)
    }
  })

  it.each([
    "<b>bold</b>",
    "<i>italic</i>",
    "<B>Bold</B>",
    "foo<b>bar</b>",
    "Hello<br>World",
    "<b>unclosed bold",
  ])("keeps ordinary or paired tag %j unescaped", (source) => {
    expect(escapeTextAngles(source)).toBe(source)
  })

  it("escapes unclosed word-adjacent names while keeping real paired tags", () => {
    expect(escapeTextAngles("List<B> and <b>bold</b>")).toBe("List&lt;B> and <b>bold</b>")
    expect(escapeTextAngles("<b>Use List<B> and <i>List<I></i></b>")).toBe(
      "<b>Use List&lt;B> and <i>List&lt;I></i></b>"
    )
  })

  it.each([
    'List<A href="javascript:alert(1)">',
    "List<B onclick=1>",
    'List<A ONMOUSEOVER="1">',
    'List<B style="color:red">',
    'List<A title="x">',
  ])("keeps word-adjacent tag with attribute %j unescaped", (source) => {
    expect(escapeTextAngles(source)).toBe(source)
  })

  it("handles nested and broken word-adjacent tags safely", () => {
    expect(escapeTextAngles("List<A<script>alert(1)</script>>")).toContain(
      "<script>alert(1)</script>"
    )
    expect(escapeTextAngles("List<B><script>alert(1)</script>")).toBe(
      "List&lt;B><script>alert(1)</script>"
    )
    expect(escapeTextAngles("List<B></b")).toBe("List&lt;B></b")
    expect(escapeTextAngles("List<A></a &lt;x>")).toBe("List&lt;A>&lt;/a &lt;x>")
    for (const raw of ["foo<script>", "foo<svg onload=1>", "foo<iframe src=x>"]) {
      expect(escapeTextAngles(raw)).toBe(raw)
    }
  })

  it.each(["List<A> ", "List<B> "])(
    "scans word-adjacent bare tags in linear work for %j",
    (sample) => {
      expect(tokenWork(sample.repeat(400), escapeTextAngles)).toBeLessThanOrEqual(
        2.5 * tokenWork(sample.repeat(200), escapeTextAngles)
      )
      expect(tokenWork(sample.repeat(400), lexArticle)).toBeLessThanOrEqual(
        2.5 * tokenWork(sample.repeat(200), lexArticle)
      )
    }
  )

  it.each([
    ['List<B> <i title="</b>">ok</i>', 'List&lt;B> <i title="</b>">ok</i>'],
    ['List<B> <div title="</b>">ok</div>', 'List&lt;B> <div title="</b>">ok</div>'],
    [
      'List<A> <a title="</b>" href="https://example.com">link</a>',
      'List&lt;A> <a title="</b>" href="https://example.com">link</a>',
    ],
    [
      'List<B> <a title="List<A>" href="https://example.com">link</a>',
      'List&lt;B> <a title="List<A>" href="https://example.com">link</a>',
    ],
  ])("ignores tag-like text inside quoted attributes for %j", (source, expected) => {
    expect(escapeTextAngles(source)).toBe(expected)
  })

  it.each([
    [
      'List<B> <div\n  hidden title="</b>">ok</div>',
      'List&lt;B> <div\n  hidden title="</b>">ok</div>',
    ],
    [
      'List<B> <div\n  data-x=1 title="</b>">ok</div>',
      'List&lt;B> <div\n  data-x=1 title="</b>">ok</div>',
    ],
    [
      'List<B> <custom-tag title="</b>">ok</custom-tag>',
      'List&lt;B> &lt;custom-tag title="</b>">ok&lt;/custom-tag>',
    ],
    ["List<B> <!-- </b> -->ok", "List&lt;B> <!-- </b> -->ok"],
    ['List<B> <script>var s="</b>"</script>ok', 'List&lt;B> <script>var s="</b>"</script>ok'],
    ["List<B> <style>/* </b> */</style>", "List&lt;B> <style>/* </b> */</style>"],
    ["List<B> <textarea></b></textarea>", "List&lt;B> <textarea></b></textarea>"],
    ["List<B> <!-- </b>", "List&lt;B> <!-- </b>"],
    ["List<B> <script></b>", "List&lt;B> <script></b>"],
    ["List<B> <script></b></script >ok", "List&lt;B> <script></b></script >ok"],
    ["List<B> <script></b></script ", "List&lt;B> <script></b></script "],
    ["List<B> <plaintext></b>", "List&lt;B> <plaintext></b>"],
    [
      'List<B> <custom-tag hidden title="</b>">ok</custom-tag>',
      'List&lt;B> &lt;custom-tag hidden title="</b>">ok&lt;/custom-tag>',
    ],
    [
      'List<B> <custom-tag data-x=1 title="</b>">ok</custom-tag>',
      'List&lt;B> &lt;custom-tag data-x=1 title="</b>">ok&lt;/custom-tag>',
    ],
    [
      "List<B> <custom-tag data-x=1 title='</b>'>ok</custom-tag>",
      "List&lt;B> &lt;custom-tag data-x=1 title='</b>'>ok&lt;/custom-tag>",
    ],
    [
      "List<B> <custom-tag data-x=1>ok</custom-tag>",
      "List&lt;B> &lt;custom-tag data-x=1>ok&lt;/custom-tag>",
    ],
  ])(
    "ignores closing tags in multiline attributes, unknown tags, comments, and raw text for %j",
    (source, expected) => {
      expect(escapeTextAngles(source)).toBe(expected)
      expect(createTextAngleJudge(source)(source.slice(source.indexOf("<")))).toBe(true)
    }
  )

  it.each([
    ['List<B> <div title="x', 'List&lt;B> <div title="x'],
    ["List<B> </br>", "List&lt;B> </br>"],
    ["List<B> </a>", "List&lt;B> </a>"],
    ["List<B> </b> List<B>", "List<B> </b> List&lt;B>"],
    ["List<B> </b></b>", "List<B> </b></b>"],
    ['List<B> <b id="x"></b>', 'List&lt;B> <b id="x"></b>'],
    ['List<B> <b title="x', 'List&lt;B> &lt;b title="x'],
    ["List<B> <b\ndata-x=1>ok", "List&lt;B> &lt;b\ndata-x=1>ok"],
    ["List<B> <b\nid=1>ok", "List&lt;B> <b\nid=1>ok"],
    ["List<B> <br>", "List&lt;B> <br>"],
  ])("tracks open and closing tag balance for %j", (source, expected) => {
    expect(escapeTextAngles(source)).toBe(expected)
  })
})

describe("angles inside one long name", () => {
  it("search its attributes for a quote only once", () => {
    // The bare word tag makes the whole text be read; no quote ends the attributes.
    const source = `a<b> ${"<x".repeat(2000)}${" a=1".repeat(2000)}>`
    const includes = String.prototype.includes
    let searched = 0
    const spy = vi.spyOn(String.prototype, "includes").mockImplementation(function (
      this: string,
      part: string,
      from?: number
    ) {
      if (part === '"' || part === "'") searched += this.length
      return includes.call(this, part, from)
    })
    try {
      escapeTextAngles(source)
    } finally {
      spy.mockRestore()
    }

    expect(searched).toBeGreaterThan(0)
    expect(searched).toBeLessThanOrEqual(2 * source.length)
  })
})

describe("attribute quotes, nested tag names, and comments", () => {
  it.each([
    ['List<B> <foo<b "> </b>', 'List&lt;B> &lt;foo<b "> </b>'],
    [
      'List<B> <custom-tag title="</b>" hidden> </b>',
      'List<B> &lt;custom-tag title="</b>" hidden> </b>',
    ],
    ['List<B> <custom-tag title="</b>" hidden>', 'List&lt;B> &lt;custom-tag title="</b>" hidden>'],
    ["<a<b<script>x", "<a<b<script>x"],
    ["List<B> <a<b<script></b></script>x", "List&lt;B> <a<b<script></b></script>x"],
    ["<ab<div<x>y", "<ab&lt;div&lt;x>y"],
    ["List<B> <!-- </b>", "List&lt;B> <!-- </b>"],
    ['List<B> <div title="<!--"></b>', 'List<B> <div title="<!--"></b>'],
    ["List<B> <!-- </b> -->", "List&lt;B> <!-- </b> -->"],
    ["List<B> <!----> </b>", "List<B> <!----> </b>"],
    ["List<B> <!-- </b> --></b>", "List<B> <!-- </b> --></b>"],
    ["List<B> <!-- x --> <b>y</b>", "List&lt;B> <!-- x --> <b>y</b>"],
    ["<!-->List<A>", "<!-->List&lt;A>"],
    ["<!--->List<A>", "<!--->List&lt;A>"],
    ["<!----!>List<A>", "<!----!>List&lt;A>"],
    ["<!-- note --!>List<A>", "<!-- note --!>List&lt;A>"],
    ["<!---!>List<A>", "<!---!>List<A>"],
    ["List<B> <!--> </b>", "List<B> <!--> </b>"],
    ["List<B> <!---> </b>", "List<B> <!---> </b>"],
    ["List<B> <!-- </b> --!> </b>", "List<B> <!-- </b> --!> </b>"],
    ["<div title=<!--x>List<B>hello", "<div title=<!--x>List&lt;B>hello"],
    ["<div title=<!--x><b>ok</b> List<B>", "<div title=<!--x><b>ok</b> List&lt;B>"],
    ["<div title=<!--x\n\n>List<B>hello", "<div title=<!--x\n\n>List&lt;B>hello"],
    ['<div title="a<!--x"\n\n>List<B>hello', '<div title="a<!--x"\n\n>List&lt;B>hello'],
    ["<div title=a\n\n<!--x>List<B>hello", "<div title=a\n\n<!--x>List&lt;B>hello"],
  ])("handles %j accurately", (source, expected) => {
    expect(escapeTextAngles(source)).toBe(expected)
  })

  it.each([
    ["List<B> <!--> <b></b></b>", "List<B> <!--> <b></b></b>"],
    ["List<B> <!---> <b></b></b>", "List<B> <!---> <b></b></b>"],
    ["<!--> List<B>", "<!--> List&lt;B>"],
    ["<!---> List<B>", "<!---> List&lt;B>"],
  ])("closes abrupt comments so subsequent angles are parsed for %j", (source, expected) => {
    expect(escapeTextAngles(source)).toBe(expected)
    const wordOffset = source.indexOf("<B>")
    expect(createTextAngleJudge(source)(source.slice(wordOffset))).toBe(
      expected.includes("List&lt;B>")
    )
  })

  it.each([
    ["List<B> <!-- note --!> </b>", "List<B> <!-- note --!> </b>"],
    ["List<B> <!-- note --!> <b></b></b>", "List<B> <!-- note --!> <b></b></b>"],
    ["<!-- note --!> List<B>", "<!-- note --!> List&lt;B>"],
  ])("closes bang comments so subsequent angles are parsed for %j", (source, expected) => {
    expect(escapeTextAngles(source)).toBe(expected)
    const wordOffset = source.indexOf("<B>")
    expect(createTextAngleJudge(source)(source.slice(wordOffset))).toBe(
      expected.includes("List&lt;B>")
    )
  })

  it.each([
    ["List<B> <!---!> </b>", "List&lt;B> <!---!> </b>"],
    ["<!---!> List<B>", "<!---!> List<B>"],
  ])("keeps <!---!> open per the comment state machine for %j", (source, expected) => {
    expect(escapeTextAngles(source)).toBe(expected)
    const wordOffset = source.indexOf("<B>")
    expect(createTextAngleJudge(source)(source.slice(wordOffset))).toBe(
      expected.includes("List&lt;B>")
    )
  })
})
