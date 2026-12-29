import { Suspense, type ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import {
  Matches,
  Outlet,
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router"
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/components/mfa/StepUpDialog", () => ({
  StepUpDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" /> : null),
}))

vi.mock("@/pages/settings/SettingsAccount", () => ({
  SettingsAccount: ({
    editRequested,
    onEditEnd,
    setSnackbar,
  }: {
    editRequested?: boolean
    onEditEnd?: () => void
    setSnackbar: (value: { text: string; severity: "success" | "error" }) => void
  }) => (
    <div>
      <h2>Account panel</h2>
      <p>{editRequested ? "Editing profile" : "Viewing profile"}</p>
      <button type="button" onClick={onEditEnd}>
        Finish editing
      </button>
      <button
        type="button"
        onClick={() => setSnackbar({ text: "Profile saved", severity: "success" })}
      >
        Report success
      </button>
      <button type="button" onClick={() => setSnackbar({ text: "Save failed", severity: "error" })}>
        Report failure
      </button>
    </div>
  ),
}))

vi.mock("@/pages/settings/SettingsGeneral", () => ({
  SettingsGeneral: () => <h2>General panel</h2>,
}))

vi.mock("@/pages/settings/SettingsSecurity", () => ({
  SettingsSecurity: () => <h2>Security panel</h2>,
}))

vi.mock("@/pages/settings/SettingsNotifications", () => ({
  SettingsNotifications: () => <h2>Notifications panel</h2>,
}))

vi.mock("@/pages/settings/SettingsSessions", () => ({
  SettingsSessions: () => <h2>Sessions panel</h2>,
}))

import Settings from "../Settings"

function createSettingsRouteTree() {
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  })
  const dashboardRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/dashboard",
    component: () => <h1>Dashboard</h1>,
  })
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: () => <Settings />,
  })
  return rootRoute.addChildren([dashboardRoute, settingsRoute])
}

async function createSettingsRouter(
  initialEntries: string[],
  routeTree = createSettingsRouteTree()
) {
  const history = createMemoryHistory({ initialEntries })
  const router = createRouter({
    routeTree,
    history,
    defaultViewTransition: true,
  })
  await router.load()
  return { router, history }
}

function installViewTransitionSpy() {
  const originalDescriptor = Object.getOwnPropertyDescriptor(document, "startViewTransition")
  const spy = vi.fn((updateCallback: () => void | Promise<void>) => {
    const done = Promise.resolve().then(() => updateCallback())
    return {
      finished: done,
      ready: done,
      updateCallbackDone: done,
      skipTransition: () => {},
    }
  })
  Object.defineProperty(document, "startViewTransition", {
    value: spy,
    configurable: true,
    writable: true,
  })
  return {
    spy,
    restore: () => {
      if (originalDescriptor) {
        Object.defineProperty(document, "startViewTransition", originalDescriptor)
      } else {
        Reflect.deleteProperty(document, "startViewTransition")
      }
    },
  }
}

describe("Settings page edge cases", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("loads settings and common namespaces lazily, wires ARIA tab relationships, and mounts Sessions only when selected", async () => {
    const user = userEvent.setup()
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const { router } = await createSettingsRouter(["/settings"])

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <RouterContextProvider router={router}>
            <Matches />
          </RouterContextProvider>
        </Suspense>
      </I18nextProvider>
    )

    expect(
      await screen.findByRole("heading", { level: 1, name: enSettings.page.title })
    ).toBeInTheDocument()
    expect(failedNamespaces).toEqual([])

    const tablist = screen.getByRole("tablist", { name: enSettings.tabs.ariaLabel })
    const accountTab = within(tablist).getByRole("tab", {
      name: enSettings.tabs.account,
      selected: true,
    })
    const panel = screen.getByRole("tabpanel", { name: enSettings.tabs.account })

    const controlsId = accountTab.getAttribute("aria-controls")
    expect(controlsId).toBeTruthy()
    expect(panel.id).toBe(controlsId)
    expect(document.getElementById(controlsId ?? "")).toBe(panel)
    expect(panel).toHaveAttribute("aria-labelledby", accountTab.id)
    expect(
      screen.queryByRole("heading", { level: 2, name: "Sessions panel" })
    ).not.toBeInTheDocument()

    await user.click(within(tablist).getByRole("tab", { name: enSettings.tabs.sessions }))

    expect(
      await screen.findByRole("heading", { level: 2, name: "Sessions panel" })
    ).toBeInTheDocument()
    const sessionsTab = within(tablist).getByRole("tab", {
      name: enSettings.tabs.sessions,
      selected: true,
    })
    const sessionsPanel = screen.getByRole("tabpanel", { name: enSettings.tabs.sessions })
    expect(sessionsPanel).toHaveAttribute("aria-labelledby", sessionsTab.id)
  })

  it("replaces history without view transitions when ending edit mode and switching tabs", async () => {
    const user = userEvent.setup()
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )
    const { router, history } = await createSettingsRouter(["/dashboard", "/settings?edit=1"])
    const viewTransition = installViewTransitionSpy()
    try {
      render(
        <I18nextProvider i18n={lazyI18n}>
          <Suspense fallback={<span>Loading translations</span>}>
            <RouterContextProvider router={router}>
              <Matches />
            </RouterContextProvider>
          </Suspense>
        </I18nextProvider>
      )

      expect(await screen.findByText("Editing profile")).toBeInTheDocument()
      await user.click(screen.getByRole("button", { name: "Finish editing" }))
      expect(await screen.findByText("Viewing profile")).toBeInTheDocument()
      expect(router.state.location.searchStr).toBe("")
      expect(viewTransition.spy).not.toHaveBeenCalled()

      await user.click(screen.getByRole("tab", { name: enSettings.tabs.general }))
      expect(
        await screen.findByRole("heading", { level: 2, name: "General panel" })
      ).toBeInTheDocument()
      expect(router.state.location.searchStr).toContain("tab=general")
      expect(viewTransition.spy).not.toHaveBeenCalled()

      act(() => {
        history.back()
      })
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/dashboard")
      })
      expect(viewTransition.spy).toHaveBeenCalledTimes(1)
    } finally {
      viewTransition.restore()
    }
  })

  it("renders a panel's success report as a polite status toast anchored bottom-right", async () => {
    const user = userEvent.setup()
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )
    const { router } = await createSettingsRouter(["/settings"])

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <RouterContextProvider router={router}>
            <Matches />
          </RouterContextProvider>
        </Suspense>
      </I18nextProvider>
    )

    await user.click(await screen.findByRole("button", { name: "Report success" }))

    const toast = await screen.findByRole("status")
    expect(toast).toHaveTextContent("Profile saved")
    expect(toast).toHaveAttribute("aria-live", "off")
    // The page anchors its toast bottom-right; the other anchors choose other classes.
    expect(toast.parentElement).toHaveClass(
      "right-4",
      "sm:right-8",
      "max-w-[calc(100vw-2rem)]",
      "md:bottom-8"
    )
    expect(toast.parentElement).not.toHaveClass("left-4", "sm:left-8", "top-1/2")
  })

  it("renders a panel's failure report as an assertive alert without silencing aria-live", async () => {
    const user = userEvent.setup()
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )
    const { router } = await createSettingsRouter(["/settings"])

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <RouterContextProvider router={router}>
            <Matches />
          </RouterContextProvider>
        </Suspense>
      </I18nextProvider>
    )

    await user.click(await screen.findByRole("button", { name: "Report failure" }))

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Save failed")
    expect(alert).not.toHaveAttribute("aria-live")
  })

  it("targets the updated router instance when finishing edit mode or switching tabs after router context changes", async () => {
    const user = userEvent.setup()
    const lazyI18n = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )
    const sharedRouteTree = createSettingsRouteTree()
    const { router: initialRouter } = await createSettingsRouter(
      ["/settings?edit=1"],
      sharedRouteTree
    )
    const { router: nextRouter } = await createSettingsRouter(["/settings?edit=1"], sharedRouteTree)

    const { rerender } = render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <RouterContextProvider router={initialRouter}>
            <Matches />
          </RouterContextProvider>
        </Suspense>
      </I18nextProvider>
    )

    expect(await screen.findByText("Editing profile")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Report success" }))
    expect(await screen.findByRole("status")).toHaveTextContent("Profile saved")
    expect(initialRouter.state.location.searchStr).toBe("?edit=1")

    rerender(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <RouterContextProvider router={nextRouter}>
            <Matches />
          </RouterContextProvider>
        </Suspense>
      </I18nextProvider>
    )

    // Keeping the toast mounted confirms Settings retained its hook closures across the swap.
    expect(screen.getByRole("status")).toHaveTextContent("Profile saved")

    await user.click(screen.getByRole("button", { name: "Finish editing" }))
    expect(await screen.findByText("Viewing profile")).toBeInTheDocument()
    expect(nextRouter.state.location.searchStr).toBe("")
    expect(initialRouter.state.location.searchStr).toBe("?edit=1")

    await user.click(screen.getByRole("tab", { name: enSettings.tabs.general }))
    expect(
      await screen.findByRole("heading", { level: 2, name: "General panel" })
    ).toBeInTheDocument()
    expect(nextRouter.state.location.searchStr).toContain("tab=general")
    expect(initialRouter.state.location.searchStr).toBe("?edit=1")
  })
})
