import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import postcss from "postcss"
import compiledCss from "@/styles/tailwind.css?inline"
import newsStyles from "@/styles/tokens/news.css?inline"
import type { CardPreviewTrigger } from "@/hooks/useCardHoverPreview"

const transitionStore = vi.hoisted(() => ({ clearNewsHeroId: vi.fn() }))
const overlayRenderSpies = vi.hoisted(() => ({
  editDialog: vi.fn(),
  confirmDialog: vi.fn(),
  snackbar: vi.fn(),
}))

// A desktop pointer: hover previews are enabled.
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => true }))

vi.mock("@/utils/newsTransition", () => ({
  clearNewsHeroId: transitionStore.clearNewsHeroId,
  getNewsHeroId: () => null,
  setNewsHeroId: vi.fn(),
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
    onCancel,
  }: {
    open: boolean
    onConfirm: () => void
    onCancel: () => void
  }) => {
    overlayRenderSpies.confirmDialog({ open })
    return open ? (
      <div role="dialog">
        <button type="button" onClick={onConfirm}>
          confirm delete
        </button>
        <button type="button" onClick={onCancel}>
          cancel delete
        </button>
      </div>
    ) : null
  },
}))

type SnackbarModule = typeof import("@/components/ui/Snackbar")

// The real snackbar supplies the live region; the button stands in for its
// auto-close, which the long duration keeps out of the way.
vi.mock("@/components/ui/Snackbar", async (importOriginal) => {
  const { default: RealSnackbar } = await importOriginal<SnackbarModule>()
  return {
    default: ({
      open,
      message,
      onClose,
    }: {
      open: boolean
      message: string
      onClose: () => void
    }) => {
      overlayRenderSpies.snackbar({ open, message })
      return (
        <>
          <RealSnackbar open={open} message={message} onClose={onClose} duration={600_000} />
          {open ? (
            <button type="button" onClick={onClose}>
              close error
            </button>
          ) : null}
        </>
      )
    },
  }
})

type NewsQuickViewModule = typeof import("@/components/news/NewsQuickView")

vi.mock("@/components/news/NewsQuickView", async (importOriginal) => ({
  ...(await importOriginal<NewsQuickViewModule>()),
  NewsQuickView: ({
    createdAt,
    lead,
    showLead,
  }: {
    createdAt: string
    lead: string
    showLead: boolean
  }) => (
    <div
      data-testid="quick-view"
      data-created-at={createdAt}
      data-lead={lead}
      data-show-lead={String(showLead)}
    />
  ),
}))

vi.mock("@/components/news/NewsCategoryBadge", () => ({
  NewsCategoryBadge: ({ category }: { category: string }) => <span>category:{category}</span>,
}))

vi.mock("@/components/news/NewsCardHero", () => ({
  default: ({ transitioning, priority }: { transitioning: boolean; priority?: boolean }) => (
    <div data-testid="hero" data-transitioning={transitioning} data-priority={priority ?? false} />
  ),
}))

vi.mock("@/components/news/NewsCardContent", () => ({
  default: ({
    title,
    onToggleLike,
    onToggleBookmark,
    previewTrigger,
  }: {
    title: string
    onToggleLike: () => void
    onToggleBookmark?: () => void
    previewTrigger?: CardPreviewTrigger
  }) => (
    <div>
      <a href="/news/news-1" {...previewTrigger}>
        {title}
      </a>
      <p data-card-clip="excerpt">A preview</p>
      <button type="button" onClick={onToggleLike}>
        like card
      </button>
      <button type="button" onClick={onToggleBookmark}>
        bookmark card
      </button>
    </div>
  ),
}))

vi.mock("@/components/news/NewsCardActions", () => ({
  NewsCardActions: ({ onEdit, onDelete }: { onEdit: () => void; onDelete: () => void }) => (
    <div>
      <button type="button" onClick={onEdit}>
        edit card
      </button>
      <button type="button" onClick={onDelete}>
        delete card
      </button>
    </div>
  ),
}))

vi.mock("@/components/news/NewsCardEditDialog", () => ({
  NewsCardEditDialog: ({
    id,
    open,
    onClose,
    onSuccess,
  }: {
    id: string
    open: boolean
    onClose: () => void
    onSuccess: () => void
  }) => {
    overlayRenderSpies.editDialog({ id, open })
    return open ? (
      <div role="dialog" data-target-id={id}>
        <button type="button" onClick={onClose}>
          close edit
        </button>
        <button type="button" onClick={onSuccess}>
          save edit
        </button>
      </div>
    ) : null
  },
}))

import { NewsCardView, type NewsCardViewProps } from "@/components/news/NewsCardView"
import { CARD_PREVIEW_DELAY } from "@/hooks/useCardHoverPreview"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const createProps = (): NewsCardViewProps & { editTargetId?: string } => ({
  id: "news-1",
  title: "Campus news",
  created_at: "2026-08-03T12:00:00Z",
  image_url: "https://example.test/news.png",
  previewText: "A preview",
  isLiked: false,
  likesCount: 3,
  commentsCount: 4,
  isBookmarked: false,
  isAdmin: false,
  loading: false,
  error: "",
  hoveringDisabled: false,
  readingTime: 2,
  category: "campus",
  editOpen: false,
  confirmDeleteOpen: false,
  editData: { title: "Campus news", content: "Body", title_en: "", content_en: "", image_url: "" },
  onToggleLike: vi.fn(),
  onToggleBookmark: vi.fn(),
  onEditOpen: vi.fn(),
  onEditClose: vi.fn(),
  onDeleteOpen: vi.fn(),
  onDeleteClose: vi.fn(),
  onDeleteConfirm: vi.fn(),
  onEditSuccess: vi.fn(),
  onErrorClose: vi.fn(),
  t: {
    deleteTitle: "Delete news",
    deleteDesc: "Delete this news?",
    confirm: "Delete",
    cancel: "Cancel",
  },
  priority: true,
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  transitionStore.clearNewsHeroId.mockReset()
  overlayRenderSpies.editDialog.mockReset()
  overlayRenderSpies.confirmDialog.mockReset()
  overlayRenderSpies.snackbar.mockReset()
})

const titleLink = () => screen.getByRole("link", { name: "Campus news" })
const preview = () => screen.queryByTestId("card-hover-preview")
const focusTitle = () =>
  act(() => {
    titleLink().focus()
  })

describe("NewsCardView — interactions and optional overlays", () => {
  it("keeps the editor target separate from the current card identity", async () => {
    const props = createProps()
    props.id = "news-current"
    props.editTargetId = "news-session-target"
    props.editOpen = true
    props.isAdmin = true

    render(<NewsCardView {...props} />)

    expect(await screen.findByRole("dialog")).toHaveAttribute(
      "data-target-id",
      "news-session-target"
    )
  })

  it("opens the hover preview from the title link, outside the card, and resets transitions", async () => {
    vi.useFakeTimers()
    const props = createProps()
    const view = render(<NewsCardView {...props} />)
    const article = screen.getByTestId("news-card")

    fireEvent.mouseEnter(titleLink())
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open)
    })
    const panel = preview()!
    expect(panel).toHaveAttribute("role", "tooltip")
    expect(titleLink()).toHaveAttribute("aria-describedby", panel.id)
    expect(screen.getByTestId("quick-view")).toHaveAttribute("data-created-at", props.created_at)
    expect(screen.getByTestId("quick-view")).toHaveAttribute("data-lead", props.previewText)
    expect(article).toHaveClass(
      "overflow-hidden",
      "rounded-xl",
      "border",
      "border-border-subtle",
      "bg-surface",
      "shadow-xs",
      "hover:border-border-strong"
    )
    expect(article).not.toHaveClass("card-matte")
    // Portalled to <body>: no card, grid item or wrapper can stack above it.
    expect(article).not.toContainElement(panel)
    expect(panel.parentElement?.parentElement).toBe(document.body)
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "false")

    fireEvent.pointerDown(article)
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "true")
    // The flat card has no pointer-following glow layer.
    expect(article.querySelector("[style*='radial-gradient']")).toBeNull()

    fireEvent.mouseLeave(article)
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "false")

    await act(async () => {
      await Promise.resolve()
    })
    view.unmount()
    expect(preview()).toBeNull()
  })

  it("renders the card without a stacking wrapper or a z-index hack", () => {
    const { container } = render(
      <div className="news-theme">
        <div className="css-stagger-item" data-testid="grid-item">
          <NewsCardView {...createProps()} />
        </div>
      </div>
    )

    expect(screen.getByTestId("news-card").parentElement).toBe(screen.getByTestId("grid-item"))
    expect(container.querySelector(".news-quick-view-host")).toBeNull()
    expect(newsStyles).not.toMatch(/quick-view|css-stagger-item:has/u)
  })

  it("shows the pointer cursor and hover border only while hovering is enabled", () => {
    const props = createProps()
    const { rerender } = render(<NewsCardView {...props} />)
    const article = screen.getByTestId("news-card")
    expect(article).toHaveClass("cursor-pointer", "hover:border-border-strong")
    expect(article).not.toHaveClass("cursor-default")

    rerender(<NewsCardView {...props} hoveringDisabled />)
    expect(article).toHaveClass("cursor-default")
    expect(article).not.toHaveClass("cursor-pointer")
    expect(article).not.toHaveClass("hover:border-border-strong")
  })

  it("lays the card out as a column so the content footer reaches the bottom of a stretched card", () => {
    render(<NewsCardView {...createProps()} />)
    const article = screen.getByTestId("news-card")

    expectBaseUtility(article, "display", "flex")
    expectBaseUtility(article, "flex-direction", "column")
    expectBaseUtility(article, "height", "100%")
    // The content wrapper takes the space the image leaves; NewsCardContent pins its footer with mt-auto.
    const contentWrapper = titleLink().parentElement?.parentElement as HTMLElement
    expect(contentWrapper.parentElement).toBe(article)
    expectBaseUtility(contentWrapper, "flex", "1")
  })

  it("shows the title link's keyboard focus on the whole card, outside its clamped heading", async () => {
    await act(async () => {
      render(<NewsCardView {...createProps()} />)
    })
    const focusRing = "has-[a:focus-visible]:shadow-focus"
    expect(screen.getByTestId("news-card")).toHaveClass(focusRing)

    // The compiled rule draws the design-system focus ring when the link has visible focus.
    const rules: string[] = []
    postcss.parse(compiledCss).walkRules((rule) => {
      if (rule.selector.startsWith(`.${CSS.escape(focusRing)}`)) rules.push(rule.toString())
    })
    expect(rules.join("\n")).toMatch(
      /:has\(:is\(a:focus-visible\)\) \{\s*--tw-shadow: var\(--raw-shadow-focus\);/u
    )
  })

  it("passes the clipped-excerpt state the card measured on opening to the preview", () => {
    render(<NewsCardView {...createProps()} />)
    const excerpt = screen.getByText("A preview")
    excerpt.getClientRects = () => [new DOMRect()] as unknown as DOMRectList

    focusTitle()
    expect(screen.getByTestId("quick-view")).toHaveAttribute("data-show-lead", "false")

    fireEvent.keyDown(document, { key: "Escape" })
    expect(preview()).toBeNull()
    Object.defineProperty(excerpt, "scrollHeight", { configurable: true, value: 80 })
    act(() => {
      titleLink().blur()
    })
    focusTitle()
    expect(screen.getByTestId("quick-view")).toHaveAttribute("data-show-lead", "true")
  })

  it("does not open an empty preview: no publication time and no clamped excerpt", () => {
    const props = { ...createProps(), created_at: "" }
    render(<NewsCardView {...props} />)
    const excerpt = screen.getByText("A preview")
    excerpt.getClientRects = () => [new DOMRect()] as unknown as DOMRectList

    focusTitle()

    expect(preview()).toBeNull()
    expect(titleLink()).not.toHaveAttribute("aria-describedby")
  })

  it("does not open hover or transition interactions when disabled", async () => {
    const props = createProps()
    props.hoveringDisabled = true
    const view = render(<NewsCardView {...props} />)
    const article = screen.getByTestId("news-card")

    focusTitle()
    fireEvent.pointerDown(article)
    expect(preview()).not.toBeInTheDocument()
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "false")

    await act(async () => {
      await Promise.resolve()
    })
    view.unmount()
  })

  it.each(["hoveringDisabled", "editOpen", "confirmDeleteOpen"] as const)(
    "hides an open preview when %s becomes active and keeps it closed",
    async (state) => {
      const props = createProps()
      const { rerender } = render(<NewsCardView {...props} />)
      focusTitle()
      expect(preview()).toBeInTheDocument()

      rerender(<NewsCardView {...props} {...{ [state]: true }} />)
      expect(preview()).not.toBeInTheDocument()
      rerender(<NewsCardView {...props} />)
      expect(preview()).not.toBeInTheDocument()
      await act(async () => undefined)
    }
  )

  it("forwards content and admin callbacks and renders edit/delete/error overlays", async () => {
    const props = createProps()
    props.isAdmin = true
    props.error = "Save failed"
    const view = render(<NewsCardView {...props} />)
    const { rerender } = view

    fireEvent.click(screen.getByRole("button", { name: "like card" }))
    fireEvent.click(screen.getByRole("button", { name: "bookmark card" }))
    fireEvent.click(await screen.findByRole("button", { name: "edit card" }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(props.onToggleLike).toHaveBeenCalledOnce()
    expect(props.onToggleBookmark).toHaveBeenCalledOnce()
    expect(props.onEditOpen).toHaveBeenCalledOnce()

    rerender(<NewsCardView {...props} editOpen confirmDeleteOpen={false} />)
    fireEvent.click(screen.getByRole("button", { name: "close error" }))
    expect(props.onErrorClose).toHaveBeenCalledOnce()

    rerender(<NewsCardView {...props} editOpen={false} confirmDeleteOpen />)
    fireEvent.click(screen.getByRole("button", { name: "confirm delete" }))
    fireEvent.click(screen.getByRole("button", { name: "cancel delete" }))
    expect(props.onDeleteConfirm).toHaveBeenCalledOnce()
    expect(props.onDeleteClose).toHaveBeenCalledOnce()

    rerender(<NewsCardView {...props} editOpen />)
    fireEvent.click(await screen.findByRole("button", { name: "save edit" }))
    fireEvent.click(screen.getByRole("button", { name: "close edit" }))
    expect(props.onEditSuccess).toHaveBeenCalledOnce()
    expect(props.onEditClose).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByTestId("hero")).toHaveAttribute("data-priority", "true"))
    view.unmount()
  })

  it("claims the forward transition, clearing any stale back-navigation hero, until the pointer leaves", async () => {
    const view = render(<NewsCardView {...createProps()} />)
    const article = screen.getByTestId("news-card")

    fireEvent.pointerDown(article)
    expect(transitionStore.clearNewsHeroId).toHaveBeenCalledOnce()
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "true")

    fireEvent.mouseLeave(article)
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "false")

    await act(async () => {
      await Promise.resolve()
    })
    view.unmount()
  })

  it("stops hover and transition interactions as soon as hovering becomes disabled", async () => {
    const props = createProps()
    const view = render(<NewsCardView {...props} />)
    view.rerender(<NewsCardView {...props} hoveringDisabled />)
    const article = screen.getByTestId("news-card")

    focusTitle()
    fireEvent.pointerDown(article)

    expect(preview()).not.toBeInTheDocument()
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "false")
    expect(transitionStore.clearNewsHeroId).not.toHaveBeenCalled()

    await act(async () => {
      await Promise.resolve()
    })
    view.unmount()
  })

  it("mounts lazy edit and confirm dialogs only when active and opens the snackbar only on error", async () => {
    const props = createProps()
    const { rerender } = render(<NewsCardView {...props} />)

    expect(overlayRenderSpies.editDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.confirmDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.snackbar).toHaveBeenCalledWith({ open: false, message: "" })

    rerender(<NewsCardView {...props} isAdmin editOpen={false} confirmDeleteOpen={false} />)
    expect(overlayRenderSpies.editDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.confirmDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.snackbar).not.toHaveBeenCalledWith(
      expect.objectContaining({ open: true })
    )

    rerender(<NewsCardView {...props} isAdmin={false} editOpen confirmDeleteOpen />)
    expect(overlayRenderSpies.editDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.confirmDialog).not.toHaveBeenCalled()

    rerender(<NewsCardView {...props} isAdmin editOpen confirmDeleteOpen error="Network error" />)
    expect(await screen.findByRole("button", { name: "save edit" })).toBeInTheDocument()
    expect(overlayRenderSpies.editDialog).toHaveBeenCalledWith({ id: "news-1", open: true })
    expect(overlayRenderSpies.confirmDialog).toHaveBeenCalledWith({ open: true })
    expect(overlayRenderSpies.snackbar).toHaveBeenCalledWith({
      open: true,
      message: "Network error",
    })
  })

  it("announces an error through the live region mounted before the message", () => {
    const props = createProps()
    const { container, rerender } = render(<NewsCardView {...props} />)
    const liveRegion = container.querySelector('[aria-live="polite"]')

    expect(liveRegion).toBeInTheDocument()
    expect(liveRegion).toBeEmptyDOMElement()

    rerender(<NewsCardView {...props} error="Network error" />)
    expect(container.querySelector('[aria-live="polite"]')).toBe(liveRegion)
    expect(liveRegion).toHaveTextContent("Network error")
  })
})
