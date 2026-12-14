import { AxiosError } from "axios"
import type { ReactNode } from "react"
import { StrictMode } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  searchStr: "?token=mailed-token",
  post: vi.fn(),
  navigate: vi.fn(),
  refreshUser: vi.fn(),
  isCurrent: vi.fn(() => true),
  captureOperation: vi.fn(),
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
    select({ location: { searchStr: mocks.searchStr } }),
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
  mocks.searchStr = "?token=mailed-token"
  mocks.post.mockReset().mockResolvedValue({ data: { email: "new@example.test" } })
  mocks.navigate.mockReset()
  mocks.refreshUser.mockReset().mockResolvedValue({ id: "user-1" })
  mocks.isCurrent.mockReset().mockReturnValue(true)
  mocks.captureOperation.mockReset().mockReturnValue(mocks.isCurrent)
})

describe("EmailConfirm", () => {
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
    expect(screen.getByRole("link")).toHaveAttribute("href", "/settings?tab=security")
  })

  it("removes the token from the address bar so it stays out of history", async () => {
    render(<EmailConfirm />)

    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
      to: ".",
      search: {},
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
    mocks.searchStr = "?token=a-b_C9"
    render(<EmailConfirm />)

    await screen.findByText("settings:emailConfirm.success.title")
    expect(mocks.post).toHaveBeenCalledWith("/users/me/email/confirm", { token: "a-b_C9" })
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
      mocks.searchStr = searchStr
      render(<EmailConfirm />)

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "settings:emailConfirm.rejected.title"
      )
      expect(screen.getByRole("alert")).toHaveTextContent("settings:emailConfirm.rejected.missing")
      expect(screen.getByRole("alert")).toHaveTextContent("settings:emailConfirm.rejected.hint")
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

    expect(mocks.post).not.toHaveBeenCalled()
  })
})
