import {
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react"
import type { Token, Tokens } from "marked"
import { useTranslation } from "react-i18next"
import {
  articleFragmentToReactNodes,
  decodeArticleAttribute,
  articleHtmlToText,
  decodeArticleText,
  sanitizeArticleFragment,
  sanitizeArticleUrl,
} from "@/utils/sanitizeArticleHtml"
import { lexArticle } from "@/utils/articleLexer"
import { hasMarkdownSyntax } from "@/utils/markdownSyntax"
import { escapeTextAngles } from "@/utils/htmlTags"
import {
  getRawHtmlTag,
  matchRawHtmlTags,
  MAX_ARTICLE_NESTING,
  RAW_VOID_TAGS,
} from "@/utils/rawHtmlTags"
import { ensureWasmSanitizerInitialized } from "@/utils/wasmSanitizer"
import { NewsTableOfContents } from "./NewsTableOfContents"
import useMediaQuery from "@/hooks/useMediaQuery"
import { cn } from "@/utils/cn"

interface NewsDetailBodyProps {
  content: string
}

interface RenderedArticle {
  tokens: readonly Token[]
}

interface ArticleHeading {
  id: string
  text: string
  level: number
}

const ARTICLE_CLASS = "news-article-body text-body leading-relaxed text-(--text-secondary)"
interface RenderedRawNodes {
  request: string
  nodes: ReactNode[]
}

/** What the sanitizer has returned for one article body, by depth and raw source. */
const SanitizedSources = createContext(new Map<string, RenderedRawNodes>())

/** Raw elements whose contents the sanitizer drops with the element, so their text is never shown. */
const DROPPED_RAW_CONTENT_TAGS = new Set([
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "script",
  "style",
  "template",
  "textarea",
  "title",
  "xmp",
])

/**
 * Legacy plain-text renderer — preserves behavior for
 * existing articles that don't use Markdown syntax.
 */
function renderPlainText(content: string): ReactNode[] {
  const chunks = content.split(/\n{2,}/)
  const parts: ReactNode[] = []

  for (const [index, chunk] of chunks.entries()) {
    const text = chunk.trim()
    if (!text) continue

    if (text.startsWith(">")) {
      // Every line of a quote may carry its own marker.
      const quote = text.replace(/^[ \t]*>[ \t]*/gm, "").trimStart()
      parts.push(
        <blockquote key={index} className="news-pullquote">
          {normalizeLegacyText(quote)}
        </blockquote>
      )
      continue
    }

    parts.push(<p key={index}>{normalizeLegacyText(text)}</p>)
  }

  return parts
}

/**
 * Marked tokens stay data until React renders them. This keeps the rich article
 * surface out of HTML sinks and gives SSR and the client the same safe tree.
 */
function renderArticleMarkdown(content: string): RenderedArticle {
  return { tokens: lexArticle(content) }
}

function getInlineText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case "text": {
          const textToken = token as Tokens.Text
          return decodeArticleText(textToken.text)
        }
        case "escape":
          return decodeArticleText((token as Tokens.Escape).text)
        case "codespan":
          return (token as Tokens.Codespan).text
        case "strong":
        case "em":
        case "del":
        case "link":
          return getInlineText(
            (token as Tokens.Strong | Tokens.Em | Tokens.Del | Tokens.Link).tokens
          )
        case "image":
          return decodeArticleAttribute((token as Tokens.Image).text)
        case "br":
          return " "
        default:
          return ""
      }
    })
    .join("")
}

function slugifyArticleText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/[\s-]+/g, "-")
    .slice(0, 64)
}

function allocateHeadingId(text: string, usedIds: Set<string>): string {
  if (!text) return ""
  const base = slugifyArticleText(text) || "section"
  if (!usedIds.has(base)) {
    usedIds.add(base)
    return base
  }
  let suffix = 2
  while (usedIds.has(`${base}-${suffix}`)) {
    suffix += 1
  }
  const uniqueId = `${base}-${suffix}`
  usedIds.add(uniqueId)
  return uniqueId
}

function assignHeadingIds(tokens: readonly Token[]): Map<Tokens.Heading, string> {
  const headingIds = new Map<Tokens.Heading, string>()
  const usedIds = new Set<string>()

  const visit = (blockTokens: readonly Token[]) => {
    for (const token of blockTokens) {
      switch (token.type) {
        case "heading": {
          const heading = token as Tokens.Heading
          const text = getInlineText(heading.tokens).trim()
          headingIds.set(heading, allocateHeadingId(text, usedIds))
          break
        }
        case "blockquote":
          visit((token as Tokens.Blockquote).tokens)
          break
        case "list":
          for (const item of (token as Tokens.List).items) {
            visit(item.tokens)
          }
          break
      }
    }
  }

  visit(tokens)
  return headingIds
}

function collectArticleHeadings(
  tokens: readonly Token[],
  headingIds: ReadonlyMap<Tokens.Heading, string>
): ArticleHeading[] {
  const headings: ArticleHeading[] = []

  for (const token of tokens) {
    if (token.type !== "heading") continue
    const heading = token as Tokens.Heading
    if (heading.depth !== 2 && heading.depth !== 3) continue
    const text = getInlineText(heading.tokens).trim()
    if (!text) continue
    headings.push({ id: headingIds.get(heading)!, text, level: heading.depth })
  }

  return headings
}

/**
 * Sanitizes one raw HTML source into React nodes, `depth` elements down. Null until
 * the sanitizer can run for this exact source; the SSR and hydration render never
 * has nodes.
 *
 * A source is sanitized once for the article. When an enclosing tag gets its
 * element, React mounts everything inside it again, and without the shared
 * results each level of nesting would sanitize all levels below it once more.
 */
function useSanitizedRawNodes(source: string, depth = 0): RenderedRawNodes | null {
  const request = `${depth} ${source}`
  const sanitized = useContext(SanitizedSources)
  // Only effects add entries, so the server and the hydration render find none.
  const [rendered, setRendered] = useState(() => sanitized.get(request))

  useEffect(() => {
    let active = true
    const render = (): boolean => {
      if (!active) return false
      let result = sanitized.get(request)
      if (!result) {
        try {
          const fragment = sanitizeArticleFragment(source)
          if (!fragment) return false
          result = { request, nodes: articleFragmentToReactNodes(fragment, depth) }
        } catch {
          return false
        }
        sanitized.set(request, result)
      }
      setRendered(result)
      return true
    }

    if (!render()) {
      void ensureWasmSanitizerInitialized().then((ready) => {
        if (ready) render()
      })
    }

    return () => {
      active = false
    }
  }, [request, source, depth, sanitized])

  return rendered?.request === request ? rendered : null
}

function SanitizedRawHtml({ source, depth }: { source: string; depth?: number }) {
  const rendered = useSanitizedRawNodes(source, depth)
  // Until the sanitizer runs, raw HTML shows as its stripped text, never as tag source.
  // parse5 only, so the server render and the first client render match.
  return <>{rendered ? rendered.nodes : articleHtmlToText(source)}</>
}

/**
 * Wraps Markdown children in the sanitized allowlisted element for a closed inline tag.
 * Only the tag itself reaches the sanitizer; the children are already React nodes.
 * Without a sanitized element, the children render unwrapped.
 */
function SanitizedRawElement({
  openSource,
  name,
  children,
}: {
  openSource: string
  name: string
  children: ReactNode
}) {
  const rendered = useSanitizedRawNodes(`${openSource}</${name}>`)
  const nodes = rendered?.nodes ?? []
  const element = nodes.length === 1 ? nodes[0] : null
  if (isValidElement(element)) return cloneElement(element, undefined, children)
  return <>{children}</>
}

/**
 * The limit of an article for every element that can hold others: past it, what
 * the element would enclose stands in its place.
 */
const within = (depth: number, element: ReactNode, contents: ReactNode[]): ReactNode[] =>
  depth < MAX_ARTICLE_NESTING ? [element] : contents

/**
 * Renders `tokens` from `from` up to `to`, `depth` elements down; `closes` pairs
 * the raw tags of all of them.
 */
function renderInlineTokens(
  tokens: readonly Token[],
  path: string,
  depth = 0,
  closes = matchRawHtmlTags(tokens),
  from = 0,
  to = tokens.length
): ReactNode[] {
  const parts: ReactNode[] = []

  for (let index = from; index < to; index += 1) {
    const token = tokens[index] as Token
    const key = `${path}-inline-${index - from}`

    if (token.type === "html") {
      const html = token as Tokens.HTML | Tokens.Tag
      const tag = getRawHtmlTag(html.raw)
      const closeIndex = closes.get(index)
      if (tag && closeIndex !== undefined && DROPPED_RAW_CONTENT_TAGS.has(tag.name)) {
        index = closeIndex
        continue
      }
      // Past the limit only a void element still shows: any other could hold more.
      if (depth >= MAX_ARTICLE_NESTING && !(tag && RAW_VOID_TAGS.has(tag.name))) continue
      if (tag && closeIndex !== undefined) {
        // The enclosed Markdown renders as React nodes; it is never sent to the sanitizer as HTML.
        const children = renderInlineTokens(tokens, key, depth + 1, closes, index + 1, closeIndex)
        parts.push(
          <SanitizedRawElement key={`${key}-${html.raw}`} openSource={html.raw} name={tag.name}>
            {children}
          </SanitizedRawElement>
        )
        index = closeIndex
        continue
      }
      // Unclosed or standalone raw tags are sanitized alone and never swallow later tokens.
      parts.push(<SanitizedRawHtml key={`${key}-${html.raw}`} source={html.raw} />)
      continue
    }

    switch (token.type) {
      case "text":
        {
          const textToken = token as Tokens.Text
          parts.push(decodeArticleText(textToken.text))
        }
        break
      case "escape":
        parts.push(decodeArticleText((token as Tokens.Escape).text))
        break
      case "strong":
      case "em":
      case "del": {
        const emphasis = token as Tokens.Strong | Tokens.Em | Tokens.Del
        const children = renderInlineTokens(emphasis.tokens, key, depth + 1)
        parts.push(...within(depth, createElement(emphasis.type, { key }, children), children))
        break
      }
      case "codespan":
        parts.push(<code key={key}>{(token as Tokens.Codespan).text}</code>)
        break
      case "br":
        parts.push(<br key={key} />)
        break
      case "link": {
        const link = token as Tokens.Link
        const href = sanitizeArticleUrl("href", link.href)
        const children = renderInlineTokens(link.tokens, key, depth + 1)
        const element = href ? (
          <a
            key={key}
            href={href}
            title={link.title ? decodeArticleAttribute(link.title) : undefined}
          >
            {children}
          </a>
        ) : (
          <span key={key}>{children}</span>
        )
        parts.push(...within(depth, element, children))
        break
      }
      case "image": {
        const image = token as Tokens.Image
        const src = sanitizeArticleUrl("src", image.href)
        const alt = decodeArticleAttribute(image.text)
        parts.push(
          src ? (
            <img
              key={key}
              src={src}
              alt={alt}
              title={image.title ? decodeArticleAttribute(image.title) : undefined}
              loading="lazy"
              decoding="async"
            />
          ) : (
            alt
          )
        )
        break
      }
    }
  }

  return parts
}

interface TaskCheckboxLabels {
  completed: string
  incomplete: string
}

function renderBlockTokens(
  tokens: readonly Token[],
  path: string,
  taskLabels: TaskCheckboxLabels,
  headingIds: ReadonlyMap<Tokens.Heading, string>,
  depth = 0
): ReactNode[] {
  const parts: ReactNode[] = []

  for (const [index, token] of tokens.entries()) {
    const key = `${path}-block-${index}`

    switch (token.type) {
      case "space":
      case "def":
        break
      case "heading": {
        const heading = token as Tokens.Heading
        const tag = `h${heading.depth}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
        const headingId = headingIds.get(heading)!
        parts.push(
          createElement(
            tag,
            { key, id: headingId },
            ...renderInlineTokens(heading.tokens, key, depth)
          )
        )
        break
      }
      case "paragraph":
        parts.push(
          <p key={key}>{renderInlineTokens((token as Tokens.Paragraph).tokens, key, depth)}</p>
        )
        break
      case "blockquote":
        {
          const quote = token as Tokens.Blockquote
          const children = renderBlockTokens(
            quote.tokens,
            `${key}-quote`,
            taskLabels,
            headingIds,
            depth + 1
          )
          parts.push(...within(depth, <blockquote key={key}>{children}</blockquote>, children))
        }
        break
      case "code": {
        const code = token as Tokens.Code
        const className =
          code.lang && /^language-[a-z0-9_+-]+$/i.test(`language-${code.lang}`)
            ? `language-${code.lang}`
            : undefined
        parts.push(
          <pre key={key}>
            <code className={className}>{code.text}</code>
          </pre>
        )
        break
      }
      case "hr":
        parts.push(<hr key={key} />)
        break
      case "list": {
        const list = token as Tokens.List
        const contents = list.items.map((item, itemIndex) =>
          item.tokens.flatMap((itemToken, tokenIndex) =>
            renderBlockTokens(
              [itemToken],
              `${key}-item-${itemIndex}-${tokenIndex}`,
              taskLabels,
              headingIds,
              depth + 1
            )
          )
        )
        const items = list.items.map((item, itemIndex) => {
          const itemPath = `${key}-item-${itemIndex}`
          return (
            <li key={itemPath}>
              {item.task ? (
                <input
                  type="checkbox"
                  checked={item.checked === true}
                  disabled
                  readOnly
                  aria-label={item.checked ? taskLabels.completed : taskLabels.incomplete}
                />
              ) : null}
              {contents[itemIndex]}
            </li>
          )
        })
        const element = list.ordered ? (
          <ol key={key} start={list.start as number}>
            {items}
          </ol>
        ) : (
          <ul key={key}>{items}</ul>
        )
        parts.push(...within(depth, element, contents.flat()))
        break
      }
      case "table":
        {
          const table = token as Tokens.Table
          parts.push(
            <table key={key}>
              <thead>
                <tr>
                  {table.header.map((cell, cellIndex) => (
                    <th key={`${key}-head-${cellIndex}`} align={cell.align ?? undefined}>
                      {renderInlineTokens(cell.tokens, `${key}-head-${cellIndex}`, depth)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, rowIndex) => (
                  <tr key={`${key}-row-${rowIndex}`}>
                    {row.map((cell, cellIndex) => (
                      <td
                        key={`${key}-row-${rowIndex}-cell-${cellIndex}`}
                        align={cell.align ?? undefined}
                      >
                        {renderInlineTokens(
                          cell.tokens,
                          `${key}-row-${rowIndex}-cell-${cellIndex}`,
                          depth
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
        break
      case "html":
        {
          const html = token as Tokens.HTML | Tokens.Tag
          // The sanitizer would drop an element with its content: escape each
          // "<" of the block that is text, as in "<p>Write to <name@host></p>".
          const source = escapeTextAngles(html.text)
          parts.push(<SanitizedRawHtml key={`${key}-${html.raw}`} source={source} depth={depth} />)
        }
        break
      case "text": {
        const textToken = token as Tokens.Text
        parts.push(<p key={key}>{renderInlineTokens(textToken.tokens as Token[], key, depth)}</p>)
        break
      }
    }
  }

  return parts
}

function MarkdownArticleBody({
  tokens,
  taskLabels,
  headingIds,
}: {
  tokens: readonly Token[]
  taskLabels: TaskCheckboxLabels
  headingIds: ReadonlyMap<Tokens.Heading, string>
}) {
  const [sanitized] = useState(() => new Map<string, RenderedRawNodes>())
  return (
    <SanitizedSources.Provider value={sanitized}>
      <div className={ARTICLE_CLASS}>
        {renderBlockTokens(tokens, "article", taskLabels, headingIds)}
      </div>
    </SanitizedSources.Provider>
  )
}

export function NewsDetailBody({ content }: NewsDetailBodyProps) {
  const { t } = useTranslation("news")
  const isDesktop = useMediaQuery("(min-width: 1024px)")
  const taskLabels = useMemo(
    () => ({
      completed: t("aria.completedTask"),
      incomplete: t("aria.incompleteTask"),
    }),
    [t]
  )
  const legacyParts = useMemo(
    () => (hasMarkdownSyntax(content) ? null : renderPlainText(content)),
    [content]
  )
  const article = useMemo(
    () => (legacyParts === null ? renderArticleMarkdown(content) : { tokens: [] }),
    [content, legacyParts]
  )
  const headingIds = useMemo(() => assignHeadingIds(article.tokens), [article])
  const headings = useMemo(
    () => collectArticleHeadings(article.tokens, headingIds),
    [article, headingIds]
  )
  const showToc = headings.length >= 3

  return (
    <section
      className={cn(
        "rounded-xl border border-border-subtle bg-surface p-6 shadow-xs sm:p-8 md:p-10",
        showToc && isDesktop && "flex gap-8"
      )}
    >
      {showToc && isDesktop && (
        <aside className="shrink-0 w-56 sticky top-24 self-start">
          <NewsTableOfContents headings={headings} />
        </aside>
      )}

      <div className="flex-1 min-w-0">
        {showToc && !isDesktop && (
          <div className="mb-6">
            <NewsTableOfContents headings={headings} />
          </div>
        )}

        {legacyParts !== null ? (
          <div className={ARTICLE_CLASS}>{legacyParts}</div>
        ) : (
          <MarkdownArticleBody
            tokens={article.tokens}
            taskLabels={taskLabels}
            headingIds={headingIds}
          />
        )}
      </div>
    </section>
  )
}

function normalizeLegacyText(text: string): string {
  // Match the HTML parser's treatment of line endings and null characters.
  return text.replace(/\r\n?/g, "\n").replace(/\0/g, "")
}
