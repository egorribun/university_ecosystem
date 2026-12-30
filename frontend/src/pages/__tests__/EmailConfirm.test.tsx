import { AxiosError } from "axios"
import type { ReactNode } from "react"
import { StrictMode } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  hash: "",
  searchStr: "",
  auth: { user: { id: "user-1" } as { id: string } | null, loading: false },
  post: vi.fn(),
  navigate: vi.fn(),
  refreshUser: vi.fn(),
  isCurrent: vi.fn(() => true),
  captureOperation: vi.fn(),
  endExpiredSession: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { email?: string }) =>
      options?.email === undefined ? key : `${key}:${options.email}`,
  }),
}))
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, search, children, className }: Record<string, unknown>) => (
    <a
      href={`${String(to)}?${new URLSearchParams(search as Record<string, string>)}`}
      className={String(className)}
    >
      {children as ReactNode}
    </a>
  ),
  useNavigate: () => mocks.navigate,
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { hash: mocks.hash, searchStr: mocks.searchStr } }),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ ...mocks.auth, endExpiredSession: mocks.endExpiredSession }),
}))
vi.mock("@/api/client", () => ({ default: { post: mocks.post } }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))
vi.mock("@/hooks/useProfileSessionGuard", () => ({
  useProfileSessionGuard: () => mocks.captureOperation,
}))
vi.mock("@/pages/settings/hooks/useSessionProfileRefresh", () => ({
  useSessionProfileRefresh: () => mocks.refreshUser,
}))

import EmailConfirm from "../EmailConfirm"

const rejection = (status: number, detail?: string) => {
  const error = new AxiosError("request failed")
  error.response = {
    status,
    data: detail === undefined ? undefined : { detail },
  } as AxiosError["response"]
  return error
}

beforeEach(() => {
  mocks.hash = "token=mailed-token"
  mocks.searchStr = ""
  mocks.auth = { user: { id: "user-1" }, loading: false }
  mocks.post.mockReset().mockResolvedValue({ data: { email: "new@example.test" } })
  mocks.navigate.mockReset()
  mocks.refreshUser.mockReset().mockResolvedValue({ id: "user-1" })
  mocks.isCurrent.mockReset().mockReturnValue(true)
  mocks.captureOperation.mockReset().mockReturnValue(mocks.isCurrent)
  mocks.endExpiredSession.mockReset()
})

describe("EmailConfirm", () => {
  it("offers to sign in after the change, which ends the session the server has ended", async () => {
    render(<EmailConfirm />)

    fireEvent.click(await screen.findByRole("button", { name: "auth:actions.signIn" }))

    expect(mocks.endExpiredSession).toHaveBeenCalledOnce()
  })

  it("confirms the mailed token once and shows the new address", async () => {
    render(<EmailConfirm />)

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "settings:emailConfirm.title"
    )
    expect(screen.getByRole("status")).toHaveTextContent("settings:emailConfirm.confirming")

    expect(await screen.findByText("settings:emailConfirm.success.title")).toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent(
      "settings:emailConfirm.success.body:new@example.test"
    )
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith("/users/me/email/confirm", {
      token: "mailed-token",
    })
    await waitFor(() => expect(mocks.refreshUser).toHaveBeenCalledWith(mocks.isCurrent))
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "auth:actions.signIn" })).toBeInTheDocument()
  })

  it("removes the token from the address bar so it stays out of history", async () => {
    render(<EmailConfirm />)

    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
      to: ".",
      search: {},
      hash: "",
      replace: true,
      viewTransition: false,
    })
    await screen.findByText("settings:emailConfirm.success.title")
  })

  it("never spends the single-use token twice, even when effects run again", async () => {
    render(
      <StrictMode>
        <EmailConfirm />
      </StrictMode>
    )

    await screen.findByText("settings:emailConfirm.success.title")
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
  })

  it("reads the token exactly as mailed, including URL-safe characters", async () => {
    mocks.hash = "token=a-b_C9"
    render(<EmailConfirm />)

    await screen.findByText("settings:emailConfirm.success.title")
    expect(mocks.post).toHaveBeenCalledWith("/users/me/email/confirm", { token: "a-b_C9" })
  })

  it("still accepts the query form of a link mailed earlier", async () => {
    mocks.hash = ""
    mocks.searchStr = "?token=earlier-mail"
    render(<EmailConfirm />)

    await screen.findByText("settings:emailConfirm.success.title")
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith("/users/me/email/confirm", {
      token: "earlier-mail",
    })
  })

  it("waits for the session before it spends the token", async () => {
    mocks.auth = { user: null, loading: true }
    const view = render(<EmailConfirm />)

    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: ".", hash: "" })
    )

    mocks.hash = ""
    mocks.auth = { user: { id: "user-1" }, loading: false }
    view.rerender(<EmailConfirm />)

    await screen.findByText("settings:emailConfirm.success.title")
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith("/users/me/email/confirm", {
      token: "mailed-token",
    })
  })

  it("carries the token through sign-in in memory, never in an address", async () => {
    mocks.auth = { user: null, loading: false }
    const signedOut = render(<EmailConfirm />)

    expect(mocks.navigate).toHaveBeenLastCalledWith({
      to: "/login",
      search: { redirect: "/settings/email-confirm" },
      replace: true,
    })
    expect(JSON.stringify(mocks.navigate.mock.calls)).not.toContain("mailed-token")
    expect(mocks.post).not.toHaveBeenCalled()
    signedOut.unmount()

    // Sign-in returns to the bare address.
    mocks.hash = ""
    mocks.auth = { user: { id: "user-1" }, loading: false }
    const signedIn = render(<EmailConfirm />)

    await screen.findByText("settings:emailConfirm.success.title")
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith("/users/me/email/confirm", {
      token: "mailed-token",
    })
    signedIn.unmount()

    // The spent token is gone, and a later sign-out starts afresh.
    render(<EmailConfirm />)
    expect(screen.getByRole("alert")).toHaveTextContent("settings:emailConfirm.rejected.missing")
    mocks.auth = { user: null, loading: false }
    render(<EmailConfirm />)
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: "/login", search: {}, replace: true })
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })

  it("uses a second link that reaches the open page, and takes it out of the address", async () => {
    const view = render(<EmailConfirm />)
    await screen.findByText("settings:emailConfirm.success.title")
    mocks.hash = ""
    view.rerender(<EmailConfirm />)
    expect(mocks.navigate).toHaveBeenCalledTimes(1)

    mocks.post.mockRejectedValueOnce(rejection(400, "second link rejected"))
    mocks.hash = "token=second"
    view.rerender(<EmailConfirm />)

    expect(await screen.findByRole("alert")).toHaveTextContent("second link rejected")
    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(mocks.post).toHaveBeenLastCalledWith("/users/me/email/confirm", { token: "second" })
    expect(mocks.navigate).toHaveBeenCalledTimes(2)
    expect(mocks.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ hash: "" }))

    // The same link pasted again leaves the address too, and is not spent twice.
    mocks.hash = ""
    view.rerender(<EmailConfirm />)
    mocks.hash = "token=second"
    view.rerender(<EmailConfirm />)
    expect(mocks.navigate).toHaveBeenCalledTimes(3)
    expect(mocks.post).toHaveBeenCalledTimes(2)

    // Nothing spent is held for a later sign-in.
    mocks.hash = ""
    mocks.auth = { user: null, loading: false }
    view.rerender(<EmailConfirm />)
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: "/login", search: {}, replace: true })
  })

  it("lets only the newest link decide what the page shows", async () => {
    let finishFirst!: (value: unknown) => void
    let failFirst!: (reason: unknown) => void
    mocks.post
      .mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
      .mockReturnValueOnce(new Promise((_resolve, reject) => (failFirst = reject)))
      .mockReturnValueOnce(new Promise(() => {}))
    const view = render(<EmailConfirm />)
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))
    mocks.hash = "token=second"
    view.rerender(<EmailConfirm />)
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2))
    mocks.hash = "token=third"
    view.rerender(<EmailConfirm />)
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(3))

    await act(async () => {
      finishFirst({ data: { email: "old@example.test" } })
      failFirst(rejection(400, "stale"))
    })

    expect(screen.getByRole("status")).toHaveTextContent("settings:emailConfirm.confirming")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(mocks.refreshUser).not.toHaveBeenCalled()
  })

  it("confirms without naming an address when the response carries none", async () => {
    mocks.post.mockResolvedValue({ data: {} })
    render(<EmailConfirm />)

    expect(await screen.findByText("settings:emailConfirm.success.title")).toBeInTheDocument()
    expect(screen.getByRole("status")).not.toHaveTextContent("settings:emailConfirm.success.body")
  })

  it("keeps the success message when the profile refresh fails", async () => {
    mocks.refreshUser.mockRejectedValue(new Error("offline"))
    render(<EmailConfirm />)

    expect(await screen.findByText("settings:emailConfirm.success.title")).toBeInTheDocument()
    await waitFor(() => expect(mocks.refreshUser).toHaveBeenCalled())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it.each(["", "?", "?token=", "?token=%20%20", "?other=1"])(
    "reports a link without a token (%j) and sends nothing",
    async (searchStr) => {
      mocks.hash = ""
      mocks.searchStr = searchStr
      render(<EmailConfirm />)

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "settings:emailConfirm.rejected.title"
      )
      expect(screen.getByRole("alert")).toHaveTextContent("settings:emailConfirm.rejected.missing")
      expect(screen.getByRole("alert")).not.toHaveTextContent("settings:emailConfirm.rejected.hint")
      expect(mocks.post).not.toHaveBeenCalled()
      expect(screen.getByRole("link")).toHaveAttribute("href", "/settings?tab=security")
    }
  )

  it("shows the server's reason when the link is invalid, expired or conflicting", async () => {
    mocks.post.mockRejectedValue(
      rejection(400, "The email confirmation link is invalid or has expired")
    )
    render(<EmailConfirm />)

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("settings:emailConfirm.rejected.title")
    expect(alert).toHaveTextContent("The email confirmation link is invalid or has expired")
    expect(alert).toHaveTextContent("settings:emailConfirm.rejected.hint")
    expect(mocks.refreshUser).not.toHaveBeenCalled()
  })

  it("offers a retry after a failure that is not a rejected link", async () => {
    mocks.post.mockRejectedValueOnce(rejection(503)).mockResolvedValueOnce({
      data: { email: "new@example.test" },
    })
    render(<EmailConfirm />)

    expect(await screen.findByRole("alert")).toHaveTextContent("settings:emailConfirm.failed.title")
    fireEvent.click(screen.getByRole("button", { name: "common:statuses.tryAgain" }))

    expect(await screen.findByText("settings:emailConfirm.success.title")).toBeInTheDocument()
    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(mocks.post).toHaveBeenLastCalledWith("/users/me/email/confirm", {
      token: "mailed-token",
    })
  })

  it("drops the outcome when the session changed while the request was in flight", async () => {
    let finish!: (value: unknown) => void
    mocks.post.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    render(<EmailConfirm />)
    await waitFor(() => expect(mocks.post).toHaveBeenCalled())

    mocks.isCurrent.mockReturnValue(false)
    finish({ data: { email: "new@example.test" } })

    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))
    expect(screen.getByRole("status")).toHaveTextContent("settings:emailConfirm.confirming")
    expect(screen.queryByText("settings:emailConfirm.success.title")).not.toBeInTheDocument()
    expect(mocks.refreshUser).not.toHaveBeenCalled()
  })

  it("drops a failure that arrives after the session changed", async () => {
    let fail!: (reason: unknown) => void
    mocks.post.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)))
    render(<EmailConfirm />)
    await waitFor(() => expect(mocks.post).toHaveBeenCalled())

    mocks.isCurrent.mockReturnValue(false)
    fail(rejection(400, "stale"))

    await waitFor(() => expect(mocks.isCurrent).toHaveBeenCalled())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("does not start when the session is not current at mount", async () => {
    mocks.isCurrent.mockReturnValue(false)
    render(<EmailConfirm />)
    // The page sends after its effects have settled.
    await act(async () => {})

    expect(mocks.captureOperation).toHaveBeenCalled()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("does not offer a direct settings link on confirmation success because all sessions were revoked", async () => {
    render(<EmailConfirm />)

    expect(await screen.findByText("settings:emailConfirm.success.title")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "auth:actions.signIn" })).toBeInTheDocument()
    expect(
      screen.queryByRole("link", { name: "settings:emailConfirm.toSecurity" })
    ).not.toBeInTheDocument()
  })
})
