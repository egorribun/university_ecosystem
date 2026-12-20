import { Suspense } from "react"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import { I18nextProvider } from "react-i18next"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enSettings from "@/i18n/locales/en/settings.json"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  user: null as User | null,
  setUser: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  invalidateQueries: vi.fn(),
  fetchCurrentUser: vi.fn(),
}))

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: false, setUser: mocks.setUser }),
}))

vi.mock("@/api/client", () => ({
  default: { get: mocks.get, post: mocks.post },
}))

vi.mock("@/hooks/auth/useProfileSync", () => ({
  currentUserQueryKey: ["users", "me"],
  fetchCurrentUser: mocks.fetchCurrentUser,
}))

vi.mock("@/hooks/useNowPlaying", () => ({
  nowPlayingQueryKey: ["spotify", "now-playing"],
}))

vi.mock("../sections", () => ({
  SpotifySection: ({
    connected,
    displayName,
    onConnect,
    onDisconnect,
  }: {
    connected: boolean
    displayName: string
    onConnect: () => void
    onDisconnect: () => void
  }) => (
    <section aria-label="Spotify integration">
      <span>{connected ? "Connected" : "Disconnected"}</span>
      <output aria-label="Spotify display name">{displayName}</output>
      <button type="button" onClick={onConnect}>
        Connect Spotify
      </button>
      <button type="button" onClick={onDisconnect}>
        Disconnect Spotify
      </button>
    </section>
  ),
}))

import { SettingsIntegrations } from "../SettingsIntegrations"

const connectedUserWithoutName: User = {
  id: "user-1",
  email: "user@example.test",
  is_active: true,
  spotify_connected: true,
  spotify_is_connected: true,
  spotify_display_name: null,
}

describe("SettingsIntegrations edge cases", () => {
  beforeEach(() => {
    rotateBrowserSession()
    mocks.user = connectedUserWithoutName
    mocks.setUser.mockReset()
    mocks.get.mockReset()
    mocks.post.mockReset()
    mocks.invalidateQueries.mockReset().mockResolvedValue(undefined)
    mocks.fetchCurrentUser.mockReset()
  })

  afterEach(() => {
    cleanup()
  })

  it("loads the settings namespace lazily and reports localized error feedback on unsafe authorization URLs", async () => {
    const userAction = userEvent.setup()
    const setSnackbar = vi.fn()
    mocks.get.mockResolvedValue({ data: { url: "https://untrusted.example/authorize" } })
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <SettingsIntegrations setSnackbar={setSnackbar} />
        </Suspense>
      </I18nextProvider>
    )

    const connectButton = await screen.findByRole("button", { name: "Connect Spotify" })
    expect(failedNamespaces).toEqual([])

    await userAction.click(connectButton)
    await waitFor(() => {
      expect(setSnackbar).toHaveBeenCalledWith({
        text: enSettings.integrations.spotify.snackbar.openFailed,
        severity: "error",
      })
    })
  })

  it("passes an empty display name when Spotify is connected without a display name", async () => {
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
      },
      { ...SUSPENDING_LAZY_I18N }
    )

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <SettingsIntegrations setSnackbar={vi.fn()} />
        </Suspense>
      </I18nextProvider>
    )

    const displayName = await screen.findByRole("status", { name: "Spotify display name" })
    expect(displayName).toHaveTextContent("")
  })
})
