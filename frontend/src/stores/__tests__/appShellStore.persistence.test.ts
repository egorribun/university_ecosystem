import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const STORAGE_KEY = "app-shell-preferences"

type DevtoolsConnection = {
  init: () => void
  send: (action: { type: string }, state: unknown) => void
  subscribe: () => () => void
  unsubscribe: () => void
  error: () => void
}

declare global {
  interface Window {
    __REDUX_DEVTOOLS_EXTENSION__?: {
      connect: (options: { name?: string }) => DevtoolsConnection
    }
  }
}

describe("app shell store persistence and devtools", () => {
  let connections: Array<{ name: string | undefined }>
  let actions: string[]

  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY)
    connections = []
    actions = []
    window.__REDUX_DEVTOOLS_EXTENSION__ = {
      connect: (options) => {
        connections.push({ name: options.name })
        return {
          init: () => undefined,
          send: (action) => {
            actions.push(action.type)
          },
          subscribe: () => () => undefined,
          unsubscribe: () => undefined,
          error: () => undefined,
        }
      },
    }
    vi.resetModules()
  })

  afterEach(() => {
    delete window.__REDUX_DEVTOOLS_EXTENSION__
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

  it("names every change for the devtools timeline under the store's own name", async () => {
    const { useAppShellStore } = await import("../appShellStore")
    const store = useAppShellStore.getState()

    store.toggleSidebar()
    store.setSidebarCollapsed(false)
    store.openMobileDrawer()
    store.closeMobileDrawer()
    store.toggleMobileDrawer()
    store.setThemeMode("light")
    store.cycleThemeMode()

    expect(connections).toEqual([{ name: "AppShellStore" }])
    expect(actions.filter((type) => !type.startsWith("@@"))).toEqual([
      "toggleSidebar",
      "setSidebarCollapsed",
      "openMobileDrawer",
      "closeMobileDrawer",
      "toggleMobileDrawer",
      "setThemeMode",
      "cycleThemeMode",
    ])
  })
})
