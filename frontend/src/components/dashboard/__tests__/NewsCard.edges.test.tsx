import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enDashboard from "@/i18n/locales/en/dashboard.json"

const { dashboardNewsMock } = vi.hoisted(() => ({
  dashboardNewsMock: vi.fn(),
}))

vi.mock("@/hooks/useDashboardNews", () => ({
  useDashboardNews: dashboardNewsMock,
  prefetchDashboardNews: vi.fn(),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: "en" }),
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({
    children,
    to,
    ...props
  }: { children?: ReactNode; to?: string } & Record<string, unknown>) => (
    <a href={to ?? "/news"} {...props}>
      {children}
    </a>
  ),
}))

import { NewsCard } from "../NewsCard"

async function renderNewsCard() {
  const i18n = createInstance()
  await i18n.init({
    lng: "en",
    fallbackLng: "en",
    resources: {
      en: { dashboard: enDashboard, common: enCommon },
    },
    interpolation: { escapeValue: false },
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <NewsCard locale="en-US" />
      </QueryClientProvider>
    </I18nextProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("dashboard NewsCard offline edges", () => {
  it("shows the offline fallback without marking the card busy and retries when a pending request has no news", async () => {
    const user = userEvent.setup()
    const refetch = vi.fn().mockResolvedValue(undefined)
    dashboardNewsMock.mockReturnValue({
      data: [],
      isPending: true,
      isLoading: true,
      isFetching: true,
      isError: false,
      refetch,
    })

    await renderNewsCard()

    expect(screen.getByText("No connection")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "News" }).closest("[aria-busy]")).toHaveAttribute(
      "aria-busy",
      "false"
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("No news to share yet")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Try again" }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it("shows the offline fallback instead of an error alert when offline after a failed fetch with no news", async () => {
    const user = userEvent.setup()
    const refetch = vi.fn().mockResolvedValue(undefined)
    dashboardNewsMock.mockReturnValue({
      data: [],
      isPending: false,
      isLoading: false,
      isFetching: false,
      isError: true,
      refetch,
    })

    await renderNewsCard()

    expect(screen.getByText("No connection")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "News" }).closest("[aria-busy]")).toHaveAttribute(
      "aria-busy",
      "false"
    )
    expect(screen.queryByText("No news to share yet")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Try again" }))
    expect(refetch).toHaveBeenCalledOnce()
  })
})
