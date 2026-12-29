import { AxiosError } from "axios"
import type { ReactNode } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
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

const rejection = (status: number) => {
  const error = new AxiosError("request failed")
  error.response = { status, data: undefined } as AxiosError["response"]
  return error
}

async function consumeHeldValue() {
  mocks.hash = ""
  mocks.searchStr = ""
  mocks.auth = { user: { id: "user-1" }, loading: false }
  mocks.isCurrent.mockReturnValue(true)
  mocks.post.mockResolvedValueOnce({ data: { email: "cleared@example.test" } })
  const cleanupView = render(<EmailConfirm />)
  await screen.findByText("settings:emailConfirm.success.title")
  cleanupView.unmount()
}

describe("EmailConfirm contracts", () => {
  beforeEach(() => {
    mocks.hash = "token=first-link"
    mocks.searchStr = ""
    mocks.auth = { user: { id: "user-1" }, loading: false }
    mocks.post.mockReset().mockResolvedValue({ data: { email: "new@example.test" } })
    mocks.navigate.mockReset()
    mocks.refreshUser.mockReset().mockResolvedValue({ id: "user-1" })
    mocks.isCurrent.mockReset().mockReturnValue(true)
    mocks.captureOperation.mockReset().mockReturnValue(mocks.isCurrent)
    mocks.endExpiredSession.mockReset()
  })

  it("keeps the mailed value across sign-in when 401 arrives after session ownership changed", async () => {
    let failFirst!: (reason: unknown) => void
    mocks.post.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failFirst = reject
      })
    )
    const view = render(<EmailConfirm />)
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))

    mocks.isCurrent.mockReturnValue(false)
    await act(async () => {
      failFirst(rejection(401))
      await Promise.resolve()
    })

    expect(mocks.endExpiredSession).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    mocks.hash = ""
    mocks.auth = { user: null, loading: false }
    view.rerender(<EmailConfirm />)
    expect(mocks.navigate).toHaveBeenLastCalledWith({
      to: "/login",
      search: { redirect: "/settings/email-confirm" },
      replace: true,
    })
    view.unmount()

    await consumeHeldValue()
  })

  it("ignores a stale 401 after a newer link has already replaced and confirmed it", async () => {
    let failFirst!: (reason: unknown) => void
    mocks.post
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          failFirst = reject
        })
      )
      .mockResolvedValueOnce({ data: { email: "newer@example.test" } })
    const view = render(<EmailConfirm />)
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))

    mocks.hash = "token=second-link"
    view.rerender(<EmailConfirm />)
    await screen.findByText("settings:emailConfirm.success.title")

    await act(async () => {
      failFirst(rejection(401))
      await Promise.resolve()
    })

    expect(mocks.endExpiredSession).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    mocks.hash = ""
    mocks.auth = { user: null, loading: false }
    view.rerender(<EmailConfirm />)
    expect(mocks.navigate).toHaveBeenLastCalledWith({
      to: "/login",
      search: {},
      replace: true,
    })
  })

  it("does not show the failure alert when a 401 ends the active session", async () => {
    mocks.post.mockRejectedValueOnce(rejection(401))
    const view = render(<EmailConfirm />)

    await waitFor(() => expect(mocks.endExpiredSession).toHaveBeenCalledOnce())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("settings:emailConfirm.confirming")
    view.unmount()

    await consumeHeldValue()
  })

  it("keeps the link and ends the session when a 403 says the session is revoked", async () => {
    const revoked = rejection(403)
    revoked.response!.data = { type: "https://api.university.edu/probs/session-revoked" }
    mocks.post.mockRejectedValueOnce(revoked)
    const view = render(<EmailConfirm />)

    await waitFor(() => expect(mocks.endExpiredSession).toHaveBeenCalledOnce())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    view.unmount()

    await consumeHeldValue()
    expect(mocks.post).toHaveBeenLastCalledWith(expect.any(String), { token: "first-link" })
  })

  it("does not sign anybody out on an ordinary 403", async () => {
    mocks.post.mockRejectedValueOnce(rejection(403))
    render(<EmailConfirm />)

    expect(await screen.findByRole("alert")).toBeInTheDocument()
    expect(mocks.endExpiredSession).not.toHaveBeenCalled()
  })
})
