/**
 * The campus data is a chunk of its own. When it cannot be fetched, the dialog
 * says that something was not searched instead of claiming that nothing matched.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { SearchDialog } from "@/components/search/SearchDialog"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@/api/client", () => ({
  default: { get: () => Promise.resolve({ data: { query: "zzzz", results: {} } }) },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
}))

const logged = vi.hoisted(() => vi.fn())
vi.mock("@/app/logger", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logError: logged,
}))

vi.mock("@/components/search/campusEntries", () => {
  throw new Error("chunk not found")
})

describe("search dialog: campus data that cannot be fetched", () => {
  it("reports it, offers to try again and keeps the other sources", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SearchDialog />
      </QueryClientProvider>
    )
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })
    const input = screen.getByRole("textbox")
    fireEvent.change(input, { target: { value: "zzzz" } })

    expect(await screen.findByRole("alert")).toHaveTextContent("An error occurred")
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(logged).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(logged).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole("alert")).toBeInTheDocument()

    fireEvent.change(input, { target: { value: "password" } })
    expect(await screen.findByRole("button", { name: /^Password/u })).toBeInTheDocument()
    // The new search asked for the chunk again: wait for that answer too.
    expect(await screen.findByRole("alert")).toBeInTheDocument()
  })
})
