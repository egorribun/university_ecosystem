/**
 * The campus data is a chunk of its own. A load that failed is asked for again
 * by the next search, and never over and over by the same one.
 */
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import api, { fetchAnonymousGroupSchedule } from "@/api/client"
import { useLocalSearch } from "@/components/search/useLocalSearch"

const chunk = vi.hoisted(() => ({ reachable: false }))
const logged = vi.hoisted(() => vi.fn())

vi.mock("@/api/client", () => ({
  default: { get: vi.fn() },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
}))
vi.mock("@/app/logger", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logError: logged,
}))
vi.mock("@/components/search/campusEntries", async (importOriginal) => {
  if (!chunk.reachable) throw new Error("chunk not found")
  return await importOriginal()
})

const settle = () => act(() => vi.dynamicImportSettled())

describe("useLocalSearch: a failed load of the campus data", () => {
  it("is tried again by the next search, once for each, until it arrives", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = renderHook(({ query }) => useLocalSearch(true, query), {
      initialProps: { query: "гук" },
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    })
    const failed = async (attempts: number) => {
      await waitFor(() => expect(view.result.current.isError).toBe(true))
      await settle()
      await settle()
      expect(logged).toHaveBeenCalledTimes(attempts)
      expect(view.result.current.isError).toBe(true)
      expect(view.result.current.isPending).toBe(false)
    }

    // The campus data is still on its way.
    expect(view.result.current.isPending).toBe(true)
    await failed(1)
    view.rerender({ query: "гук" })
    await failed(1)

    view.rerender({ query: "гук-" })
    await waitFor(() => expect(logged).toHaveBeenCalledTimes(2))
    await failed(2)

    act(() => view.result.current.retry())
    await waitFor(() => expect(logged).toHaveBeenCalledTimes(3))
    await failed(3)
    // Retrying the campus data does not ask again for a schedule that did not fail.
    expect(api.get).not.toHaveBeenCalled()
    expect(fetchAnonymousGroupSchedule).not.toHaveBeenCalled()

    chunk.reachable = true
    view.rerender({ query: "гук-101" })
    await waitFor(() =>
      expect(view.result.current.groups.map((group) => group.id)).toContain("campus")
    )
    expect(view.result.current.isError).toBe(false)
    expect(logged).toHaveBeenCalledTimes(3)
  })
})
