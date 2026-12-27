import { Lexer, Marked, type Token, type TokenizerObject, type TokensList } from "marked"
import { createTextAngleJudge, startsTextAngle } from "@/utils/htmlTags"
import { MAX_ARTICLE_NESTING } from "@/utils/rawHtmlTags"

/** A source too deep to lex, as it is written. */
const plainText = (source: string): Token => ({
  type: "text",
  raw: source,
  text: source,
  escaped: false,
})

/**
 * Marked hands its tokenizers one suffix of a run after another. Each run gets
 * one judge of text "<", so that the run is scanned once. Runs nested deeper
 * than the limit of an article are not lexed.
 */
class ArticleLexer extends Lexer {
  judge = startsTextAngle
  private nesting = 0

  private nested<T>(source: string, lex: () => T): T {
    const outer = this.judge
    this.judge = createTextAngleJudge(source)
    this.nesting += 1
    try {
      return lex()
    } finally {
      this.nesting -= 1
      this.judge = outer
    }
  }

  override blockTokens<T extends Token[]>(source: string, tokens?: T, clipped?: boolean): T {
    if (this.nesting >= MAX_ARTICLE_NESTING) {
      const deep = tokens ?? ([] as Token[] as T)
      deep.push({ ...plainText(source), tokens: [plainText(source)] })
      return deep
    }
    return this.nested(source, () => super.blockTokens(source, tokens, clipped) as T)
  }

  override inlineTokens(source: string, tokens: Token[] = []): Token[] {
    if (this.nesting >= MAX_ARTICLE_NESTING) {
      tokens.push(plainText(source))
      return tokens
    }
    return this.nested(source, () => super.inlineTokens(source, tokens))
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
