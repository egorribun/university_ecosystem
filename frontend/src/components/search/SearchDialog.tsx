/**
 * SearchDialog — Global Cmd+K search on a flat floating surface
 *
 * Features:
 * - Keyboard shortcut Cmd+K (Mac) / Ctrl+K (Windows)
 * - Debounced search with 200ms delay
 * - Results grouped: pages and settings, own schedule, campus (matched in the
 *   browser), own chats and news and events (matched by the server)
 * - Keyboard navigation (Arrow keys + Enter)
 * - Recent searches in localStorage, kept per account
 * - Flat floating surface (solid fill, 1px subtle border)
 * - Accessible: role="dialog", aria-modal, focus trap
 */

import {
  useState,
  useEffect,
  useId,
  useRef,
  useCallback,
  type KeyboardEvent,
  type ReactNode,
} from "react"
import { useNavigate } from "@tanstack/react-router"
import { m, AnimatePresence } from "framer-motion"
import {
  Search,
  X,
  FileText,
  Calendar,
  ArrowRight,
  Clock,
  MessageSquare,
  Compass,
  CalendarClock,
  Building2,
  DoorOpen,
  MapPin,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import api from "@/api/client"
import { cn } from "@/utils/cn"
import { readRecentSearches, saveRecentSearch } from "@/utils/recentSearches"
import { resolveRedirectPath } from "@/utils/redirect"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"
import { useDebounced } from "@/hooks/useDebounced"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import useFocusTrap from "@/hooks/useFocusTrap"
import { BodyPortal } from "@/components/ui/BodyPortal"
import useMediaQuery from "@/hooks/useMediaQuery"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"
import { SEARCH_GROUP_LIMIT, type SearchGroup, type SearchItem } from "./searchItems"
import { useLocalSearch } from "./useLocalSearch"

interface SearchResult {
  id: string
  type: "news" | "events"
  title: string
  summary: string
  score: number
  url: string
}

interface ChatResult {
  id: string
  title: string
  summary: string
  url: string
}

interface SearchResponse {
  query: string
  results: {
    news?: SearchResult[]
    events?: SearchResult[]
    chats?: ChatResult[]
  }
}

const KIND_ICON = {
  news: FileText,
  events: Calendar,
  chat: MessageSquare,
  section: Compass,
  lesson: CalendarClock,
  building: Building2,
  room: DoorOpen,
  place: MapPin,
} as const

const HIGHLIGHT_OPEN = "\u0000MARK_OPEN\u0000"
const HIGHLIGHT_CLOSE = "\u0000MARK_CLOSE\u0000"

/** The longest text `GET /search` accepts. */
const SEARCH_QUERY_MAX_LENGTH = 256

/** A row as a screen reader hears it: rows may share their title. */
function spokenText({ title, summary }: SearchItem): string {
  const parts = [title, summary].filter(Boolean).join(", ")
  return parts.replaceAll(HIGHLIGHT_OPEN, "").replaceAll(HIGHLIGHT_CLOSE, "")
}

function renderSearchSummary(summary: string): ReactNode {
  const [prefix, ...segments] = summary.split(HIGHLIGHT_OPEN) as [string, ...string[]]
  if (prefix.includes(HIGHLIGHT_CLOSE)) return summary

  const children: ReactNode[] = [prefix]
  for (const segment of segments) {
    const [matched, suffix, extra] = segment.split(HIGHLIGHT_CLOSE)
    if (suffix === undefined || extra !== undefined) return summary
    const mark = (
      <mark
        key={children.length}
        className="rounded-xs bg-brand-subtle px-0.5 text-brand-subtle-text"
      >
        {matched}
      </mark>
    )
    children.push(mark, suffix)
  }
  return children
}

interface SearchDialogProps {
  subscribeOpenRequest?: (listener: () => void) => () => void
}

export function SearchDialog({ subscribeOpenRequest }: SearchDialogProps = {}) {
  const { t } = useTranslation(["common", "messenger"])
  const dialogTitleId = useId()
  const dialogDescriptionId = useId()
  const groupHeadingId = useId()
  const navigate = useNavigate()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  // The selected row is remembered by what it is, not by where it is: groups
  // arrive and change under the keyboard.
  const [selected, setSelected] = useState<{ key: string; index: number } | null>(null)
  const [recentSearches, setRecentSearches] = useState<string[]>([])
  useSessionIdentity()
  // Recent searches belong to the confirmed account; nobody else reads or writes them.
  const owner = useAuthStore(getConfirmedUserId)
  const hasUser = owner !== null
  const signedOut = useAuthStore((state) => !state.loading && state.user === null)
  // The typed text belongs to the account that typed it. "" stands for a settled
  // sign-out and null for an account that is not, or not again, confirmed.
  const account = owner ?? (signedOut ? "" : null)
  const [typedBy, setTypedBy] = useState(account)
  if (account !== null && account !== typedBy) {
    setTypedBy(account)
    if (typedBy !== null) {
      setQuery("")
      setSelected(null)
    }
  }
  const verifying = account !== typedBy
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) {
      setRecentSearches(readRecentSearches(owner))
    }
  }, [open, owner])
  // Keeps Tab inside the modal while it is open and returns focus to the opener on close.
  // Escape is handled in bubble phase below so nested handlers calling preventDefault() win.
  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open,
    returnFocus: true,
    escapeDeactivates: false,
  })
  const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)

  const debouncedQuery = useDebounced(query, "search")

  // Global Cmd+K / Ctrl+K shortcut
  useEffect(() => {
    const handler = (e: globalThis.KeyboardEvent) => {
      if (
        !e.altKey &&
        !e.shiftKey &&
        (e.metaKey || e.ctrlKey) &&
        (e.code === "KeyK" || e.key.toLowerCase() === "k")
      ) {
        e.preventDefault()
        if (!e.repeat) setOpen((prev) => !prev)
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
      setSelected(null)
    }
  }, [open])

  const showResults = query.length >= 2 && query === debouncedQuery

  // Search query. The account is part of the key and the cache entry is never
  // written to disk: the answer contains the names of the user's own chats.
  const { data, isLoading, isError, isPaused, refetch } = useQuery<SearchResponse>({
    queryKey: ["search", debouncedQuery, owner],
    queryFn: async () => {
      const res = await api.get<SearchResponse>("/search", {
        params: { q: debouncedQuery, type: "all", limit: 8 },
      })
      return res.data
    },
    // Only what is still in the field is sent, for the account that typed it.
    enabled: showResults && !verifying && hasUser,
    staleTime: 30_000,
    meta: { persist: false },
    networkMode: "online",
  })

  const local = useLocalSearch(open, debouncedQuery)
  const serverAnswered = !isLoading && !isError
  const chatItems: SearchItem[] = (data?.results.chats ?? [])
    .slice(0, SEARCH_GROUP_LIMIT)
    .map((chat) => ({
      key: `chat-${chat.id}`,
      kind: "chat",
      // Only a group without a name, found by a member, arrives untitled.
      title: chat.title || t("messenger:group.untitled"),
      summary: chat.summary,
      url: chat.url,
    }))
  const contentItems: SearchItem[] = [
    ...(data?.results.news ?? []),
    ...(data?.results.events ?? []),
  ]
    .sort((a, b) => b.score - a.score)
    .map((result) => ({
      key: `${result.type}-${result.id}`,
      kind: result.type,
      title: result.title,
      summary: result.summary,
      url: result.url,
    }))
  // What the browser matched comes first, so the server's answer is appended
  // below it and never moves the row the keyboard has already selected.
  const groups: SearchGroup[] = showResults
    ? [
        ...local.groups,
        ...(serverAnswered
          ? [
              { id: "chats" as const, items: chatItems },
              { id: "content" as const, items: contentItems },
            ].filter((group) => group.items.length > 0)
          : []),
      ]
    : []
  const allResults = groups.flatMap((group) => group.items)
  // A selected row that disappears passes to the one now in its place, or to the
  // last one.
  let activeIndex = -1
  if (selected) {
    const found = allResults.findIndex((result) => result.key === selected.key)
    activeIndex = found >= 0 ? found : Math.min(selected.index, allResults.length - 1)
  }
  const activeResult = allResults[activeIndex]
  if (activeResult && (activeResult.key !== selected?.key || activeIndex !== selected.index)) {
    setSelected({ key: activeResult.key, index: activeIndex })
  }
  const groupLabels = {
    sections: t("common:search.groups.sections"),
    schedule: t("common:search.groups.schedule"),
    campus: t("common:search.groups.campus"),
    chats: t("common:search.groups.chats"),
    content: t("common:search.groups.content"),
  }
  const loading = isLoading || local.isPending || verifying || (!signedOut && !hasUser)
  // Offline the server request waits, and so does a schedule never loaded.
  const offline = (isPaused && !data) || (local.isPaused && allResults.length === 0)
  const failed = isError || local.isError
  let searchStatus = ""
  if (showResults) {
    // The selection comes first: the rows of one source can be walked while
    // another is still on its way or has failed.
    if (activeResult) {
      searchStatus = t("common:search.activeResult", { title: spokenText(activeResult) })
    } else if (!failed) {
      if (loading) searchStatus = t("common:search.loading")
      else if (offline) searchStatus = t("common:search.offline")
      else searchStatus = t("common:search.resultCount", { count: allResults.length })
    }
  }

  const handleSelect = useCallback(
    (result: SearchItem) => {
      saveRecentSearch(owner, query)
      setOpen(false)
      navigate({ href: resolveRedirectPath(result.url, "/") })
    },
    [navigate, owner, query]
  )

  /** No row at `index` (above the first one) means no selection. */
  const select = (index: number) => {
    const result = allResults[index]
    setSelected(result ? { key: result.key, index } : null)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!showResults || (failed && allResults.length === 0)) return
    if (e.key === "ArrowDown") {
      e.preventDefault()
      select(Math.min(activeIndex + 1, allResults.length - 1))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      select(activeIndex - 1)
    } else if (e.key === "Enter" && activeResult) {
      e.preventDefault()
      handleSelect(activeResult)
    }
  }

  // Scroll active item into view
  useEffect(() => {
    const items = resultsRef.current?.querySelectorAll("[data-search-item]")
    items?.[activeIndex]?.scrollIntoView({ block: "nearest" })
  }, [activeIndex])

  const showRecent = !query && recentSearches.length > 0

  const renderResult = (result: SearchItem) => {
    const Icon = KIND_ICON[result.kind] ?? FileText
    const isActive = result.key === activeResult?.key
    return (
      <button
        key={result.key}
        type="button"
        data-search-item
        onClick={() => handleSelect(result)}
        className={cn(
          "flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left transition-colors",
          isActive
            ? "bg-brand/[calc(var(--opacity-subtle)*100%)] text-brand"
            : "text-text-primary hover:bg-(--bg-surface-hover)"
        )}
      >
        <div
          className={cn(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg",
            result.kind === "events"
              ? "bg-success-bg text-success-text"
              : "bg-brand/[calc(var(--opacity-subtle)*100%)] text-brand"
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
            isActive ? "opacity-100" : "opacity-0"
          )}
          aria-hidden="true"
        />
      </button>
    )
  }

  // At the end of <body> when it opens: a form dialog that is already open sits
  // there too, in the same z-modal layer, and the later element is painted on top.
  return (
    <BodyPortal>
      <AnimatePresence>
        {open && (
          <m.div
            initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0 })}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            // px-fluid-x is the page gutter: on a phone the panel keeps the page's side
            // margins instead of running edge to edge.
            className="fixed inset-0 z-modal flex items-start justify-center px-fluid-x pt-[15vh] bg-drawer-overlay"
            onClick={() => setOpen(false)}
            role="presentation"
          >
            <m.div
              ref={dialogRef}
              initial={reducedMotionInitial(prefersReducedMotion, {
                opacity: 0,
                scale: 0.95,
                y: -20,
              })}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={reducedMotionExit(prefersReducedMotion, { opacity: 0, scale: 0.95, y: -20 })}
              transition={reducedMotionTransition(prefersReducedMotion, {
                type: "spring" as const,
                stiffness: 400,
                damping: 30,
              })}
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
                    setSelected(null)
                  }}
                  maxLength={SEARCH_QUERY_MAX_LENGTH}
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
                      setSelected(null)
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
                        onClick={() => {
                          setQuery(recent)
                          inputRef.current?.focus()
                        }}
                        className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-text-secondary hover:bg-(--bg-surface-hover) transition-colors"
                      >
                        <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
                        {recent}
                      </button>
                    ))}
                  </div>
                )}

                {/* Search Results */}
                <div className="p-2 empty:hidden">
                  {groups.map((group) => (
                    <div
                      key={group.id}
                      role="group"
                      aria-labelledby={`${groupHeadingId}-${group.id}`}
                    >
                      <h3
                        id={`${groupHeadingId}-${group.id}`}
                        className="px-3 py-1.5 text-xs font-medium text-text-tertiary"
                      >
                        {groupLabels[group.id]}
                      </h3>
                      {group.items.map(renderResult)}
                    </div>
                  ))}
                </div>

                {/* Loading */}
                {loading && showResults && (
                  <div
                    role="progressbar"
                    aria-busy="true"
                    aria-label={t("common:search.searching")}
                    className="flex items-center justify-center py-8"
                  >
                    <div className="h-5 w-5 animate-spin motion-reduce:animate-none rounded-full border-2 border-(--text-tertiary) border-t-brand" />
                  </div>
                )}

                {/* A transport failure is not an empty successful search. */}
                {!loading && failed && showResults && (
                  <div className="py-8 text-center" role="alert">
                    <p className="text-sm font-medium text-(--text-tertiary)">
                      {t("common:errors.generic")}
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        if (isError && !verifying && hasUser) void refetch()
                        local.retry()
                        inputRef.current?.focus()
                      }}
                      className="min-h-[44px] min-w-[44px] px-3 py-2 text-sm font-medium text-brand"
                    >
                      {t("common:errorBoundary.retry")}
                    </button>
                  </div>
                )}

                {/* Offline the request waits: say what was not searched. */}
                {offline && showResults && (
                  <p className="px-4 py-3 text-center text-sm font-medium text-(--text-tertiary)">
                    {t("common:search.offline")}
                  </p>
                )}

                {/* No Results */}
                {!loading && !offline && !failed && showResults && allResults.length === 0 && (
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
                  <kbd className="rounded border border-border-subtle px-1.5 py-0.5 font-mono">
                    ↵
                  </kbd>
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
    </BodyPortal>
  )
}
