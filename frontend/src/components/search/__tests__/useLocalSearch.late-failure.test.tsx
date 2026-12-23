/**
 * The campus data is a chunk of its own. A load that fails after its search was
 * left says nothing about the next search, even one for the same text.
 */
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { useLocalSearch } from "@/components/search/useLocalSearch"

/** The first load of the chunk stays on its way until the test fails it. */
const chunk = vi.hoisted(() => {
  let fail = () => {}
  const first = new Promise<void>((_resolve, reject) => {
    fail = () => reject(new Error("connection lost"))
  })
  return { first, fail: () => fail(), loads: 0 }
})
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
  chunk.loads += 1
  if (chunk.loads === 1) await chunk.first
  return await importOriginal()
})

describe("useLocalSearch: a load of the campus data that fails late", () => {
  it("is logged and leaves the same search, opened again, to load for itself", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = renderHook(({ open }) => useLocalSearch(open, "гук"), {
      initialProps: { open: true },
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    })
    await waitFor(() => expect(chunk.loads).toBe(1))

    view.rerender({ open: false })
    await act(async () => {
      chunk.fail()
      await vi.dynamicImportSettled()
    })
    expect(logged).toHaveBeenCalledTimes(1)

    view.rerender({ open: true })

    await waitFor(() =>
      expect(view.result.current.groups.map((group) => group.id)).toContain("campus")
    )
    expect(view.result.current.isError).toBe(false)
    expect(view.result.current.isPending).toBe(false)
    expect(logged).toHaveBeenCalledTimes(1)
  })
})
