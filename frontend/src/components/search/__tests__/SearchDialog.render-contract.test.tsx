import { fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}))

const apiGetMock = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({ default: { get: apiGetMock } }))

// The campus data is a chunk of its own. It is loaded with this file, so that no
// assertion races the first import of it on a busy machine.
import "@/components/search/campusEntries"
import { SearchDialog } from "@/components/search/SearchDialog"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const TEST_USER: User = {
  id: "user-1",
  email: "student@university.edu",
  full_name: "Test Student",
  is_active: true,
  role: "student",
}

const clients: QueryClient[] = []

function renderSearchDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  return render(
    <I18nextProvider i18n={createLazyI18n({ en: { common: enCommon } })}>
      <QueryClientProvider client={client}>
        <SearchDialog />
      </QueryClientProvider>
    </I18nextProvider>
  )
}

function openSearch() {
  fireEvent.keyDown(document, { key: "k", ctrlKey: true })
  return screen.getByRole("textbox")
}

beforeEach(() => {
  useAuthStore.setState({ user: TEST_USER, loading: false })
  apiGetMock.mockReset().mockResolvedValue({ data: { query: "nothing", results: {} } })
  localStorage.clear()
})

afterEach(() => {
  for (const client of clients.splice(0)) client.clear()
  localStorage.clear()
})

describe("SearchDialog render contract", () => {
  it("never shows a recent-searches section while opening with nothing stored", () => {
    renderSearchDialog()
    const observer = new MutationObserver(() => undefined)
    observer.observe(document.body, { childList: true, subtree: true })

    try {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true })
      const touched = observer
        .takeRecords()
        .flatMap((record) => [...record.addedNodes, ...record.removedNodes])

      expect(touched.length).toBeGreaterThan(0)
      expect(touched.some((node) => node.textContent?.includes(enCommon.search.recent))).toBe(false)
    } finally {
      observer.disconnect()
    }
    expect(screen.queryByText(enCommon.search.recent)).not.toBeInTheDocument()
  })

  it("shows the no-results message without the search hint when nothing matches", async () => {
    renderSearchDialog()
    fireEvent.change(openSearch(), { target: { value: "nothing" } })

    expect(await screen.findByText(enCommon.search.noResults)).toBeInTheDocument()
    expect(screen.queryByText(enCommon.search.hint)).not.toBeInTheDocument()
  })
})
