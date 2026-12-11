/**
 * SearchDialog — Global Cmd+K search on a flat floating surface
 *
 * Features:
 * - Keyboard shortcut Cmd+K (Mac) / Ctrl+K (Windows)
 * - Debounced search with 200ms delay
 * - Results grouped by type (news, events)
 * - Keyboard navigation (Arrow keys + Enter)
 * - Recent searches in localStorage
 * - Flat floating surface (solid fill, 1px subtle border)
 * - Accessible: role="dialog", aria-modal, focus trap
 *
 * Wave 38: AI-powered search foundation
 */

import {
  useState,
  useEffect,
  useId,
  useRef,
  useCallback,
  useMemo,
  type KeyboardEvent,
  type ReactNode,
} from "react"
import { useNavigate } from "@tanstack/react-router"
import { m, AnimatePresence } from "framer-motion"
import { Search, X, FileText, Calendar, ArrowRight, Clock } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import * as v from "valibot"
import api from "@/api/client"
import { cn } from "@/utils/cn"
import { resolveRedirectPath } from "@/utils/redirect"
import { useDebounced } from "@/hooks/useDebounced"
import useFocusTrap from "@/hooks/useFocusTrap"
import useMediaQuery from "@/hooks/useMediaQuery"

interface SearchResult {
  id: string
  type: "news" | "events"
  title: string
  summary: string
  score: number
  url: string
}

interface SearchResponse {
  query: string
  results: {
    news?: SearchResult[]
    events?: SearchResult[]
  }
}

const RECENT_SEARCHES_KEY = "ue:recent-searches"
const MAX_RECENT = 5
const RecentSearchesSchema = v.array(v.string())

const HIGHLIGHT_OPEN = "\u0000MARK_OPEN\u0000"
const HIGHLIGHT_CLOSE = "\u0000MARK_CLOSE\u0000"

function renderSearchSummary(summary: string): ReactNode {
  const [prefix = "", ...segments] = summary.split(HIGHLIGHT_OPEN)
  if (prefix.includes(HIGHLIGHT_CLOSE)) return summary

  const children: ReactNode[] = [prefix]
  let offset = prefix.length
  for (const segment of segments) {
    const [matched, suffix, extra] = segment.split(HIGHLIGHT_CLOSE)
    if (suffix === undefined || extra !== undefined) return summary
    const mark = (
      <mark key={offset} className="rounded-xs bg-brand-subtle px-0.5 text-brand-subtle-text">
        {matched}
      </mark>
    )
    children.push(mark, suffix)
    offset += HIGHLIGHT_OPEN.length + segment.length
  }
  return children
}

function getRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY)
    if (!raw) return []
    const parsed = v.safeParse(RecentSearchesSchema, JSON.parse(raw))
    return parsed.success ? parsed.output.slice(0, MAX_RECENT) : []
  } catch {
    return []
  }
}

function saveRecentSearch(query: string) {
  try {
    const recent = getRecentSearches().filter((s) => s !== query)
    recent.unshift(query)
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(recent.slice(0, MAX_RECENT)))
  } catch {
    // RZ-31-03: Safari private browsing
  }
}

interface SearchDialogProps {
  subscribeOpenRequest?: (listener: () => void) => () => void
}

export function SearchDialog({ subscribeOpenRequest }: SearchDialogProps = {}) {
  const { t } = useTranslation(["common"])
  const dialogTitleId = useId()
  const dialogDescriptionId = useId()
  const navigate = useNavigate()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(-1)
  const [recentSearches, setRecentSearches] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) {
      setRecentSearches(getRecentSearches())
    }
  }, [open])
  // Keeps Tab inside the modal while it is open and returns focus to the opener on close.
  // Escape is handled in bubble phase below so nested handlers calling preventDefault() win.
  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open,
    returnFocus: true,
    escapeDeactivates: false,
  })
  const isMac = useMemo(
    () => typeof navigator !== "undefined" && /Mac/i.test(navigator.platform),
    []
  )

  const debouncedQuery = useDebounced(query, "search")

  // Global Cmd+K / Ctrl+K shortcut
  useEffect(() => {
    const handler = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.code === "KeyK" || e.key.toLowerCase() === "k")) {
        e.preventDefault()
        setOpen((prev) => !prev)
      }
      if (e.key === "Escape" && open && !e.defaultPrevented) {
        e.preventDefault()
        setOpen(false)
      }
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [open])

  useEffect(() => subscribeOpenRequest?.(() => setOpen(true)), [subscribeOpenRequest])

  // Focus input when opened
  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => inputRef.current?.focus())
    } else {
      setQuery("")
      setActiveIndex(-1)
    }
  }, [open])

  // Search query
  const { data, isLoading, isError, refetch } = useQuery<SearchResponse>({
    queryKey: ["search", debouncedQuery],
    queryFn: async () => {
      const res = await api.get<SearchResponse>("/search", {
        params: { q: debouncedQuery, type: "all", limit: 8 },
      })
      return res.data
    },
    enabled: open && debouncedQuery.length >= 2,
    staleTime: 30_000,
  })

  const allResults: SearchResult[] = [
    ...(data?.results.news ?? []),
    ...(data?.results.events ?? []),
  ].sort((a, b) => b.score - a.score)
  const showResults = query.length >= 2 && query === debouncedQuery
  const activeResult = showResults && !isLoading && !isError ? allResults[activeIndex] : undefined
  let searchStatus = ""
  if (showResults && !isError) {
    if (isLoading) {
      searchStatus = t("common:search.loading")
    } else if (activeResult) {
      searchStatus = t("common:search.activeResult", { title: activeResult.title })
    } else if (data) {
      searchStatus = t("common:search.resultCount", { count: allResults.length })
    }
  }

  const handleSelect = useCallback(
    (result: SearchResult) => {
      saveRecentSearch(query)
      setOpen(false)
      navigate({ href: resolveRedirectPath(result.url, "/") })
    },
    [navigate, query]
  )

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (!showResults || isError) return
      if (e.key === "ArrowDown") {
        e.preventDefault()
        setActiveIndex((prev) => Math.min(prev + 1, allResults.length - 1))
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        setActiveIndex((prev) => Math.max(prev - 1, -1))
      } else if (e.key === "Enter" && activeIndex >= 0 && allResults[activeIndex]) {
        e.preventDefault()
        handleSelect(allResults[activeIndex])
      }
    },
    [activeIndex, allResults, handleSelect, isError, showResults]
  )

  // Scroll active item into view
  useEffect(() => {
    if (activeIndex >= 0) {
      const items = resultsRef.current?.querySelectorAll("[data-search-item]")
      items?.[activeIndex]?.scrollIntoView({ block: "nearest" })
    }
  }, [activeIndex])

  const showRecent = !query && recentSearches.length > 0
  const TypeIcon = { news: FileText, events: Calendar } as const

  return (
    <AnimatePresence>
      {open && (
        <m.div
          initial={prefersReducedMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={prefersReducedMotion ? { duration: 0 } : undefined}
          // px-fluid-x is the page gutter: on a phone the panel keeps the page's side
          // margins instead of running edge to edge.
          className="fixed inset-0 z-modal flex items-start justify-center px-fluid-x pt-[15vh] bg-drawer-overlay"
          onClick={() => setOpen(false)}
          role="presentation"
        >
          <m.div
            ref={dialogRef}
            initial={prefersReducedMotion ? false : { opacity: 0, scale: 0.95, y: -20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.95, y: -20 }}
            transition={
              prefersReducedMotion
                ? { duration: 0 }
                : { type: "spring" as const, stiffness: 400, damping: 30 }
            }
            className="w-full max-w-[36rem] overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary shadow-xs"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby={dialogTitleId}
            aria-describedby={dialogDescriptionId}
          >
            <h2 id={dialogTitleId} className="sr-only">
              {t("common:search.title")}
            </h2>
            <span id={dialogDescriptionId} className="sr-only">
              {t("common:search.inputLabel")}
            </span>
            {/* Search Input */}
            <div className="flex items-center gap-3 border-b border-border-subtle p-4">
              <Search className="h-5 w-5 shrink-0 text-(--text-tertiary)" aria-hidden="true" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setActiveIndex(-1)
                }}
                onKeyDown={handleKeyDown}
                placeholder={t("common:search.placeholder")}
                className="flex-1 bg-transparent text-base text-text-primary placeholder:text-text-tertiary outline-none"
                aria-label={t("common:search.inputLabel")}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("")
                    setActiveIndex(-1)
                    inputRef.current?.focus()
                  }}
                  className="p-1 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-md hover:bg-surface-hover transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                  aria-label={t("common:search.clear")}
                >
                  <X className="h-4 w-4 text-(--text-tertiary)" aria-hidden="true" />
                </button>
              )}
              <kbd className="hidden sm:flex items-center gap-0.5 rounded-md border border-border-subtle bg-page px-1.5 py-0.5 text-xs font-medium text-text-tertiary">
                Esc
              </kbd>
            </div>

            <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
              {searchStatus}
            </p>

            {/* Results */}
            <div ref={resultsRef} className="max-h-80 overflow-y-auto custom-scrollbar">
              {/* Recent Searches */}
              {showRecent && (
                <div className="p-2">
                  <p className="px-3 py-1.5 text-xs font-medium text-text-tertiary">
                    {t("common:search.recent")}
                  </p>
                  {recentSearches.map((recent) => (
                    <button
                      key={recent}
                      type="button"
                      onClick={() => setQuery(recent)}
                      className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-text-secondary hover:bg-(--bg-surface-hover) transition-colors"
                    >
                      <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
                      {recent}
                    </button>
                  ))}
                </div>
              )}

              {/* Loading */}
              {isLoading && showResults && (
                <div
                  aria-busy="true"
                  aria-label={t("common:search.searching")}
                  className="flex items-center justify-center py-8"
                >
                  <div className="h-5 w-5 animate-spin motion-reduce:animate-none rounded-full border-2 border-(--text-tertiary) border-t-brand" />
                </div>
              )}

              {/* Search Results */}
              {!isLoading && !isError && showResults && allResults.length > 0 && (
                <div className="p-2">
                  {allResults.map((result, idx) => {
                    const Icon = TypeIcon[result.type] ?? FileText
                    return (
                      <button
                        key={`${result.type}-${result.id}`}
                        type="button"
                        data-search-item
                        onClick={() => handleSelect(result)}
                        className={cn(
                          "flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left transition-colors",
                          idx === activeIndex
                            ? "bg-brand/[calc(var(--opacity-subtle)*100%)] text-brand"
                            : "text-text-primary hover:bg-(--bg-surface-hover)"
                        )}
                      >
                        <div
                          className={cn(
                            "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg",
                            result.type === "news"
                              ? "bg-brand/[calc(var(--opacity-subtle)*100%)] text-brand"
                              : "bg-success-bg text-success-text"
                          )}
                        >
                          <Icon className="h-4 w-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium">{result.title}</p>
                          {result.summary && (
                            <p className="truncate text-xs text-(--text-tertiary)">
                              {renderSearchSummary(result.summary)}
                            </p>
                          )}
                        </div>
                        <ArrowRight
                          className={cn(
                            "h-4 w-4 shrink-0 transition-opacity",
                            idx === activeIndex ? "opacity-100" : "opacity-0"
                          )}
                          aria-hidden="true"
                        />
                      </button>
                    )
                  })}
                </div>
              )}

              {/* A transport failure is not an empty successful search. */}
              {!isLoading && isError && showResults && (
                <div className="py-8 text-center" role="alert">
                  <p className="text-sm font-medium text-(--text-tertiary)">
                    {t("common:errors.generic")}
                  </p>
                  <button
                    type="button"
                    onClick={() => void refetch()}
                    className="min-h-[44px] min-w-[44px] px-3 py-2 text-sm font-medium text-brand"
                  >
                    {t("common:errorBoundary.retry")}
                  </button>
                </div>
              )}

              {/* No Results */}
              {!isLoading && !isError && showResults && allResults.length === 0 && (
                <div className="py-8 text-center">
                  <p className="text-sm font-medium text-(--text-tertiary)">
                    {t("common:search.noResults")}
                  </p>
                </div>
              )}

              {/* Empty State */}
              {!showRecent && !showResults && (
                <div className="py-8 text-center">
                  <p className="text-sm font-medium text-(--text-tertiary)">
                    {t("common:search.hint")}
                  </p>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between border-t border-border-subtle px-4 py-2 text-xs text-text-tertiary">
              <div className="flex items-center gap-2">
                <kbd className="rounded border border-border-subtle px-1.5 py-0.5 font-mono">
                  ↑↓
                </kbd>
                <span>{t("common:search.navigate")}</span>
                <kbd className="rounded border border-border-subtle px-1.5 py-0.5 font-mono">↵</kbd>
                <span>{t("common:search.select")}</span>
              </div>
              <span className="hidden sm:inline">
                <kbd className="rounded border border-border-subtle px-1.5 py-0.5 font-mono">
                  {isMac ? "⌘" : "Ctrl"}+K
                </kbd>
              </span>
            </div>
          </m.div>
        </m.div>
      )}
    </AnimatePresence>
  )
}
