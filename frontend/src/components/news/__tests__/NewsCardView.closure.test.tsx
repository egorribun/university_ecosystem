import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import postcss from "postcss"
import { afterEach, describe, expect, it, vi } from "vitest"
import newsStyles from "@/styles/tokens/news.css?inline"

const transitionStore = vi.hoisted(() => ({ clearNewsHeroId: vi.fn(), previewExiting: false }))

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
  }) =>
    open ? (
      <div role="dialog">
        <button type="button" onClick={onConfirm}>
          confirm delete
        </button>
        <button type="button" onClick={onCancel}>
          cancel delete
        </button>
      </div>
    ) : null,
}))

vi.mock("@/components/ui/Snackbar", () => ({
  default: ({ open, message, onClose }: { open: boolean; message: string; onClose: () => void }) =>
    open ? (
      <div role="status">
        <span>{message}</span>
        <button type="button" onClick={onClose}>
          close error
        </button>
      </div>
    ) : null,
}))

vi.mock("@/components/news/NewsQuickView", () => ({
  NewsQuickView: ({ visible, position }: { visible: boolean; position: string }) =>
    visible || transitionStore.previewExiting ? (
      <div className="z-floating" data-testid="quick-view">
        quick:{position}
      </div>
    ) : null,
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
    onToggleLike,
    onToggleBookmark,
  }: {
    onToggleLike: () => void
    onToggleBookmark?: () => void
  }) => (
    <div>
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
  }) =>
    open ? (
      <div role="dialog" data-target-id={id}>
        <button type="button" onClick={onClose}>
          close edit
        </button>
        <button type="button" onClick={onSuccess}>
          save edit
        </button>
      </div>
    ) : null,
}))

import { NewsCardView, type NewsCardViewProps } from "@/components/news/NewsCardView"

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
  transitionStore.clearNewsHeroId.mockReset()
  transitionStore.previewExiting = false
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

  it("shows the bottom quick view near the viewport top and resets transitions", async () => {
    const props = createProps()
    const view = render(<NewsCardView {...props} />)
    const { container } = view
    const article = screen.getByTestId("news-card")

    fireEvent.mouseMove(article)
    fireEvent.mouseEnter(article)
    expect(screen.getByTestId("quick-view")).toHaveTextContent("quick:bottom")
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
    expect(screen.getByTestId("quick-view").parentElement).toBe(article.parentElement)
    expect(article).not.toContainElement(screen.getByTestId("quick-view"))
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "false")

    fireEvent.pointerDown(article)
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "true")
    // The flat card has no pointer-following glow layer.
    expect(article.querySelector("[style*='radial-gradient']")).toBeNull()

    fireEvent.mouseLeave(article)
    expect(screen.queryByTestId("quick-view")).not.toBeInTheDocument()
    expect(container.querySelector("article")).toBeInTheDocument()

    vi.spyOn(article, "getBoundingClientRect").mockReturnValue({ top: 400 } as DOMRect)
    fireEvent.mouseEnter(article)
    expect(screen.getByTestId("quick-view")).toHaveTextContent("quick:top")

    await act(async () => {
      await Promise.resolve()
    })
    view.unmount()
  })

  it("raises the grid item until its quick view finishes exiting", () => {
    const view = () => (
      <div className="news-theme">
        <div className="css-stagger-item" data-testid="grid-item">
          <NewsCardView {...createProps()} />
        </div>
      </div>
    )
    const { rerender } = render(view())
    const gridItem = screen.getByTestId("grid-item")
    const card = screen.getByTestId("news-card")
    const elevated = () => {
      const values: string[] = []
      postcss.parse(newsStyles).walkRules((rule) => {
        if (!rule.selector.includes(":has(") || !gridItem.matches(rule.selector)) return
        rule.walkDecls("z-index", (declaration) => {
          values.push(declaration.value)
        })
      })
      return values.includes("var(--z-surface)")
    }

    expect(elevated()).toBe(false)
    fireEvent.mouseEnter(card)
    expect(elevated()).toBe(true)
    transitionStore.previewExiting = true
    fireEvent.mouseLeave(card)
    expect(elevated()).toBe(true)
    transitionStore.previewExiting = false
    rerender(view())
    expect(elevated()).toBe(false)
  })

  it("does not open hover or transition interactions when disabled", async () => {
    const props = createProps()
    props.hoveringDisabled = true
    const view = render(<NewsCardView {...props} />)
    const article = screen.getByTestId("news-card")

    fireEvent.mouseEnter(article)
    fireEvent.pointerDown(article)
    expect(screen.queryByTestId("quick-view")).not.toBeInTheDocument()
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "false")

    await act(async () => {
      await Promise.resolve()
    })
    view.unmount()
  })

  it.each(["hoveringDisabled", "editOpen", "confirmDeleteOpen"] as const)(
    "hides an open preview when %s becomes active",
    async (state) => {
      const props = createProps()
      const { rerender } = render(<NewsCardView {...props} />)
      const card = screen.getByTestId("news-card")
      fireEvent.mouseEnter(card)
      expect(screen.getByTestId("quick-view")).toBeInTheDocument()

      rerender(<NewsCardView {...props} {...{ [state]: true }} />)
      expect(screen.queryByTestId("quick-view")).not.toBeInTheDocument()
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

  it("places the quick view above the card from exactly 280px below the viewport top", async () => {
    const view = render(<NewsCardView {...createProps()} />)
    const article = screen.getByTestId("news-card")
    vi.spyOn(article, "getBoundingClientRect").mockReturnValue({ top: 280 } as DOMRect)

    fireEvent.mouseEnter(article)
    expect(screen.getByTestId("quick-view")).toHaveTextContent("quick:top")

    await act(async () => {
      await Promise.resolve()
    })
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

    fireEvent.mouseEnter(article)
    fireEvent.pointerDown(article)

    expect(screen.queryByTestId("quick-view")).not.toBeInTheDocument()
    expect(screen.getByTestId("hero")).toHaveAttribute("data-transitioning", "false")
    expect(transitionStore.clearNewsHeroId).not.toHaveBeenCalled()

    await act(async () => {
      await Promise.resolve()
    })
    view.unmount()
  })
})
