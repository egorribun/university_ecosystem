// Behavioral mutation tests for SpotifySection.tsx.
import { cleanup, render, screen } from "@testing-library/react"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import { SpotifySection } from "../SpotifySection"

describe("SpotifySection edge cases", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads settings translations lazily, labels the Spotify logo, and hides a stale display name while disconnected", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={instance}>
        <SpotifySection
          connected={false}
          displayName="StaleListener"
          identityPending={false}
          onConnect={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
          onDisconnect={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
          setSnackbar={vi.fn()}
        />
      </I18nextProvider>
    )

    expect(
      await screen.findByRole("heading", { level: 2, name: enSettings.integrations.spotify.title })
    ).toBeInTheDocument()
    expect(screen.getByLabelText(enSettings.integrations.spotify.alt)).toBeInTheDocument()
    expect(
      screen.getByText(enSettings.integrations.spotify.status.disconnected)
    ).toBeInTheDocument()
    expect(screen.queryByText("StaleListener")).not.toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  it("omits the secondary display-name chip when connected with an empty display name", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={instance}>
        <SpotifySection
          connected
          displayName=""
          identityPending={false}
          onConnect={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
          onDisconnect={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
          setSnackbar={vi.fn()}
        />
      </I18nextProvider>
    )

    const statusChip = await screen.findByText(enSettings.integrations.spotify.status.connected)
    expect(statusChip.parentElement?.children).toHaveLength(1)
    expect(failedNamespaces).toEqual([])
  })
})
