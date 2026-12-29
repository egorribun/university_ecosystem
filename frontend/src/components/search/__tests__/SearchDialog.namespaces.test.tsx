/**
 * The dialog loads the translations of what it names itself: the fallback title
 * of a chat must not depend on what another source happened to load.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SearchDialog } from "@/components/search/SearchDialog"
import commonEn from "@/i18n/locales/en/common.json"
import messengerEn from "@/i18n/locales/en/messenger.json"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@/components/search/useLocalSearch", () => ({
  useLocalSearch: () => ({
    groups: [],
    isPending: false,
    isPaused: false,
    isError: false,
    retry: () => {},
  }),
}))
vi.mock("@/api/client", () => ({
  default: {
    get: () =>
      Promise.resolve({
        data: {
          query: "ann",
          results: {
            chats: [
              {
                id: "c1",
                type: "chats",
                title: "",
                summary: "Ann",
                url: "/messenger?chat=c1",
                score: 1,
              },
            ],
          },
        },
      }),
  },
}))

const initialAuthState = useAuthStore.getInitialState()

afterEach(() => {
  cleanup()
  useAuthStore.setState(initialAuthState, true)
})

describe("search dialog translations", () => {
  it("names a group chat without a title in the reader's language", async () => {
    useAuthStore.setState({ user: testUser, loading: false })
    const i18n = createLazyI18n(
      { common: commonEn, messenger: messengerEn },
      { loading: "microtask" }
    )
    render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={new QueryClient()}>
          <SearchDialog />
        </QueryClientProvider>
      </I18nextProvider>
    )
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "ann" } })

    expect(await screen.findByRole("button", { name: /^Group chat/u })).toBeInTheDocument()
  })
})
