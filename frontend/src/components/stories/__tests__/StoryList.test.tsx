import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import postcss, { type AtRule } from "postcss"
import { describe, it, expect, vi } from "vitest"
import { StoryList } from "../StoryList"
import type { StoryItem } from "@/types/Story"

// Mock translations
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { title?: string }) => {
      if (key === "aria.storyItem") return `Story: ${options?.title}`
      if (key === "stories.heading") return "Stories"
      return key
    },
  }),
}))

const mockStories: StoryItem[] = [
  {
    id: "1",
    title: "Story 1",
    created_at: "2023-01-01",
    expires_at: "2023-01-02",
    published_at: "2023-01-01",
    is_active: true,
    cover_url_optimized: null,
    short_text: "Story 1",
  },
  {
    id: "2",
    title: "Story 2",
    created_at: "2023-01-02",
    expires_at: "2023-01-03",
    published_at: "2023-01-02",
    is_active: true,
    cover_url_optimized: null,
    short_text: "Story 2",
  },
]

describe("StoryList", () => {
  it("renders empty status when empty and not loading", () => {
    render(<StoryList stories={[]} loading={false} onOpenStory={vi.fn()} />)
    expect(screen.getByRole("status")).toBeInTheDocument()
  })

  it("renders skeletons when loading", () => {
    const { container } = render(<StoryList stories={[]} loading={true} onOpenStory={vi.fn()} />)
    expect(container.getElementsByClassName("animate-pulse").length).toBeGreaterThan(0)
  })

  it("renders stories when provided", () => {
    render(<StoryList stories={mockStories} onOpenStory={vi.fn()} />)
    expect(screen.getByLabelText("Story: Story 1")).toBeInTheDocument()
    expect(screen.getByLabelText("Story: Story 2")).toBeInTheDocument()
  })

  it("calls onOpenStory when a story is clicked", async () => {
    const user = userEvent.setup()
    const handleOpen = vi.fn()
    render(<StoryList stories={mockStories} onOpenStory={handleOpen} />)

    await user.click(screen.getByLabelText("Story: Story 1"))
    expect(handleOpen).toHaveBeenCalledWith(mockStories[0], 0)
  })

  it("calls onPrefetch on hover", async () => {
    const user = userEvent.setup()
    const handlePrefetch = vi.fn()
    render(<StoryList stories={mockStories} onOpenStory={vi.fn()} onPrefetch={handlePrefetch} />)

    await user.hover(screen.getByLabelText("Story: Story 1"))
    expect(handlePrefetch).toHaveBeenCalled()
  })

  it("sizes the strip to whole circles only when asked (the dashboard hero)", () => {
    const { rerender } = render(<StoryList stories={mockStories} onOpenStory={vi.fn()} />)
    const strip = screen.getByRole("list")
    expect(strip).not.toHaveClass("story-strip-whole")

    rerender(<StoryList stories={mockStories} onOpenStory={vi.fn()} fitWholeStories />)
    expect(screen.getByRole("list")).toHaveClass(
      "story-strip-whole",
      "snap-x",
      "snap-mandatory",
      "overflow-x-auto"
    )
    for (const item of screen.getAllByRole("listitem")) expect(item).toHaveClass("snap-start")
  })

  it("defines the whole-circle width from the circle and gap pitch", () => {
    const authored = readFileSync(resolve(process.cwd(), "src/styles/tailwind.css"), "utf8")
    const utility = postcss
      .parse(authored)
      .nodes.find(
        (node): node is AtRule =>
          node.type === "atrule" && node.name === "utility" && node.params === "story-strip-whole"
      )
    const decls: Record<string, string> = {}
    utility?.walkDecls((declaration) => {
      decls[declaration.prop] = declaration.value.replace(/\s+/gu, "")
    })
    expect(decls).toEqual({
      width:
        "calc(round(down,100%+var(--fluid-gap),var(--size-story-md)+var(--fluid-gap))-var(--fluid-gap))",
      "max-width": "100%",
    })
  })

  it("opens a story on a touch tap after a mouse drag without a button click", () => {
    const handleOpen = vi.fn()
    render(<StoryList stories={mockStories} onOpenStory={handleOpen} />)
    const strip = screen.getByRole("list")
    const storyButton = screen.getByLabelText("Story: Story 1")

    fireEvent.pointerDown(strip, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(strip, { pointerType: "mouse", clientX: 20, pointerId: 1 })
    fireEvent.pointerUp(strip, { pointerType: "mouse", button: 0, clientX: 20, pointerId: 1 })

    fireEvent.pointerDown(storyButton, {
      pointerType: "touch",
      button: 0,
      clientX: 20,
      pointerId: 2,
    })
    fireEvent.click(storyButton, { detail: 1 })

    expect(handleOpen).toHaveBeenCalledTimes(1)
    expect(handleOpen).toHaveBeenCalledWith(mockStories[0], 0)
  })

  it("clears the drag flag on a stray list click while suppressing the immediate post-drag button click", () => {
    const handleOpen = vi.fn()
    render(<StoryList stories={mockStories} onOpenStory={handleOpen} />)
    const strip = screen.getByRole("list")
    const storyButton = screen.getByLabelText("Story: Story 1")

    fireEvent.pointerDown(strip, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(strip, { pointerType: "mouse", clientX: 20, pointerId: 1 })
    fireEvent.pointerUp(strip, { pointerType: "mouse", button: 0, clientX: 20, pointerId: 1 })
    fireEvent.click(storyButton, { detail: 1 })
    expect(handleOpen).not.toHaveBeenCalled()

    fireEvent.pointerDown(strip, { pointerType: "mouse", button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(strip, { pointerType: "mouse", clientX: 20, pointerId: 1 })
    fireEvent.pointerUp(strip, { pointerType: "mouse", button: 0, clientX: 20, pointerId: 1 })
    fireEvent.click(strip, { detail: 1 })
    fireEvent.click(storyButton, { detail: 1 })

    expect(handleOpen).toHaveBeenCalledTimes(1)
    expect(handleOpen).toHaveBeenCalledWith(mockStories[0], 0)
  })
})
