import type { ReactNode } from "react"
import { fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { StoryList } from "@/components/stories/StoryList"

const sampleStories: DashboardStory[] = [
  {
    id: "s1",
    title: "Campus update",
    created_at: "2026-01-15T10:00:00.000Z",
    expires_at: "2026-01-16T10:00:00.000Z",
    published_at: "2026-01-15T10:00:00.000Z",
    is_active: true,
    cover_url: null,
    cover_url_optimized: null,
    short_text: "Latest update",
  },
]

function renderWithI18n(ui: ReactNode) {
  const i18n = createLazyI18n({ dashboard: enDashboard, common: enCommon })
  return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>)
}

describe("StoryList offline and error states", () => {
  it("shows the localized error alert without a retry button when onRetry is omitted", () => {
    renderWithI18n(<StoryList stories={[]} loading={false} isError onOpenStory={vi.fn()} />)

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Something went wrong")
    expect(within(alert).queryByRole("button")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByText("No connection")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
  })

  it("renders a non-submitting retry button in the error alert and calls onRetry", async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    renderWithI18n(
      <StoryList stories={[]} loading={false} isError onRetry={onRetry} onOpenStory={vi.fn()} />
    )

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Something went wrong")
    const retryButton = within(alert).getByRole("button", { name: "Try again" })
    expect(retryButton).toHaveAttribute("type", "button")

    await user.click(retryButton)
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByText("No connection")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
  })

  it("shows the offline notice without retry or competing states when onRetry is omitted", () => {
    renderWithI18n(<StoryList stories={[]} loading={false} offline onOpenStory={vi.fn()} />)

    expect(screen.getByText("No connection")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
  })

  it("forwards onRetry to the offline notice for clicks and online events", async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    renderWithI18n(
      <StoryList stories={[]} loading={false} offline onRetry={onRetry} onOpenStory={vi.fn()} />
    )

    expect(screen.getByText("No connection")).toBeInTheDocument()
    const retryButton = screen.getByRole("button", { name: "Try again" })
    expect(retryButton).toHaveAttribute("type", "button")

    await user.click(retryButton)
    expect(onRetry).toHaveBeenCalledTimes(1)

    fireEvent(window, new Event("online"))
    expect(onRetry).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
  })

  it("prefers the offline notice over the error alert when both flags are true", () => {
    renderWithI18n(
      <StoryList
        stories={[]}
        loading={false}
        offline
        isError
        onRetry={vi.fn()}
        onOpenStory={vi.fn()}
      />
    )

    expect(screen.getByText("No connection")).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
  })

  it("suppresses the error alert and offline notice while loading with isError", () => {
    const { container } = renderWithI18n(
      <StoryList stories={[]} loading isError onRetry={vi.fn()} onOpenStory={vi.fn()} />
    )

    expect(container.querySelectorAll('[aria-busy="true"][aria-hidden="true"]')).toHaveLength(8)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument()
    expect(screen.queryByText("No connection")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
  })

  it("keeps cached stories visible without error or offline notices when isError is true", () => {
    renderWithI18n(
      <StoryList
        stories={sampleStories}
        loading={false}
        isError
        onRetry={vi.fn()}
        onOpenStory={vi.fn()}
      />
    )

    expect(screen.getByRole("list", { name: "Stories" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Story: Campus update" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument()
    expect(screen.queryByText("No connection")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("omits the error alert and offline notice in the default empty state", () => {
    renderWithI18n(<StoryList stories={[]} loading={false} onOpenStory={vi.fn()} />)

    expect(screen.getByRole("status")).toHaveTextContent("No stories to show yet")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument()
    expect(screen.queryByText("No connection")).not.toBeInTheDocument()
    expect(screen.queryByRole("list")).not.toBeInTheDocument()
  })
})
