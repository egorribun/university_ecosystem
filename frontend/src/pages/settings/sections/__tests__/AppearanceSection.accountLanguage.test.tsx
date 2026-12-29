/** A language chosen here is kept on the account, for its mails and pushes. */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { createQueryClient } from "@/app/queryClient"
import { LanguageProvider } from "@/contexts/LanguageContext"
import { ThemeProvider } from "@/contexts/ThemeContext"
import i18n from "@/i18n/config"
import { ACCOUNT_LANGUAGE_QUIET_MS } from "@/pages/settings/hooks/useAccountLanguage"
import { AppearanceSection } from "@/pages/settings/sections/AppearanceSection"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

let client: QueryClient
const put = vi.fn()

const signIn = () =>
  useAuthStore.setState({ user: { id: "account-1" } as UserState, loading: false })

const openLanguages = () => {
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <LanguageProvider>
          <AppearanceSection setSnackbar={vi.fn()} />
        </LanguageProvider>
      </ThemeProvider>
    </QueryClientProvider>
  )
  fireEvent.click(screen.getByText(i18n.t("settings:appearance.language.title")).closest("button")!)
}

const choose = async (code: "en" | "ru") => {
  fireEvent.click(
    screen.getByRole("radio", { name: i18n.t(`settings:appearance.language.options.${code}`) })
  )
  await waitFor(() => expect(i18n.language).toBe(code))
}

const sent = () => put.mock.calls.map(([path, body]) => [path, body])

const passQuietTime = () => act(() => vi.advanceTimersByTimeAsync(ACCOUNT_LANGUAGE_QUIET_MS))

const setOnline = async (online: boolean) => {
  await act(async () => {
    onlineManager.setOnline(online)
  })
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  await i18n.changeLanguage("en")
  window.localStorage.clear()
  window.localStorage.setItem("ue:language", "en")
  document.cookie = "ue:language=; Max-Age=0; Path=/"
  client = createQueryClient()
  put.mockReset().mockResolvedValue({ data: {} })
  vi.spyOn(api, "put").mockImplementation(put)
  signIn()
})

afterEach(async () => {
  // Unmounted first: the stores below must not rerender a mounted section.
  cleanup()
  await setOnline(true)
  client.clear()
  useAuthStore.setState({ user: null, loading: true })
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("AppearanceSection account language", () => {
  it("sends the chosen language to the signed-in account as background work", async () => {
    openLanguages()

    await choose("ru")
    await passQuietTime()

    expect(put).toHaveBeenCalledOnce()
    expect(put).toHaveBeenCalledWith(
      "/users/me",
      { notification_language: "ru" },
      { backgroundRequest: true }
    )
  })

  it("sends nothing for a visitor who is not signed in", async () => {
    useAuthStore.setState({ user: null, loading: false })
    openLanguages()

    await choose("ru")
    await passQuietTime()

    expect(client.getMutationCache().getAll()).toHaveLength(0)
    expect(put).not.toHaveBeenCalled()
  })

  it("sends one save for a quick series of switches", async () => {
    openLanguages()

    await choose("ru")
    await choose("en")
    await choose("ru")
    await passQuietTime()

    expect(client.getMutationCache().getAll()).toHaveLength(1)
    expect(sent()).toEqual([["/users/me", { notification_language: "ru" }]])
  })

  it("still sends the choice after the settings are left", async () => {
    openLanguages()
    await choose("ru")

    cleanup()
    await passQuietTime()

    expect(sent()).toEqual([["/users/me", { notification_language: "ru" }]])
  })

  it("drops a choice when the session ends right after it", async () => {
    openLanguages()
    await choose("ru")

    act(() => {
      invalidateSessionEpoch()
    })
    await passQuietTime()

    expect(client.getMutationCache().getAll()).toHaveLength(0)
    expect(put).not.toHaveBeenCalled()
  })

  it("sends only the newest of the choices made offline, once the connection is back", async () => {
    openLanguages()
    await setOnline(false)

    await choose("ru")
    await passQuietTime()
    await choose("en")
    await passQuietTime()
    await choose("ru")
    await passQuietTime()

    expect(put).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await setOnline(true)

    await waitFor(() => expect(client.isMutating()).toBe(0))
    expect(sent()).toEqual([["/users/me", { notification_language: "ru" }]])
  })

  it("drops a waiting choice when the session ends before the connection returns", async () => {
    openLanguages()
    await setOnline(false)
    await choose("ru")
    await passQuietTime()
    expect(client.getMutationCache().getAll()).toHaveLength(1)

    act(() => {
      invalidateSessionEpoch()
    })
    await setOnline(true)

    await waitFor(() => expect(client.isMutating()).toBe(0))
    expect(put).not.toHaveBeenCalled()
  })

  it("says nothing when the server refuses or cannot be reached", async () => {
    put.mockRejectedValue(new Error("Network Error"))
    openLanguages()

    await choose("ru")
    await passQuietTime()

    await waitFor(() => expect(client.isMutating()).toBe(0))
    expect(put).toHaveBeenCalledOnce()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(window.localStorage.getItem("ue:language")).toBe("ru")
  })

  it("does not send back a language that arrives from somewhere else", async () => {
    openLanguages()

    await act(async () => {
      await i18n.changeLanguage("ru")
      window.dispatchEvent(new StorageEvent("storage", { key: "ue:language", newValue: "ru" }))
    })
    await passQuietTime()

    expect(client.getMutationCache().getAll()).toHaveLength(0)
    expect(put).not.toHaveBeenCalled()
  })
})
