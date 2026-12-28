import {
  Lexer,
  Marked,
  type MarkedOptions,
  type Token,
  type Tokenizer,
  type TokenizerObject,
  type TokensList,
} from "marked"
import { createTextAngleJudge, startsTextAngle } from "@/utils/htmlTags"
import { MAX_ARTICLE_NESTING } from "@/utils/rawHtmlTags"

/**
 * Marked searches from each "*", "_" and "~" through the rest of its run, which
 * takes many seconds where they come in thousands.
 */
export const MAX_RUN_MARKS = 1_000

const hasTooManyMarks = (run: string) =>
  run.split(/[*_~]/, MAX_RUN_MARKS + 2).length > MAX_RUN_MARKS + 1

/**
 * Marked gives every row of a table as many cells as its header has, so a wide
 * header over short rows makes millions of them. The tables of one article may
 * have this many cells together; a table that would go beyond stays as it is
 * written.
 */
export const MAX_TABLE_CELLS = 10_000

/** A source the lexer leaves as it is written. */
const plainText = (source: string): Token => ({
  type: "text",
  raw: source,
  text: source,
  escaped: false,
})

/** The tokenizers that nest, each of them able to call itself again. */
type ContainerTokenizers = Record<"blockquote" | "list", (source: string) => Token | undefined>

/** The table tokenizer, with the rule that finds where a table ends. */
type TableTokenizer = Pick<Tokenizer, "rules"> & {
  table: (source: string) => Token | undefined
}

/**
 * Marked hands its tokenizers one suffix of a run after another. Each run gets
 * one judge of text "<", so that the run is scanned once.
 *
 * Quotes, lists and inline runs pass one gate: nested deeper than the limit of
 * an article, a source stays as it is written. So does a run with more emphasis
 * marks than it may have.
 */
class ArticleLexer extends Lexer {
  judge = startsTextAngle
  private nesting = 0
  private cells = 0

  constructor(options: MarkedOptions) {
    super(options)
    // The gate stands on the tokenizers themselves: at a continuation line a
    // quote calls its own and the list's again, past blockTokens.
    const containers = this.options.tokenizer as unknown as ContainerTokenizers
    for (const name of ["blockquote", "list"] as const) {
      const tokenize = containers[name]
      containers[name] = (source) =>
        this.nested(
          () => tokenize.call(containers, source),
          () => ({ ...plainText(source), tokens: [plainText(source)] })
        )
    }
    this.limitTables(this.options.tokenizer as unknown as TableTokenizer)
  }

  /** The cells are counted before marked makes them. */
  private limitTables(tokenizer: TableTokenizer) {
    const tokenize = tokenizer.table
    tokenizer.table = (source) => {
      // Marked refuses a source by its first two lines, so ask about those
      // first: the rule for a whole table reads on to the end of the source.
      const head = tokenizer.rules.other.tableHeader.exec(source)
      if (!head || !tokenize.call(tokenizer, head[0])) return undefined
      // The head is a table, so the rule for a whole one matches too.
      const match = tokenizer.rules.block.table.exec(source) as RegExpExecArray
      const rows = (match[3] ?? "").trimEnd()
      const lines = 1 + (rows ? rows.split("\n").length : 0)
      const wanted = lines * (match[2]!.split(/-+/).length - 1)
      // A quote that marked reads again makes its cells again: count them again.
      if (this.cells + wanted > MAX_TABLE_CELLS) {
        return { type: "code", raw: match[0], text: match[0].trimEnd() }
      }
      this.cells += wanted
      return tokenize.call(tokenizer, source)
    }
  }

  private nested<T>(lex: () => T, tooDeep: () => T): T {
    if (this.nesting >= MAX_ARTICLE_NESTING) return tooDeep()
    this.nesting += 1
    try {
      return lex()
    } finally {
      this.nesting -= 1
    }
  }

  private judged<T>(source: string, lex: () => T): T {
    const outer = this.judge
    this.judge = createTextAngleJudge(source)
    try {
      return lex()
    } finally {
      this.judge = outer
    }
  }

  override blockTokens<T extends Token[]>(source: string, tokens?: T, clipped?: boolean): T {
    return this.judged(source, () => super.blockTokens(source, tokens, clipped) as T)
  }

  override inlineTokens(source: string, tokens: Token[] = []): Token[] {
    const asWritten = () => {
      tokens.push(plainText(source))
      return tokens
    }
    if (hasTooManyMarks(source)) return asWritten()
    return this.nested(
      () => this.judged(source, () => super.inlineTokens(source, tokens)),
      asWritten
    )
  }
}

// Marked reads any name as a tag, and the sanitizer would then drop it: keep the
// "<" of text such as "List<String>" visible. `false` leaves a tag to Marked.
const TEXT_ANGLES: TokenizerObject = {
  html(source) {
    // A block may be indented by up to three spaces.
    return (this.lexer as ArticleLexer).judge(source.trimStart()) ? undefined : false
  },
  tag(source) {
    return (this.lexer as ArticleLexer).judge(source) ? undefined : false
  },
}

/** The Markdown tokens of an article body. */
export const lexArticle = (content: string): TokensList => {
  const markdown = new Marked({
    gfm: true,
    breaks: false,
    tokenizer: TEXT_ANGLES,
  })
  return new ArticleLexer(markdown.defaults).lex(content)
}
