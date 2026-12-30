import { StrictMode, Suspense, type ReactNode } from "react"
import { AxiosError, AxiosHeaders } from "axios"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { I18nextProvider } from "react-i18next"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enAuth from "@/i18n/locales/en/auth.json"
import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"

const mocks = vi.hoisted(() => ({
  searchStr: "?token=mailed-token",
  post: vi.fn(),
  navigate: vi.fn(),
  refreshUser: vi.fn(),
  endExpiredSession: vi.fn(),
  authUser: { id: "user-1", email: "old@example.test" } as { id: string; email: string } | null,
  authLoading: false,
}))

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    search,
    children,
  }: {
    to: string
    search?: Record<string, string>
    children?: ReactNode
  }) => {
    const query = search ? `?${new URLSearchParams(search).toString()}` : ""
    return <a href={`${to}${query}`}>{children}</a>
  },
  useNavigate: () => mocks.navigate,
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { hash: string; searchStr: string } }) => string
  }) => select({ location: { hash: "", searchStr: mocks.searchStr } }),
}))

vi.mock("@/api/client", () => ({ default: { post: mocks.post } }))

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: mocks.authUser,
    loading: mocks.authLoading,
    setUser: vi.fn(),
    endExpiredSession: mocks.endExpiredSession,
  }),
}))

vi.mock("@/pages/settings/hooks/useSessionProfileRefresh", () => ({
  useSessionProfileRefresh: () => mocks.refreshUser,
}))

import EmailConfirm from "../EmailConfirm"

function createHttpError(status: number, detail?: string): AxiosError {
  return new AxiosError("request failed", "ERR_BAD_RESPONSE", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: detail === undefined ? undefined : { detail },
  })
}

beforeEach(() => {
  acceptBrowserSessionGeneration()
  mocks.searchStr = "?token=mailed-token"
  mocks.authUser = { id: "user-1", email: "old@example.test" }
  mocks.authLoading = false
  mocks.post.mockReset().mockResolvedValue({ data: { email: "new@example.test" } })
  mocks.navigate.mockReset()
  mocks.refreshUser.mockReset().mockResolvedValue({ id: "user-1" })
  mocks.endExpiredSession.mockReset()
})

afterEach(() => {
  acceptBrowserSessionGeneration()
})

describe("EmailConfirm edge cases", () => {
  it("loads its translations, shows failure guidance, and retries after a session epoch update", async () => {
    const user = userEvent.setup()
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
        auth: enAuth,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    mocks.post.mockRejectedValueOnce(createHttpError(503)).mockResolvedValueOnce({
      data: { email: "updated@example.test" },
    })

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <EmailConfirm />
        </Suspense>
      </I18nextProvider>
    )

    const alert = await screen.findByRole("alert")
    expect(
      screen.getByRole("heading", { level: 1, name: enSettings.emailConfirm.title })
    ).toBeInTheDocument()
    expect(alert).toHaveTextContent(enSettings.emailConfirm.failed.title)
    expect(alert).toHaveTextContent(enSettings.emailConfirm.failed.body)

    const retryButton = screen.getByRole("button", { name: enCommon.statuses.tryAgain })

    await act(async () => {
      invalidateSessionEpoch()
    })

    await user.click(retryButton)

    expect(await screen.findByText(enSettings.emailConfirm.success.title)).toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent(
      "Your account now uses updated@example.test."
    )
    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(
      screen.queryByRole("link", { name: enSettings.emailConfirm.toSecurity })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: enAuth.actions.signIn })).toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  it("renders the Security settings link label when the confirmation link lacks a token", async () => {
    mocks.searchStr = ""
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
        auth: enAuth,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <EmailConfirm />
        </Suspense>
      </I18nextProvider>
    )

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent(enSettings.emailConfirm.rejected.title)
    expect(alert).toHaveTextContent(enSettings.emailConfirm.rejected.missing)
    expect(screen.getByRole("link", { name: enSettings.emailConfirm.toSecurity })).toHaveAttribute(
      "href",
      "/settings?tab=security"
    )
    expect(mocks.post).not.toHaveBeenCalled()
    expect(failedNamespaces).toEqual([])
  })
})

const renderPage = () => {
  const i18n = createLazyI18n(
    { settings: enSettings, common: enCommon, auth: enAuth },
    SUSPENDING_LAZY_I18N
  )
  const page = () => (
    <StrictMode>
      <I18nextProvider i18n={i18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <EmailConfirm />
        </Suspense>
      </I18nextProvider>
    </StrictMode>
  )
  const view = render(page())
  return { ...view, again: () => view.rerender(page()) }
}

const signedInUser = { id: "user-1", email: "old@example.test" }

describe("EmailConfirm and the signed-in account", () => {
  it.each(["ssr-stub", "-1"])(
    "holds the token while the user is the placeholder %s, then sends it once",
    async (placeholder) => {
      mocks.authUser = { id: placeholder, email: "" }
      const view = renderPage()

      expect(await screen.findByRole("status")).toHaveTextContent(
        enSettings.emailConfirm.confirming
      )
      expect(mocks.post).not.toHaveBeenCalled()
      // Out of the address bar at once, and never in an address afterwards.
      expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({ hash: "" }))
      expect(JSON.stringify(mocks.navigate.mock.calls)).not.toContain("mailed-token")

      mocks.authUser = signedInUser
      view.again()

      expect(await screen.findByText(enSettings.emailConfirm.success.title)).toBeInTheDocument()
      expect(mocks.post).toHaveBeenCalledExactlyOnceWith("/users/me/email/confirm", {
        token: "mailed-token",
      })
    }
  )

  it("shows the outcome when the account is already confirmed at mount", async () => {
    renderPage()

    expect(await screen.findByText(enSettings.emailConfirm.success.title)).toBeInTheDocument()
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })

  it("keeps the token for the sign-in that follows when the server answers 401", async () => {
    mocks.post.mockRejectedValueOnce(createHttpError(401))
    const view = renderPage()
    await waitFor(() => expect(mocks.endExpiredSession).toHaveBeenCalledOnce())

    mocks.authUser = null
    view.again()

    expect(mocks.navigate).toHaveBeenLastCalledWith({
      to: "/login",
      search: { redirect: "/settings/email-confirm" },
      replace: true,
    })
    view.unmount()

    // Sign-in returns to the bare address.
    mocks.searchStr = ""
    mocks.authUser = signedInUser
    renderPage()

    expect(await screen.findByText(enSettings.emailConfirm.success.title)).toBeInTheDocument()
    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(mocks.post).toHaveBeenLastCalledWith("/users/me/email/confirm", {
      token: "mailed-token",
    })
  })
})
