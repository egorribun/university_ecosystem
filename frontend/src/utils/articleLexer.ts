import { Lexer, Marked, type Token, type TokenizerObject, type TokensList } from "marked"
import { createTextAngleJudge, startsTextAngle } from "@/utils/htmlTags"

/**
 * Marked hands its tokenizers one suffix of a run after another. Each run gets
 * one judge of text "<", so that the run is scanned once.
 */
class ArticleLexer extends Lexer {
  judge = startsTextAngle

  override blockTokens<T extends Token[]>(source: string, tokens?: T, clipped?: boolean): T {
    const outer = this.judge
    this.judge = createTextAngleJudge(source)
    try {
      return super.blockTokens(source, tokens, clipped) as T
    } finally {
      this.judge = outer
    }
  }

  override inlineTokens(source: string, tokens?: Token[]): Token[] {
    const outer = this.judge
    this.judge = createTextAngleJudge(source)
    try {
      return super.inlineTokens(source, tokens)
    } finally {
      this.judge = outer
    }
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
