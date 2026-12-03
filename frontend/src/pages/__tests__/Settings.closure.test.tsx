import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as v from "valibot"
import { settingsSearchSchema } from "@/features/settings/searchSchema"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  initialSearch: {
    tab: undefined as unknown,
    edit: undefined as unknown,
    spotify: undefined as string | undefined,
  },
  navigate: vi.fn(),
  setSearch: null as ((updater: (previous: Record<string, unknown>) => unknown) => void) | null,
  action: vi.fn(async () => undefined),
}))

vi.mock("@tanstack/react-router", async () => {
  const React = await import("react")
  return {
    useSearch: () => {
      const [search, setSearch] = React.useState(mocks.initialSearch)
      mocks.setSearch = (updater) => {
        setSearch((previous) => updater(previous) as typeof mocks.initialSearch)
      }
      return search
    },
    useNavigate: () => mocks.navigate,
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: vi.fn() },
  }),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => false,
}))

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({
    children,
    variant,
    className,
  }: {
    children: React.ReactNode
    variant?: string
    className?: string
  }) => (
    <main data-variant={variant} className={className}>
      {children}
    </main>
  ),
}))

vi.mock("@/components/settings", async () => {
  const React = await import("react")
  return {
    Tabs: ({
      value,
      onChange,
      children,
      className,
    }: {
      value: number
      onChange: (event: unknown, next: number) => void
      children: React.ReactNode
      className?: string
    }) => (
      <div role="tablist" className={className}>
        {React.Children.map(children, (child, index) =>
          React.isValidElement(child)
            ? React.cloneElement(
                child as React.ReactElement<{
                  selected?: boolean
                  onClick?: () => void
                }>,
                {
                  selected: value === index,
                  onClick: () => onChange(null, index),
                }
              )
            : child
        )}
      </div>
    ),
    Tab: ({
      label,
      selected,
      onClick,
    }: {
      label: string
      selected?: boolean
      onClick?: () => void
    }) => (
      <button type="button" role="tab" aria-selected={selected} onClick={onClick}>
        {label}
      </button>
    ),
    Snackbar: ({
      open,
      onClose,
      children,
    }: {
      open: boolean
      onClose: () => void
      children: React.ReactNode
    }) =>
      open ? (
        <div role="status">
          <button type="button" onClick={onClose}>
            dismiss snackbar
          </button>
          {children}
        </div>
      ) : null,
  }
})

vi.mock("@/components/mfa/StepUpDialog", () => ({
  StepUpDialog: ({
    open,
    onClose,
    onCompleted,
  }: {
    open: boolean
    onClose: () => void
    onCompleted: () => void
  }) =>
    open ? (
      <div role="dialog" aria-label="step up">
        <button type="button" onClick={onCompleted}>
          complete step up
        </button>
        <button type="button" onClick={onClose}>
          close step up
        </button>
      </div>
    ) : null,
}))

vi.mock("@/pages/settings/SettingsGeneral", () => ({
  SettingsGeneral: ({
    setSnackbar,
  }: {
    setSnackbar: (value: { text: string; severity?: "info" }) => void
  }) => (
    <div>
      <h2>general panel</h2>
      <button type="button" onClick={() => setSnackbar({ text: "info message", severity: "info" })}>
        show info snackbar
      </button>
    </div>
  ),
}))

vi.mock("@/pages/settings/SettingsAccount", () => ({
  SettingsAccount: ({
    editRequested,
    onEditEnd,
  }: {
    editRequested?: boolean
    onEditEnd?: () => void
  }) => (
    <div>
      <h2>account panel</h2>
      <p>{editRequested ? "editing requested" : "viewing"}</p>
      <button type="button" onClick={onEditEnd}>
        finish editing
      </button>
    </div>
  ),
}))

vi.mock("@/pages/settings/SettingsIntegrations", () => ({
  SettingsIntegrations: () => <h2>integrations panel</h2>,
}))

vi.mock("@/pages/settings/SettingsNotifications", () => ({
  SettingsNotifications: () => <h2>notifications panel</h2>,
}))

vi.mock("@/pages/settings/SettingsSessions", () => ({
  SettingsSessions: ({ isActive }: { isActive: boolean }) =>
    isActive ? <h2>sessions panel</h2> : null,
}))

vi.mock("@/pages/settings/SettingsSecurity", () => ({
  SettingsSecurity: ({
    openStepUpFor,
  }: {
    openStepUpFor: (action: () => Promise<void>) => void
  }) => (
    <div>
      <h2>security panel</h2>
      <button type="button" onClick={() => openStepUpFor(mocks.action)}>
        open step up
      </button>
    </div>
  ),
}))

import Settings from "@/pages/Settings"

describe("Settings container closure", () => {
  beforeEach(async () => {
    await act(async () => {
      rotateBrowserSession()
      useAuthStore.setState({ user: { id: "account-a" } as User, loading: false })
      await Promise.resolve()
    })
    mocks.initialSearch = { tab: undefined, edit: undefined, spotify: undefined }
    mocks.navigate.mockReset()
    mocks.navigate.mockImplementation(
      (args: { search?: (previous: Record<string, unknown>) => unknown }) => {
        if (args.search && mocks.setSearch) {
          mocks.setSearch(args.search)
        }
      }
    )
    mocks.setSearch = null
    mocks.action.mockClear()
  })

  afterEach(async () => {
    await act(async () => {
      useAuthStore.setState({ user: null, loading: true })
      await Promise.resolve()
    })
  })

  it("lets long settings panels determine the page height on a flat surface", () => {
    const { container } = render(<Settings />)

    const settingsRoot = screen.getByTestId("settings-root")
    expect(settingsRoot).toHaveClass("min-h-full", "bg-page")
    expect(settingsRoot).not.toHaveStyle({ height: "40rem", maxHeight: "85vh" })
    expect(container.innerHTML).not.toMatch(/backdrop|glass|blur|gradient|font-bold/u)
  })

  it("sits in the header's page container with the standard top and bottom spacing", () => {
    render(<Settings />)

    // `wide` is `px-fluid-x` (the navbar's own inline padding) with the
    // shared `py-(--fluid-py)` rhythm; the last card keeps clear of the footer.
    const page = screen.getByRole("main")
    expect(page).toHaveAttribute("data-variant", "wide")
    expect(page).toHaveClass("pb-12")
    const settingsRoot = screen.getByTestId("settings-root")
    expect(settingsRoot.innerHTML).not.toMatch(/\bpx-2\b|md:px-4/u)
    // On phones the tab strip bleeds to the screen edges and keeps the gutter
    // as its padding, so a cut-off next tab reads as "scroll for more".
    expect(screen.getByRole("tablist")).toHaveClass(
      "max-md:-mx-fluid-x",
      "max-md:px-fluid-x",
      "max-md:scroll-px-fluid-x"
    )
  })

  it("renders the default Account tab first and covers both tab URL branches", async () => {
    const user = userEvent.setup()
    render(<Settings />)

    expect(screen.getByRole("heading", { name: "settings:page.title" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "account panel" })).toBeInTheDocument()
    expect(screen.getAllByRole("tab")[0]).toHaveAccessibleName("settings:tabs.account")
    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName(
      "settings:tabs.account"
    )

    await user.click(screen.getByRole("tab", { name: "settings:tabs.general" }))
    expect(await screen.findByRole("heading", { name: "general panel" })).toBeInTheDocument()
    expect(mocks.navigate).toHaveBeenCalled()
    const generalNavigation = mocks.navigate.mock.calls.at(-1)?.[0] as {
      search: (previous: Record<string, unknown>) => Record<string, unknown>
    }
    expect(generalNavigation.search({ edit: "1", spotify: "connected" })).toEqual({
      tab: "general",
      spotify: "connected",
    })

    await user.click(screen.getByRole("tab", { name: "settings:tabs.integrations" }))
    expect(await screen.findByRole("heading", { name: "integrations panel" })).toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: "settings:tabs.notifications" }))
    expect(await screen.findByRole("heading", { name: "notifications panel" })).toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: "settings:tabs.sessions" }))
    expect(await screen.findByRole("heading", { name: "sessions panel" })).toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: "settings:tabs.account" }))
    const accountNavigation = mocks.navigate.mock.calls.at(-1)?.[0] as {
      search: (previous: Record<string, unknown>) => Record<string, unknown>
    }
    expect(accountNavigation.search({ tab: "sessions" })).toEqual({})
  })

  it.each([[1], ["1"], [true]])("opens the editor for the edit flag %s", (edit) => {
    mocks.initialSearch = { tab: undefined, edit, spotify: undefined }
    render(<Settings />)
    expect(screen.getByText("editing requested")).toBeInTheDocument()
  })

  it("passes the edit request to the Account tab and clears it when editing ends", async () => {
    const user = userEvent.setup()
    mocks.initialSearch = { tab: undefined, edit: "1", spotify: undefined }
    render(<Settings />)

    expect(screen.getByText("editing requested")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "finish editing" }))
    const clearEdit = mocks.navigate.mock.calls.at(-1)?.[0] as {
      search: (previous: Record<string, unknown>) => Record<string, unknown>
      replace: boolean
    }
    expect(clearEdit.replace).toBe(true)
    expect(clearEdit.search({ edit: "1", spotify: "x" })).toEqual({ spotify: "x" })
    expect(await screen.findByText("viewing")).toBeInTheDocument()
  })

  it.each([
    [2, "settings:tabs.security", "security panel"],
    ["sessions", "settings:tabs.sessions", "sessions panel"],
    ["unknown", "settings:tabs.account", "account panel"],
  ])("resolves the raw tab value %s to its panel", (tab, tabLabel, panelName) => {
    mocks.initialSearch = { tab, edit: undefined, spotify: undefined }
    render(<Settings />)

    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName(tabLabel)
    expect(screen.getByRole("heading", { name: panelName })).toBeInTheDocument()
  })

  it("handles Spotify callback statuses and removes the query parameter", async () => {
    const { rerender } = render(<Settings />)
    act(() => {
      mocks.setSearch?.(() => ({ tab: undefined, edit: undefined, spotify: "connected" }))
    })

    await waitFor(() =>
      expect(
        screen.getByText("settings:integrations.spotify.snackbar.connected")
      ).toBeInTheDocument()
    )
    expect(screen.getByText("settings:integrations.spotify.snackbar.connected")).toHaveClass(
      "bg-success-bg"
    )
    expect(mocks.navigate).toHaveBeenCalled()

    act(() => {
      mocks.setSearch?.(() => ({ tab: undefined, edit: undefined, spotify: "error" }))
    })
    await waitFor(() =>
      expect(
        screen.getByText("settings:integrations.spotify.snackbar.connectFailed")
      ).toBeInTheDocument()
    )
    expect(screen.getByText("settings:integrations.spotify.snackbar.connectFailed")).toHaveClass(
      "bg-error-bg"
    )

    rerender(<Settings />)
    await userEvent.setup().click(screen.getByRole("button", { name: "dismiss snackbar" }))
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("runs step-up actions and discards a closed dialog's action", async () => {
    const user = userEvent.setup()
    render(<Settings />)
    expect(screen.queryByRole("dialog", { name: "step up" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "settings:tabs.security" }))

    await user.click(await screen.findByRole("button", { name: "open step up" }))
    expect(screen.getByRole("dialog", { name: "step up" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "complete step up" }))
    await waitFor(() => expect(mocks.action).toHaveBeenCalledOnce())
    expect(screen.queryByRole("dialog", { name: "step up" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "open step up" }))
    await user.click(screen.getByRole("button", { name: "close step up" }))
    expect(screen.queryByRole("dialog", { name: "step up" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "open step up" }))
    await user.click(screen.getByRole("button", { name: "complete step up" }))
    expect(mocks.action).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole("dialog", { name: "step up" })).not.toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: "settings:tabs.general" }))
    await user.click(screen.getByRole("button", { name: "show info snackbar" }))
    expect(screen.getByText("info message")).toHaveClass("bg-surface-raised")
    await user.click(screen.getByRole("button", { name: "dismiss snackbar" }))
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("renders exactly one content panel for every selected settings tab", async () => {
    const user = userEvent.setup()
    render(<Settings />)

    const panels = [
      ["settings:tabs.general", "general panel"],
      ["settings:tabs.account", "account panel"],
      ["settings:tabs.security", "security panel"],
      ["settings:tabs.notifications", "notifications panel"],
      ["settings:tabs.sessions", "sessions panel"],
      ["settings:tabs.integrations", "integrations panel"],
    ] as const

    for (const [tabLabel, panelName] of panels) {
      await user.click(screen.getByRole("tab", { name: tabLabel }))
      expect(await screen.findByRole("heading", { name: panelName })).toBeInTheDocument()

      for (const [, otherPanelName] of panels) {
        if (otherPanelName !== panelName) {
          expect(screen.queryByRole("heading", { name: otherPanelName })).not.toBeInTheDocument()
        }
      }
    }
  })

  it("selects only Account after validating a numeric fractional tab", () => {
    const search = v.parse(settingsSearchSchema, { tab: 1.5 })
    mocks.initialSearch = { tab: search.tab, edit: search.edit, spotify: search.spotify }

    render(<Settings />)

    const selectedTab = screen.getByRole("tab", { selected: true })
    expect(selectedTab).toHaveAccessibleName("settings:tabs.account")
    const panel = screen.getByRole("tabpanel")
    expect(within(panel).getAllByRole("heading", { level: 2 })).toHaveLength(1)
    const heading = within(panel).getByRole("heading", { level: 2, name: "account panel" })
    expect(heading).toBeInTheDocument()
  })
})
