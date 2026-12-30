/**
 * The campus data is a chunk of its own. When it cannot be fetched, the dialog
 * says that something was not searched instead of claiming that nothing matched.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SearchDialog } from "@/components/search/SearchDialog"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

type CampusEntriesModule = typeof import("@/components/search/campusEntries")

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))

const apiGet = vi.hoisted(() =>
  vi.fn(() => Promise.resolve({ data: { query: "zzzz", results: {} } }))
)
const failCampus = vi.hoisted(() => ({ current: true }))

vi.mock("@/api/client", () => ({
  default: { get: apiGet },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
}))

const logged = vi.hoisted(() => vi.fn())
vi.mock("@/app/logger", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logError: logged,
}))

vi.mock("@/components/search/campusEntries", async (importOriginal) => {
  if (failCampus.current) throw new Error("chunk not found")
  return await importOriginal<CampusEntriesModule>()
})

const initialAuthState = useAuthStore.getState()

describe("search dialog: campus data that cannot be fetched", () => {
  beforeEach(() => {
    failCampus.current = true
    apiGet.mockClear()
    apiGet.mockImplementation(() => Promise.resolve({ data: { query: "zzzz", results: {} } }))
    logged.mockClear()
    act(() => {
      useAuthStore.setState(initialAuthState, true)
    })
  })

  afterEach(() => {
    act(() => {
      useAuthStore.setState(initialAuthState, true)
    })
    failCampus.current = true
  })

  it("reports it, offers to try again and keeps the other sources", async () => {
    useAuthStore.setState({
      user: { id: "user-1", role: "student" } as UserState,
      loading: false,
    })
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

  it("does not request /search when retrying a failed campus load while signed out", async () => {
    useAuthStore.setState({ user: null, loading: false })
    failCampus.current = true
    apiGet.mockRejectedValue(
      Object.assign(new Error("Unauthorized"), { response: { status: 401 } })
    )

    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <SearchDialog />
      </QueryClientProvider>
    )
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })
    const input = screen.getByRole("textbox")
    fireEvent.change(input, { target: { value: "zzzz" } })

    expect(await screen.findByRole("alert")).toHaveTextContent("An error occurred")
    expect(apiGet).not.toHaveBeenCalledWith("/search", expect.anything())

    failCampus.current = false
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
    expect(apiGet).not.toHaveBeenCalledWith("/search", expect.anything())
  })
})
