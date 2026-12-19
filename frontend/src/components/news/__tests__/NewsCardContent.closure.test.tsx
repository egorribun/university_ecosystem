import { createElement } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const translationState = vi.hoisted(() => ({
  namespaces: [] as unknown[],
  labels: {} as Record<string, string>,
}))
const linkState = vi.hoisted(() => ({ params: undefined as unknown }))

vi.mock("react-i18next", () => ({
  useTranslation: (namespaces?: unknown) => {
    translationState.namespaces.push(namespaces)
    return { t: (key: string) => translationState.labels[key] ?? key }
  },
}))

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
    ...props
  }: { children?: unknown; to?: string; params?: unknown } & Record<string, unknown>) => {
    linkState.params = params
    return createElement("a", { href: to ?? "#", ...props }, children as never)
  },
}))

import NewsCardContent from "@/components/news/NewsCardContent"

const baseProps = {
  id: "news-1",
  title: "Research update",
  preview: "A short preview",
  isLiked: false,
  likesCount: 4,
  commentsCount: 2,
  hoveringDisabled: false,
  onToggleLike: vi.fn(),
}

beforeEach(() => {
  translationState.namespaces.length = 0
  translationState.labels = {}
  linkState.params = undefined
})

describe("NewsCardContent closure", () => {
  it("handles like celebration, reading time, and bookmark toggles", () => {
    const onToggleLike = vi.fn()
    const onToggleBookmark = vi.fn()
    render(
      <NewsCardContent
        {...baseProps}
        onToggleLike={onToggleLike}
        onToggleBookmark={onToggleBookmark}
        readingTime={5}
      />
    )

    expect(screen.getByRole("link", { name: "Research update" })).toHaveAttribute(
      "href",
      "/news/$id"
    )
    // The clamped heading would clip a ring on the link; the card draws it instead.
    const titleLink = screen.getByRole("link", { name: "Research update" })
    expect(titleLink).toHaveClass("before:absolute", "before:inset-0", "focus:outline-none")
    expect(titleLink.className).not.toMatch(/focus-visible:ring/u)
    expect(linkState.params).toEqual({ id: "news-1" })
    expect(translationState.namespaces.at(-1)).toEqual(["common"])
    expect(screen.getByText("5 common:time.minuteShort")).toBeInTheDocument()
    expect(screen.getByText("common:cta.learnMore")).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "common:aria.like 4" }).querySelector("svg")
    ).toHaveAttribute("fill", "none")
    fireEvent.click(screen.getByRole("button", { name: "common:aria.like 4" }))
    fireEvent.click(screen.getByRole("button", { name: "common:aria.addBookmark" }))
    expect(onToggleLike).toHaveBeenCalledTimes(1)
    expect(onToggleBookmark).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["en", "ltr", enCommon],
    ["ru", "ltr", ruCommon],
    ["en", "rtl", enCommon],
    ["ru", "rtl", ruCommon],
  ] as const)(
    "keeps the %s reading-time unit together in a %s footer",
    (_language, direction, messages) => {
      translationState.labels = {
        "common:time.minuteShort": messages.time.minuteShort,
        "common:cta.learnMore": messages.cta.learnMore,
      }
      render(
        <div dir={direction}>
          <NewsCardContent {...baseProps} readingTime={1} onToggleBookmark={vi.fn()} />
        </div>
      )
      const readingTime = screen.getByText(`1 ${messages.time.minuteShort}`)
      expect(readingTime.textContent).toBe(`1\u00a0${messages.time.minuteShort}`)
      expectBaseUtility(readingTime.parentElement!, "flex-shrink", "0")
      const cta = screen.getByText(messages.cta.learnMore).parentElement!
      expectBaseUtility(cta.parentElement!, "flex-wrap", "wrap")
      expectBaseUtility(cta.parentElement!, "column-gap", "var(--spacing-3)")
      expectBaseUtility(cta.parentElement!, "row-gap", "var(--spacing-2)")
      expectBaseUtility(cta, "flex-shrink", "0")
      expectBaseUtility(cta, "margin-inline-start", "auto")
    }
  )

  it("does not start a celebration when an already-liked article is toggled", () => {
    const onToggleLike = vi.fn()
    render(<NewsCardContent {...baseProps} isLiked onToggleLike={onToggleLike} />)

    const likeButton = screen.getByRole("button", {
      name: "common:aria.unlike 4",
    })
    expect(likeButton.querySelector("svg")).toHaveAttribute("fill", "currentColor")
    fireEvent.click(likeButton)

    expect(onToggleLike).toHaveBeenCalledOnce()
    expect(likeButton.querySelector(".news-heart-celebrate")).not.toBeInTheDocument()
  })

  it("renders a zero-minute reading time and omits undefined reading time", () => {
    const { rerender } = render(<NewsCardContent {...baseProps} readingTime={0} />)

    expect(screen.getByText("0 common:time.minuteShort")).toBeInTheDocument()
    rerender(<NewsCardContent {...baseProps} />)
    expect(screen.queryByText("0 common:time.minuteShort")).not.toBeInTheDocument()
  })

  it("does not render bookmark controls when no bookmark callback is supplied", () => {
    render(<NewsCardContent {...baseProps} onToggleBookmark={undefined} />)

    expect(
      screen.queryByRole("button", { name: "common:aria.addBookmark" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "common:aria.removeBookmark" })
    ).not.toBeInTheDocument()
  })

  it("stops like and bookmark clicks from bubbling to the card container", () => {
    const onCardClick = vi.fn()
    const onToggleLike = vi.fn()
    const onToggleBookmark = vi.fn()
    const host = document.createElement("div")
    const outer = document.createElement("div")
    host.append(outer)
    document.body.append(host)
    const { unmount } = render(
      <NewsCardContent
        {...baseProps}
        onToggleLike={onToggleLike}
        onToggleBookmark={onToggleBookmark}
      />,
      { container: outer }
    )
    host.addEventListener("click", onCardClick)

    fireEvent.click(screen.getByRole("button", { name: "common:aria.like 4" }))
    fireEvent.click(screen.getByRole("button", { name: "common:aria.addBookmark" }))

    expect(onToggleLike).toHaveBeenCalledOnce()
    expect(onToggleBookmark).toHaveBeenCalledOnce()
    expect(onCardClick).not.toHaveBeenCalled()
    unmount()
    host.remove()
  })

  it("removes the like celebration class after its animation window", () => {
    vi.useFakeTimers()

    try {
      render(<NewsCardContent {...baseProps} />)
      const likeButton = screen.getByRole("button", {
        name: "common:aria.like 4",
      })

      fireEvent.click(likeButton)
      expect(likeButton.querySelector(".news-heart-celebrate")).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(likeButton.querySelector(".news-heart-celebrate")).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it("clears a pending like celebration timer on unmount", () => {
    vi.useFakeTimers()
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")

    try {
      const { unmount } = render(<NewsCardContent {...baseProps} />)
      fireEvent.click(screen.getByRole("button", { name: "common:aria.like 4" }))
      clearTimeoutSpy.mockClear()

      unmount()

      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      clearTimeoutSpy.mockRestore()
    }
  })

  it("replaces an existing like celebration timer on a repeated click", () => {
    vi.useFakeTimers()
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")

    try {
      render(<NewsCardContent {...baseProps} />)
      const likeButton = screen.getByRole("button", {
        name: "common:aria.like 4",
      })

      fireEvent.click(likeButton)
      clearTimeoutSpy.mockClear()
      fireEvent.click(likeButton)

      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      clearTimeoutSpy.mockRestore()
    }
  })

  it("renders liked and bookmarked state without optional controls", () => {
    const onToggleLike = vi.fn()
    const onToggleBookmark = vi.fn()
    render(
      <NewsCardContent
        {...baseProps}
        isLiked
        isBookmarked
        onToggleLike={onToggleLike}
        onToggleBookmark={onToggleBookmark}
        hoveringDisabled
        readingTime={null}
      />
    )

    const link = screen.getByRole("link", { name: "Research update" })
    expect(link).toHaveClass("pointer-events-none")
    expect(screen.getByRole("button", { name: "common:aria.unlike 4" })).toBeInTheDocument()
    const bookmark = screen.getByRole("button", {
      name: "common:aria.removeBookmark",
    })
    fireEvent.click(bookmark)
    fireEvent.click(screen.getByRole("button", { name: "common:aria.unlike 4" }))
    expect(onToggleLike).toHaveBeenCalledTimes(1)
    expect(onToggleBookmark).toHaveBeenCalledTimes(1)
  })

  it("wires the hover-preview trigger to the title link and marks the excerpt", () => {
    const ref = vi.fn()
    const onFocus = vi.fn()
    render(
      <NewsCardContent
        {...baseProps}
        previewTrigger={{ ref, onFocus, "aria-describedby": "preview-1" }}
      />
    )

    const link = screen.getByRole("link", { name: "Research update" })
    expect(ref).toHaveBeenCalledWith(link)
    expect(link).toHaveAttribute("aria-describedby", "preview-1")
    fireEvent.focus(link)
    expect(onFocus).toHaveBeenCalledOnce()
    expect(screen.getByText("A short preview")).toHaveAttribute("data-card-clip", "excerpt")
    expect(screen.getByText("A short preview")).toHaveClass("line-clamp-2")
  })

  it("wraps an unbroken title and excerpt inside the card instead of clipping them", () => {
    const word = "Unbreakablelongwordwithoutanyspacesthatmustwrapcorrectlyinthecard"
    render(<NewsCardContent {...baseProps} title={word} preview={word.toLowerCase()} />)

    expectBaseUtility(screen.getByRole("heading", { level: 2 }), "overflow-wrap", "break-word")
    expectBaseUtility(screen.getByText(word.toLowerCase()), "overflow-wrap", "break-word")
  })

  it("reserves the excerpt's two lines before the sanitized preview arrives", () => {
    // The preview is empty until the async sanitizer settles; the card must
    // already be as tall as it will be, so later rows never move.
    const { container, rerender } = render(<NewsCardContent {...baseProps} preview="" />)
    const excerpt = container.querySelector<HTMLElement>('[data-card-clip="excerpt"]')
    if (!excerpt) throw new Error("excerpt not rendered")
    expect(excerpt).toBeEmptyDOMElement()
    expectBaseUtility(excerpt, "min-height", "2lh")
    expectBaseUtility(excerpt, "-webkit-line-clamp", "2")

    rerender(<NewsCardContent {...baseProps} preview="A short preview" />)
    expect(container.querySelector('[data-card-clip="excerpt"]')).toBe(excerpt)
    expect(excerpt).toHaveTextContent("A short preview")
    expectBaseUtility(excerpt, "min-height", "2lh")
  })

  it("omits the reading-time chip when the estimate is null", () => {
    render(<NewsCardContent {...baseProps} readingTime={null} />)
    expect(screen.queryByText(/common:time\.minuteShort/)).not.toBeInTheDocument()
  })

  it("calls the latest like handler after the parent replaces it", () => {
    const staleToggle = vi.fn()
    const onToggleLike = vi.fn()
    const { rerender } = render(<NewsCardContent {...baseProps} onToggleLike={staleToggle} />)
    rerender(<NewsCardContent {...baseProps} onToggleLike={onToggleLike} />)

    fireEvent.click(screen.getByRole("button", { name: "common:aria.like 4" }))

    expect(onToggleLike).toHaveBeenCalledOnce()
    expect(staleToggle).not.toHaveBeenCalled()
  })
})

describe("NewsCardContent action tones", () => {
  it("tints the like action with the error tone only while the article is liked", () => {
    const { rerender } = render(<NewsCardContent {...baseProps} />)
    const idle = screen.getByRole("button", { name: "common:aria.like 4" })
    expect(idle).toHaveClass(
      "text-(--text-secondary)",
      "hover:text-error-text/[calc(var(--opacity-hover)*100%)]"
    )
    expect(idle).not.toHaveClass("text-error-text")

    rerender(<NewsCardContent {...baseProps} isLiked />)
    const liked = screen.getByRole("button", { name: "common:aria.unlike 4" })
    expect(liked).toHaveClass("text-error-text")
    expect(liked).not.toHaveClass("text-(--text-secondary)")
    expect(liked).not.toHaveClass("hover:text-error-text/[calc(var(--opacity-hover)*100%)]")
  })

  it("tints the bookmark action with the brand tone only while the article is bookmarked", () => {
    const { rerender } = render(<NewsCardContent {...baseProps} onToggleBookmark={vi.fn()} />)
    const idle = screen.getByRole("button", { name: "common:aria.addBookmark" })
    expect(idle).toHaveClass(
      "text-(--text-secondary)",
      "hover:text-brand/[calc(var(--opacity-hover)*100%)]"
    )
    expect(idle).not.toHaveClass("text-brand")

    rerender(<NewsCardContent {...baseProps} isBookmarked onToggleBookmark={vi.fn()} />)
    const saved = screen.getByRole("button", { name: "common:aria.removeBookmark" })
    expect(saved).toHaveClass("text-brand")
    expect(saved).not.toHaveClass("text-(--text-secondary)")
    expect(saved).not.toHaveClass("hover:text-brand/[calc(var(--opacity-hover)*100%)]")
  })
})

describe("NewsCardContent visible count in accessible name", () => {
  it.each([0, 1, 12])("preserves count %i for both like actions", (likesCount) => {
    const { rerender } = render(<NewsCardContent {...baseProps} likesCount={likesCount} />)
    expect(screen.getByRole("button", { name: `common:aria.like ${likesCount}` }).textContent).toBe(
      String(likesCount)
    )
    rerender(<NewsCardContent {...baseProps} likesCount={likesCount} isLiked />)
    expect(
      screen.getByRole("button", {
        name: `common:aria.unlike ${likesCount}`,
      }).textContent
    ).toBe(String(likesCount))
  })
})

it.each([enCommon, ruCommon])(
  "includes the visible count in localized like and unlike names",
  (messages) => {
    translationState.labels = {
      "common:aria.like": messages.aria.like,
      "common:aria.unlike": messages.aria.unlike,
    }
    const { rerender } = render(<NewsCardContent {...baseProps} />)
    expect(screen.getByRole("button", { name: `${messages.aria.like} 4` }).textContent).toBe("4")
    rerender(<NewsCardContent {...baseProps} isLiked likesCount={5} />)
    expect(screen.getByRole("button", { name: `${messages.aria.unlike} 5` }).textContent).toBe("5")
  }
)
