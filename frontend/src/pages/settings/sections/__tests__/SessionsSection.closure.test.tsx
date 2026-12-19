import { fireEvent, render, screen } from "@testing-library/react"
import { forwardRef, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ActiveSessionOut } from "@/api/generated"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { value?: string }) =>
      options?.value ? `${key}:${options.value}` : key,
  }),
}))

vi.mock("@/components/settings", () => ({
  Button: forwardRef<
    HTMLButtonElement,
    {
      children?: ReactNode
      onClick?: () => void
      disabled?: boolean
      leadingIcon?: ReactNode
      startIcon?: ReactNode
      color?: string
      variant?: string
      "data-testid"?: string
    }
  >(function MockButton(
    {
      children,
      onClick,
      disabled,
      leadingIcon,
      startIcon: _startIcon,
      color: _color,
      variant: _variant,
      ...props
    },
    ref
  ) {
    return (
      <button ref={ref} type="button" onClick={onClick} disabled={disabled} {...props}>
        {leadingIcon}
        {children}
      </button>
    )
  }),
  Chip: ({ label, ...props }: { label: string; [key: string]: unknown }) => (
    <span {...props}>{label}</span>
  ),
  Alert: ({ children }: { children?: ReactNode }) => <div role="alert">{children}</div>,
  CircularProgress: ({ size }: { size?: number }) => (
    <span data-testid={`progress-${size ?? "default"}`} />
  ),
  SectionSubtitle: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SectionCard: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
  SectionTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  SessionItem: ({
    children,
    revoked,
    ...props
  }: {
    children?: ReactNode
    revoked?: boolean
    [key: string]: unknown
  }) => (
    <article data-revoked-prop={String(Boolean(revoked))} {...props}>
      {children}
    </article>
  ),
}))

import { SessionsSection } from "../SessionsSection"

const baseProps = {
  setSnackbar: vi.fn(),
  sessions: [],
  sortedSessions: [],
  sessionsFetching: false,
  sessionsErrorMessage: null,
  revokeAllPending: false,
  revokeSessionPending: false,
  identityPending: false,
  onRevokeSession: vi.fn(async () => undefined),
  onRevokeAllSessions: vi.fn(async () => undefined),
  formatSessionTimestamp: (value: string) => `formatted:${value}`,
}

const session = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "session-1",
    user_agent: "Firefox",
    ip_address: "127.0.0.1",
    created_at: "2026-01-01T00:00:00Z",
    last_seen_at: "2026-01-02T00:00:00Z",
    revoked_at: null,
    is_current: false,
    ...overrides,
  }) as unknown as ActiveSessionOut

afterEach(() => {
  vi.clearAllMocks()
})

describe("SessionsSection closure paths", () => {
  it("renders loading, error, and empty states", () => {
    const { rerender } = render(
      <SessionsSection {...baseProps} sessionsFetching revokeAllPending />
    )
    expect(screen.getByText("settings:sessions.loading")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "settings:sessions.revokeAll" })).toBeDisabled()

    rerender(<SessionsSection {...baseProps} sessionsErrorMessage="Session service failed" />)
    expect(screen.getByRole("alert")).toHaveTextContent("Session service failed")

    rerender(<SessionsSection {...baseProps} />)
    expect(screen.getByText("settings:sessions.empty")).toBeInTheDocument()
  })

  it("renders current, revoked, and active sessions with their action branches", () => {
    const onRevokeSession = vi.fn(async () => undefined)
    const onRevokeAllSessions = vi.fn(async () => undefined)
    const sessions = [
      session({ id: "current", is_current: true, user_agent: "Chrome" }),
      session({
        id: "revoked",
        user_agent: null,
        ip_address: null,
        last_seen_at: null,
        revoked_at: "2026-02-01T00:00:00Z",
      }),
      session({ id: "active", last_seen_at: null }),
    ]

    render(
      <SessionsSection
        {...baseProps}
        sessions={sessions}
        sortedSessions={sessions}
        onRevokeSession={onRevokeSession}
        onRevokeAllSessions={onRevokeAllSessions}
      />
    )

    expect(screen.getByTestId("session-status-current")).toHaveTextContent(
      "settings:sessions.status.current"
    )
    expect(screen.getByTestId("session-status-revoked")).toHaveTextContent(
      "settings:sessions.status.revoked"
    )
    expect(screen.getByTestId("session-status-active")).toHaveTextContent(
      "settings:sessions.status.active"
    )
    // The revoked label keeps full-strength text for 4.5:1 contrast.
    expect(screen.getByTestId("session-status-revoked")).toHaveAttribute("class", "font-semibold")
    // A user agent may break anywhere, so one long token cannot widen the card.
    expect(screen.getByText("Chrome")).toHaveClass("wrap-anywhere")
    // Each session is titled by its device, one level below the card's h2
    // (a styled paragraph would be axe's p-as-heading).
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)
    ).toEqual(["Chrome", "settings:sessions.unknownDevice", "Firefox"])
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("settings:sessions.title")
    expect(screen.getByText("settings:sessions.unknownDevice")).toBeInTheDocument()
    expect(screen.getByText(/settings:sessions\.ipUnknown/)).toBeInTheDocument()
    expect(screen.queryByTestId("session-revoke-current")).not.toBeInTheDocument()
    expect(screen.queryByTestId("session-revoke-revoked")).not.toBeInTheDocument()
    const articles = screen.getAllByRole("article")
    expect(articles[0]).toHaveAttribute("data-revoked-prop", "false")
    expect(articles[1]).toHaveAttribute("data-revoked-prop", "true")
    expect(articles[2]).toHaveAttribute("data-revoked-prop", "false")

    fireEvent.click(screen.getByTestId("session-revoke-active"))
    fireEvent.click(screen.getByRole("button", { name: "settings:sessions.revokeAll" }))
    expect(onRevokeSession).toHaveBeenCalledWith("active")
    expect(onRevokeAllSessions).toHaveBeenCalledOnce()
  })

  it("styles each session's device title and details by whether it is current or revoked", () => {
    const sessions = [
      session({ id: "current", is_current: true, user_agent: "Current device" }),
      session({
        id: "revoked",
        user_agent: "Revoked device",
        revoked_at: "2026-02-01T00:00:00Z",
      }),
      session({ id: "active", user_agent: "Active device" }),
    ]
    render(<SessionsSection {...baseProps} sessions={sessions} sortedSessions={sessions} />)

    const title = (name: string) => screen.getByRole("heading", { level: 3, name })
    const details = (name: string) => title(name).nextElementSibling!
    const strongText = "text-text-primary/[calc(var(--opacity-strong)*100%)]"

    // Only the current session's device is set in semibold.
    expect(title("Current device")).toHaveClass("font-semibold")
    expect(title("Current device")).not.toHaveClass("font-medium")
    for (const name of ["Revoked device", "Active device"]) {
      expect(title(name)).toHaveClass("font-medium")
      expect(title(name)).not.toHaveClass("font-semibold")
    }

    // A revoked session's device name is dimmed to the strong tone; the others stay secondary.
    expect(title("Revoked device")).toHaveClass(strongText)
    expect(title("Revoked device")).not.toHaveClass("text-(--text-secondary)")
    for (const name of ["Current device", "Active device"]) {
      expect(title(name)).toHaveClass("text-(--text-secondary)")
      expect(title(name)).not.toHaveClass(strongText)
    }

    // A revoked session's details are italic in the revoked tone, the others in the meta tone.
    expect(details("Revoked device")).toHaveClass("italic", "text-session-revoked")
    expect(details("Revoked device")).not.toHaveClass("text-session-meta")
    for (const name of ["Current device", "Active device"]) {
      expect(details(name)).toHaveClass("text-session-meta")
      expect(details(name)).not.toHaveClass("italic")
      expect(details(name)).not.toHaveClass("text-session-revoked")
    }
  })

  it("disables both revoke actions during identity hydration", () => {
    const active = session({ id: "active" })
    const onRevokeSession = vi.fn(async () => undefined)
    const onRevokeAllSessions = vi.fn(async () => undefined)
    const props = {
      ...baseProps,
      sessions: [active],
      sortedSessions: [active],
      onRevokeSession,
      onRevokeAllSessions,
    }
    const { rerender } = render(<SessionsSection {...props} identityPending />)
    const revoke = screen.getByTestId("session-revoke-active")
    const revokeAll = screen.getByRole("button", { name: "settings:sessions.revokeAll" })
    expect(revoke).toBeDisabled()
    expect(revokeAll).toBeDisabled()
    fireEvent.click(revoke)
    fireEvent.click(revokeAll)
    expect(onRevokeSession).not.toHaveBeenCalled()
    expect(onRevokeAllSessions).not.toHaveBeenCalled()

    rerender(<SessionsSection {...props} revokeAllPending revokeSessionPending />)
    expect(revoke).toBeDisabled()
    expect(revokeAll).toBeDisabled()
    expect(screen.getByTestId("progress-18")).toBeInTheDocument()

    rerender(<SessionsSection {...props} />)
    expect(revoke).toBeEnabled()
    expect(revokeAll).toBeEnabled()
    fireEvent.click(revoke)
    fireEvent.click(revokeAll)
    expect(onRevokeSession).toHaveBeenCalledOnce()
    expect(onRevokeAllSessions).toHaveBeenCalledOnce()
  })
})
