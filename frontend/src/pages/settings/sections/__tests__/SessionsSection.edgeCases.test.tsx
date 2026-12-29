// Behavioral mutation tests for SessionsSection.tsx.
import { cleanup, render, screen } from "@testing-library/react"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ActiveSessionOut } from "@/api/generated"
import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { SessionsSection } from "../SessionsSection"

function createSession(overrides: Partial<ActiveSessionOut> = {}): ActiveSessionOut {
  return {
    id: "session-1",
    jti: "jti-1",
    user_id: "user-1",
    created_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-03-01T00:00:00Z",
    last_seen_at: "2026-01-02T00:00:00Z",
    revoked_at: null,
    is_current: false,
    user_agent: "Firefox",
    ip_address: "203.0.113.42",
    ...overrides,
  }
}

function createProps() {
  return {
    setSnackbar: vi.fn(),
    sessions: [] as ActiveSessionOut[],
    sortedSessions: [] as ActiveSessionOut[],
    sessionsFetching: false,
    sessionsErrorMessage: null as string | null,
    revokeAllPending: false,
    revokeSessionPending: false,
    identityPending: false,
    onRevokeSession: vi.fn<(sessionId: string) => Promise<void>>().mockResolvedValue(undefined),
    onRevokeAllSessions: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    formatSessionTimestamp: (value: string) => `formatted ${value}`,
  }
}

describe("SessionsSection edge cases", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads settings translations lazily and renders subtitle, revoke-all hint, and full session metadata", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const activeSession = createSession({
      id: "active-1",
      user_agent: "Firefox Desktop",
      ip_address: "203.0.113.42",
      last_seen_at: "2026-01-02T00:00:00Z",
      revoked_at: null,
    })
    const revokedSession = createSession({
      id: "revoked-1",
      user_agent: "Safari Mobile",
      ip_address: "198.51.100.7",
      revoked_at: "2026-02-01T12:00:00Z",
    })
    const list = [activeSession, revokedSession]

    render(
      <I18nextProvider i18n={instance}>
        <SessionsSection {...createProps()} sessions={list} sortedSessions={list} />
      </I18nextProvider>
    )

    expect(
      await screen.findByRole("heading", { level: 2, name: enSettings.sessions.title })
    ).toBeInTheDocument()
    expect(screen.getByText(enSettings.sessions.subtitle)).toBeInTheDocument()
    expect(screen.getByText(enSettings.sessions.revokeAllHint)).toBeInTheDocument()
    expect(
      screen.getByText("IP 203.0.113.42 • Last seen formatted 2026-01-02T00:00:00Z")
    ).toBeInTheDocument()
    expect(
      screen.getByText("IP 198.51.100.7 • Revoked formatted 2026-02-01T12:00:00Z")
    ).toBeInTheDocument()
    expect(screen.queryByText(/Last seen.*2026-02-01/)).not.toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  it("keeps showing loaded sessions instead of the loading indicator during a background refetch", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const existing = createSession({ id: "active-1", user_agent: "Firefox Desktop" })

    render(
      <I18nextProvider i18n={instance}>
        <SessionsSection
          {...createProps()}
          sessions={[existing]}
          sortedSessions={[existing]}
          sessionsFetching
        />
      </I18nextProvider>
    )

    expect(
      await screen.findByRole("heading", { level: 2, name: enSettings.sessions.title })
    ).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Firefox Desktop" })).toBeInTheDocument()
    expect(screen.queryByText(enSettings.sessions.loading)).not.toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })
})
