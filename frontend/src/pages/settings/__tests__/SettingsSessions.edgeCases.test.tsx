import { Suspense } from "react"
import { createLazyI18n } from "@/pages/__tests__/b047LazyI18n.helper"
import { I18nextProvider } from "react-i18next"
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enSettings from "@/i18n/locales/en/settings.json"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  auth: {
    user: null as User | null,
    loading: false,
  },
  state: {
    sessions: [] as unknown[],
    sortedSessions: [] as unknown[],
    sessionsFetching: false,
    sessionsIsError: false,
    sessionsError: null as unknown,
    handleRevokeSession: vi.fn(),
    handleRevokeAllSessions: vi.fn(),
    revokeSessionBusy: false,
    revokeAllSessionsBusy: false,
    formatSessionTimestamp: vi.fn(() => "Jan 1, 2026"),
  },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => mocks.auth,
}))

vi.mock("@/pages/settings/hooks", () => ({
  useSessionManagement: () => mocks.state,
}))

vi.mock("@/pages/settings/sections", () => ({
  SessionsSection: ({ sessionsErrorMessage }: { sessionsErrorMessage: string | null }) => (
    <section aria-label="Sessions">
      {sessionsErrorMessage ? <div role="alert">{sessionsErrorMessage}</div> : null}
    </section>
  ),
}))

import { SettingsSessions } from "../SettingsSessions"

const makeSessionState = () => ({
  sessions: [],
  sortedSessions: [],
  sessionsFetching: false,
  sessionsIsError: false,
  sessionsError: null as unknown,
  handleRevokeSession: vi.fn(),
  handleRevokeAllSessions: vi.fn(),
  revokeSessionBusy: false,
  revokeAllSessionsBusy: false,
  formatSessionTimestamp: vi.fn(() => "Jan 1, 2026"),
})

describe("SettingsSessions edge cases", () => {
  beforeEach(() => {
    mocks.auth = {
      user: { id: "user-1", email: "user@example.test", is_active: true },
      loading: false,
    }
    mocks.state = makeSessionState()
  })

  afterEach(() => {
    cleanup()
  })

  it("loads the settings namespace lazily and renders the localized fallback session error", async () => {
    mocks.state = {
      ...makeSessionState(),
      sessionsIsError: true,
      sessionsError: {},
    }
    const { instance: lazyI18n, failedNamespaces } = await createLazyI18n({
      settings: enSettings,
    })

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <SettingsSessions setSnackbar={vi.fn()} openStepUpFor={vi.fn()} isActive />
        </Suspense>
      </I18nextProvider>
    )

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent(enSettings.sessions.error)
    expect(failedNamespaces).toEqual([])
  })

  it("recomputes the session error message when error state transitions after mount", async () => {
    const { instance: lazyI18n } = await createLazyI18n({
      settings: enSettings,
    })
    const view = () => (
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <SettingsSessions setSnackbar={vi.fn()} openStepUpFor={vi.fn()} isActive />
        </Suspense>
      </I18nextProvider>
    )

    const { rerender } = render(view())
    await screen.findByRole("region", { name: "Sessions" })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    mocks.state = {
      ...makeSessionState(),
      sessionsIsError: true,
      sessionsError: new Error("Sessions offline"),
    }
    rerender(view())
    expect(screen.getByRole("alert")).toHaveTextContent("Sessions offline")

    mocks.state = {
      ...makeSessionState(),
      sessionsIsError: true,
      sessionsError: {},
    }
    rerender(view())
    expect(screen.getByRole("alert")).toHaveTextContent(enSettings.sessions.error)
  })
})
