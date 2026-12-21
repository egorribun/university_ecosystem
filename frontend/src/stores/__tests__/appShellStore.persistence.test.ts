import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const STORAGE_KEY = "app-shell-preferences"

describe("app shell store persistence", () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY)
    vi.resetModules()
  })

  afterEach(() => {
    localStorage.removeItem(STORAGE_KEY)
    vi.resetModules()
  })

  it("stores only the sidebar and theme preferences, under the shell preferences key", async () => {
    const { useAppShellStore } = await import("../appShellStore")

    useAppShellStore.getState().setSidebarCollapsed(true)
    useAppShellStore.getState().setThemeMode("dark")
    useAppShellStore.getState().openMobileDrawer()

    const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as {
      state: Record<string, unknown>
    }
    expect(persisted.state).toEqual({ sidebarCollapsed: true, themeMode: "dark" })
  })

  it("restores the saved preferences and starts with a closed drawer", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: { sidebarCollapsed: true, themeMode: "light" },
        version: 0,
      })
    )

    const { useAppShellStore } = await import("../appShellStore")
    await useAppShellStore.persist.rehydrate()

    const state = useAppShellStore.getState()
    expect(state.sidebarCollapsed).toBe(true)
    expect(state.themeMode).toBe("light")
    expect(state.mobileDrawerOpen).toBe(false)
  })
})
