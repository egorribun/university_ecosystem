import type { ContextType } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AxiosError, AxiosHeaders, type AxiosRequestConfig, type AxiosResponse } from "axios"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enAdmin from "@/i18n/locales/en/admin.json"
import enAuth from "@/i18n/locales/en/auth.json"
import enCommon from "@/i18n/locales/en/common.json"
import ruAdmin from "@/i18n/locales/ru/admin.json"
import ruAuth from "@/i18n/locales/ru/auth.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const teacherLinksMockState = vi.hoisted(() => ({ enabled: false }))
const confirmDialogMockState = vi.hoisted(() => ({ captureClosedMessage: false }))

// The teacher names card has its own tests and its own requests.
vi.mock("../components/TeacherLinksCard", async () => {
  const { useState } = await import("react")
  return {
    TeacherLinksCard: function TeacherLinksCardStub() {
      const [outcome, setOutcome] = useState<string | null>(null)
      if (!teacherLinksMockState.enabled) return null
      return (
        <div>
          <button type="button" onClick={() => setOutcome("1 lesson linked")}>
            Trigger teacher link
          </button>
          {outcome ? <p role="status">{outcome}</p> : null}
        </div>
      )
    },
  }
})

vi.mock("@/components/ui/ConfirmDialog", async () => {
  const actual = await vi.importActual<typeof import("@/components/ui/ConfirmDialog")>(
    "@/components/ui/ConfirmDialog"
  )
  return {
    ...actual,
    ConfirmDialog: function ConfirmDialogWithExitSnapshot(props: ConfirmDialogProps) {
      return (
        <>
          <actual.ConfirmDialog {...props} />
          {confirmDialogMockState.captureClosedMessage && !props.open ? (
            <div data-testid="closed-confirm-dialog-message">{props.message}</div>
          ) : null}
        </>
      )
    },
  }
})

vi.mock("@/api/client", () => ({
  default: {
    defaults: { baseURL: "" },
    get: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  resetEtagCache: vi.fn(),
}))

import api from "@/api/client"
import type { AdminUser, Group } from "@/api/hooks/adminUsers"
import type { ConfirmDialogProps } from "@/components/ui/ConfirmDialog"
import { AuthContext } from "@/contexts/AuthContext"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import type { User } from "@/types/User"
import { AdminUsersFeature } from "../AdminUsersFeature"
import { deferred } from "@/tests/helpers/testHarness"

type AuthProviderValue = ContextType<typeof AuthContext>

function makeAxiosResponse<T>(data: T, status = 200): AxiosResponse<T> {
  return {
    data,
    status,
    statusText: "OK",
    headers: new AxiosHeaders(),
    config: { headers: new AxiosHeaders() },
  }
}

function makeAxiosStatusError(status: number, message: string): AxiosError {
  return new AxiosError(message, "ERR_BAD_RESPONSE", undefined, undefined, {
    data: { detail: message },
    status,
    statusText: message,
    headers: new AxiosHeaders(),
    config: { headers: new AxiosHeaders() },
  })
}

function makeAuthUser(id: string, fullName: string, email: string): User {
  return {
    id,
    email,
    full_name: fullName,
    role: "admin",
    group_id: null,
    avatar_url: null,
    avatar_url_optimized: null,
    profile_detail: undefined,
    education_path: undefined,
    preferences: undefined,
    is_active: true,
    mfa_required: false,
    mfa_default_method: null,
    mfa_last_verified_at: null,
    recovery_codes_left: 0,
    totp_enrollments: [],
  }
}

const currentAdmin = makeAuthUser("u-current", "Current Admin", "current@example.edu")
const nextAdmin = makeAuthUser("u-other-admin", "Dan Admin", "dan@example.edu")

const sampleUsers: AdminUser[] = [
  {
    id: "u-current",
    full_name: "Current Admin",
    email: "current@example.edu",
    role: "admin",
    group_id: null,
    avatar_url: null,
  },
  {
    id: "u-student",
    full_name: "Alice Student",
    email: "alice@example.edu",
    role: "student",
    group_id: "g1",
    avatar_url: "/media/avatars/alice.jpg",
  },
  {
    id: "u-student-unassigned",
    full_name: "Bob Unassigned",
    email: "bob@example.edu",
    role: "student",
    group_id: null,
    avatar_url: null,
  },
  {
    id: "u-teacher",
    full_name: "Carol Teacher",
    email: "carol@example.edu",
    role: "teacher",
    group_id: null,
    avatar_url: null,
  },
  {
    id: "u-other-admin",
    full_name: "Dan Admin",
    email: "dan@example.edu",
    role: "admin",
    group_id: null,
    avatar_url: null,
  },
]

const sampleGroups: Group[] = [
  { id: "g1", name: "Alpha" },
  { id: "g2", name: "Beta" },
]

function makeAuthValue(
  user: User | null = currentAdmin,
  loading = false,
  overrides: Partial<AuthProviderValue> = {}
): AuthProviderValue {
  return {
    user,
    loading,
    pendingMfa: null,
    login: vi.fn().mockResolvedValue(null),
    logout: vi.fn().mockResolvedValue(true),
    setUser: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    submitMfaChallenge: vi.fn().mockResolvedValue(true),
    requireMfa: vi.fn().mockResolvedValue(null),
    endExpiredSession: vi.fn(),
    authOperation: false,
    ...overrides,
  }
}

const activeClients: QueryClient[] = []

function renderFeature(options?: {
  authValue?: AuthProviderValue
  queryClient?: QueryClient
  i18n?: ReturnType<typeof createLazyI18n>
}) {
  const queryClient = options?.queryClient ?? createTestQueryClient()
  activeClients.push(queryClient)
  const i18n =
    options?.i18n ??
    createLazyI18n(
      {
        en: { admin: enAdmin, auth: enAuth, common: enCommon },
        ru: { admin: ruAdmin, auth: ruAuth, common: ruCommon },
      },
      { language: "en", ns: ["common"], defaultNS: "common" }
    )
  const authValue = options?.authValue ?? makeAuthValue()

  const buildTree = (nextAuth: AuthProviderValue) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={nextAuth}>
          <AdminUsersFeature />
        </AuthContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>
  )

  const view = render(buildTree(authValue))

  return {
    ...view,
    queryClient,
    i18n,
    user: userEvent.setup(),
    rerenderWithAuth: (nextAuth: AuthProviderValue) => view.rerender(buildTree(nextAuth)),
  }
}

function getMobileCard(fullName: string): HTMLElement {
  const heading = screen.getByRole("heading", { level: 3, name: fullName })
  const card = heading.parentElement?.parentElement
  if (!card) {
    throw new Error(`Mobile card container not found for ${fullName}`)
  }
  return card
}

function getDesktopRow(table: HTMLElement, fullName: string): HTMLElement {
  const row = within(table).getByRole("row", {
    name: (accessibleName) => accessibleName.includes(fullName),
  })
  return row
}

const apiGetMock = vi.mocked(api.get)
const apiPatchMock = vi.mocked(api.patch)
const apiDeleteMock = vi.mocked(api.delete)

beforeEach(() => {
  apiGetMock.mockReset().mockImplementation(async (url: string) => {
    if (url === "/users") return makeAxiosResponse(sampleUsers)
    if (url === "/groups") return makeAxiosResponse(sampleGroups)
    return makeAxiosResponse([])
  })
  apiPatchMock.mockReset().mockResolvedValue(makeAxiosResponse({ success: true }))
  apiDeleteMock.mockReset().mockResolvedValue(makeAxiosResponse({ success: true }))
})

afterEach(() => {
  cleanup()
  teacherLinksMockState.enabled = false
  confirmDialogMockState.captureClosedMessage = false
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("AdminUsersFeature behavioral contracts", () => {
  it("renders desktop table columns, cells, localized roles, async groups, filters, and unassigned defaults", async () => {
    const pendingGroups = deferred<AxiosResponse<Group[]>>()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === "/users") return makeAxiosResponse(sampleUsers)
      if (url === "/groups") return pendingGroups.promise
      return makeAxiosResponse([])
    })

    renderFeature()

    const table = await screen.findByRole("table")
    expect(apiGetMock).toHaveBeenCalledWith(
      "/users",
      expect.objectContaining({
        params: { limit: 50 },
      })
    )
    expect(screen.queryByText("No results.")).not.toBeInTheDocument()

    await act(async () => {
      pendingGroups.resolve(makeAxiosResponse(sampleGroups))
    })

    const groupFilter = screen.getByLabelText("Group")
    expect(await within(groupFilter).findByRole("option", { name: "Alpha" })).toHaveValue("g1")
    expect(within(groupFilter).getByRole("option", { name: "All" })).toHaveValue("")
    expect(within(groupFilter).getByRole("option", { name: "Beta" })).toHaveValue("g2")

    expect(within(table).getByRole("columnheader", { name: "Avatar" })).toBeInTheDocument()
    expect(within(table).getByRole("columnheader", { name: /Full name/ })).toBeInTheDocument()
    expect(within(table).getByRole("columnheader", { name: /Email/ })).toBeInTheDocument()
    expect(within(table).getByRole("columnheader", { name: "Role" })).toBeInTheDocument()
    expect(within(table).getByRole("columnheader", { name: "Group" })).toBeInTheDocument()
    expect(within(table).getByRole("columnheader", { name: "Actions" })).toBeInTheDocument()

    const studentRow = getDesktopRow(table, "Alice Student")
    expect(within(studentRow).getByRole("img", { name: "Alice Student" })).toBeInTheDocument()
    expect(within(studentRow).getByText("Alice Student")).toBeInTheDocument()
    expect(within(studentRow).getByRole("cell", { name: "alice@example.edu" })).toBeInTheDocument()
    expect(within(studentRow).getByRole("cell", { name: "Student" })).toBeInTheDocument()

    const desktopStudentGroup = within(studentRow).getByRole("combobox", {
      name: "Group for Alice Student",
    })
    expect(await within(desktopStudentGroup).findByRole("option", { name: "Alpha" })).toHaveValue(
      "g1"
    )
    expect(within(desktopStudentGroup).getByRole("option", { name: "Beta" })).toHaveValue("g2")
    expect(desktopStudentGroup).toHaveValue("g1")

    const desktopDeleteButton = within(studentRow).getByRole("button", {
      name: "Delete user Alice Student",
    })
    expect(desktopDeleteButton).toHaveAttribute("aria-label", "Delete user Alice Student")
    expect(desktopDeleteButton).toHaveAttribute("title", "Delete user Alice Student")

    const unassignedRow = getDesktopRow(table, "Bob Unassigned")
    const unassignedSelect = within(unassignedRow).getByRole("combobox", {
      name: "Group for Bob Unassigned",
    }) as HTMLSelectElement
    expect(unassignedSelect.selectedIndex).toBe(0)
    expect(
      within(unassignedSelect).getByRole("option", { name: "-", selected: true })
    ).toBeInTheDocument()

    const teacherRow = getDesktopRow(table, "Carol Teacher")
    expect(within(teacherRow).getByRole("cell", { name: "Teacher" })).toBeInTheDocument()

    const adminRow = getDesktopRow(table, "Dan Admin")
    expect(within(adminRow).getByRole("cell", { name: "Admin" })).toBeInTheDocument()

    const roleFilter = screen.getByLabelText("Role")
    expect(within(roleFilter).getByRole("option", { name: "All" })).toHaveValue("")
    expect(within(roleFilter).getByRole("option", { name: "Student" })).toHaveValue("student")
    expect(within(roleFilter).getByRole("option", { name: "Teacher" })).toHaveValue("teacher")
    expect(within(roleFilter).getByRole("option", { name: "Admin" })).toHaveValue("admin")
  })

  it("renders mobile cards with scoped group controls, unassigned defaults, and self-delete protection", async () => {
    renderFeature()
    await screen.findByRole("table")

    const currentCard = getMobileCard("Current Admin")
    expect(
      within(currentCard).queryByRole("button", { name: /^Delete user/ })
    ).not.toBeInTheDocument()

    const studentCard = getMobileCard("Alice Student")
    const mobileDeleteButton = within(studentCard).getByRole("button", {
      name: "Delete user Alice Student",
    })
    expect(mobileDeleteButton).toHaveAttribute("aria-label", "Delete user Alice Student")
    expect(mobileDeleteButton).toHaveAttribute("title", "Delete user Alice Student")

    const mobileGroupSelect = within(studentCard).getByRole("combobox", {
      name: "Group for Alice Student",
    })
    fireEvent.change(mobileGroupSelect, { target: { value: "g2" } })

    await waitFor(() => {
      expect(apiPatchMock).toHaveBeenCalledExactlyOnceWith("/users/u-student", { group_id: "g2" })
    })

    const unassignedCard = getMobileCard("Bob Unassigned")
    const mobileUnassignedSelect = within(unassignedCard).getByRole("combobox", {
      name: "Group for Bob Unassigned",
    }) as HTMLSelectElement
    expect(mobileUnassignedSelect.selectedIndex).toBe(0)
    expect(
      within(mobileUnassignedSelect).getByRole("option", { name: "-", selected: true })
    ).toBeInTheDocument()
  })

  it("recomputes role labels and desktop table headers when the active language changes", async () => {
    const { i18n } = renderFeature()
    const table = await screen.findByRole("table")

    expect(within(table).getByRole("columnheader", { name: "Avatar" })).toBeInTheDocument()
    expect(
      within(getDesktopRow(table, "Alice Student")).getByRole("cell", { name: "Student" })
    ).toBeInTheDocument()
    expect(
      within(screen.getByLabelText("Role")).getByRole("option", { name: "Teacher" })
    ).toBeInTheDocument()

    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    expect(within(table).getByRole("columnheader", { name: "Аватар" })).toBeInTheDocument()
    expect(within(table).getByRole("columnheader", { name: "Роль" })).toBeInTheDocument()
    expect(within(table).getByRole("columnheader", { name: "Действия" })).toBeInTheDocument()
    expect(
      within(getDesktopRow(table, "Alice Student")).getByRole("cell", { name: "Студент" })
    ).toBeInTheDocument()
    expect(
      within(getDesktopRow(table, "Carol Teacher")).getByRole("cell", { name: "Преподаватель" })
    ).toBeInTheDocument()
    expect(
      within(getDesktopRow(table, "Dan Admin")).getByRole("cell", { name: "Администратор" })
    ).toBeInTheDocument()

    const ruRoleFilter = screen.getByLabelText("Роль")
    expect(within(ruRoleFilter).getByRole("option", { name: "Студент" })).toHaveValue("student")
    expect(within(ruRoleFilter).getByRole("option", { name: "Преподаватель" })).toHaveValue(
      "teacher"
    )
    expect(within(ruRoleFilter).getByRole("option", { name: "Администратор" })).toHaveValue("admin")
  })

  it("debounces name, role, and group filters and preserves active filters when group changes", async () => {
    vi.useFakeTimers()
    renderFeature()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByRole("table")).toBeInTheDocument()
    const callsAfterMount = apiGetMock.mock.calls.length

    const searchInput = screen.getByLabelText("Full name")
    fireEvent.change(searchInput, { target: { value: "Alice" } })
    // Must not dispatch an immediate network request before debounce settles.
    expect(apiGetMock.mock.calls.length).toBe(callsAfterMount)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    })
    expect(apiGetMock).toHaveBeenCalledWith(
      "/users",
      expect.objectContaining({
        params: { limit: 50, full_name: "Alice" },
      })
    )

    const roleFilter = screen.getByLabelText("Role")
    fireEvent.change(roleFilter, { target: { value: "teacher" } })
    expect(roleFilter).toHaveValue("teacher")

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    })
    expect(apiGetMock).toHaveBeenCalledWith(
      "/users",
      expect.objectContaining({
        params: { limit: 50, full_name: "Alice", role: "teacher" },
      })
    )

    const callsBeforeGroup = apiGetMock.mock.calls.length
    const groupFilter = screen.getByLabelText("Group")
    fireEvent.change(groupFilter, { target: { value: "g2" } })
    expect(groupFilter).toHaveValue("g2")
    expect(apiGetMock.mock.calls.length).toBe(callsBeforeGroup)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    })
    expect(apiGetMock).toHaveBeenCalledWith(
      "/users",
      expect.objectContaining({
        params: { limit: 50, full_name: "Alice", role: "teacher", group_id: "g2" },
      })
    )
  })

  it("shows localized delete confirmation copy, handles non-428 Axios failures as alerts, and clears busy state", async () => {
    const pendingDelete = deferred<AxiosResponse<unknown>>()
    apiDeleteMock.mockReturnValueOnce(pendingDelete.promise)

    const { user } = renderFeature()
    const table = await screen.findByRole("table")
    const studentRow = getDesktopRow(table, "Alice Student")

    await user.click(within(studentRow).getByRole("button", { name: "Delete user Alice Student" }))

    const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    expect(dialog).toHaveAccessibleDescription(/Alice Student/)
    const confirmButton = within(dialog).getByRole("button", { name: "Delete" })
    const cancelButton = within(dialog).getByRole("button", { name: "Cancel" })

    await user.click(confirmButton)
    expect(confirmButton).toBeDisabled()
    expect(confirmButton).toHaveAttribute("aria-busy", "true")
    expect(cancelButton).toBeDisabled()

    await act(async () => {
      pendingDelete.reject(makeAxiosStatusError(500, "Database unavailable"))
    })

    expect(await screen.findByRole("alert")).toHaveTextContent("An error occurred")
    expect(screen.queryByRole("dialog", { name: "Confirm it's you" })).not.toBeInTheDocument()
    expect(confirmButton).toBeEnabled()
    expect(confirmButton).toHaveAttribute("aria-busy", "false")
    expect(cancelButton).toBeEnabled()
  })

  it.each([null, "", "   "])(
    "uses email across row, card, and delete labels when full_name is %j",
    async (fullName) => {
      const unnamedUser: AdminUser = {
        id: "u-unnamed",
        full_name: fullName,
        email: "noname@example.com",
        role: "student",
        group_id: null,
        avatar_url: null,
      }
      apiGetMock.mockImplementation(async (url: string) => {
        if (url === "/users") return makeAxiosResponse([...sampleUsers, unnamedUser])
        if (url === "/groups") return makeAxiosResponse(sampleGroups)
        return makeAxiosResponse([])
      })

      const { user } = renderFeature()
      const table = await screen.findByRole("table")
      const desktopRow = getDesktopRow(table, "noname@example.com")
      expect(within(desktopRow).getAllByText("noname@example.com")).toHaveLength(2)
      expect(within(desktopRow).getByRole("img", { name: "noname@example.com" })).toHaveAttribute(
        "alt",
        "noname@example.com"
      )
      const desktopGroup = within(desktopRow).getByRole("combobox", {
        name: "Group for noname@example.com",
      })
      expect(desktopGroup).toHaveAttribute("aria-label", "Group for noname@example.com")
      const desktopDeleteButton = within(desktopRow).getByRole("button", {
        name: "Delete user noname@example.com",
      })
      expect(desktopDeleteButton).toHaveAttribute("aria-label", "Delete user noname@example.com")
      expect(desktopDeleteButton).toHaveAttribute("title", "Delete user noname@example.com")

      const mobileCard = getMobileCard("noname@example.com")
      expect(
        within(mobileCard).getByRole("heading", { level: 3, name: "noname@example.com" })
      ).toHaveAttribute("title", "noname@example.com")
      expect(within(mobileCard).getByRole("img", { name: "noname@example.com" })).toHaveAttribute(
        "alt",
        "noname@example.com"
      )
      const mobileGroup = within(mobileCard).getByRole("combobox", {
        name: "Group for noname@example.com",
      })
      expect(mobileGroup).toHaveAttribute("aria-label", "Group for noname@example.com")
      const mobileDeleteButton = within(mobileCard).getByRole("button", {
        name: "Delete user noname@example.com",
      })
      expect(mobileDeleteButton).toHaveAttribute("aria-label", "Delete user noname@example.com")
      expect(mobileDeleteButton).toHaveAttribute("title", "Delete user noname@example.com")

      await user.click(desktopDeleteButton)

      const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
      expect(dialog).toHaveAccessibleDescription(/noname@example\.com/)
    }
  )

  it("resets delete busy state on acting admin switch and ignores stale completion for the same target user", async () => {
    const firstDelete = deferred<AxiosResponse<unknown>>()
    const secondDelete = deferred<AxiosResponse<unknown>>()
    apiDeleteMock.mockReturnValueOnce(firstDelete.promise).mockReturnValueOnce(secondDelete.promise)

    const { user, rerenderWithAuth } = renderFeature({
      authValue: makeAuthValue(currentAdmin, false),
    })
    const table = await screen.findByRole("table")

    await user.click(
      within(getDesktopRow(table, "Alice Student")).getByRole("button", {
        name: "Delete user Alice Student",
      })
    )
    const firstDialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    await user.click(within(firstDialog).getByRole("button", { name: "Delete" }))
    expect(within(firstDialog).getByRole("button", { name: "Delete" })).toHaveAttribute(
      "aria-busy",
      "true"
    )

    rerenderWithAuth(makeAuthValue(nextAdmin, false))
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    // Re-open delete for the exact same user under the new admin before confirming:
    // the prior admin's in-flight scope must have been cleared.
    await user.click(
      within(getDesktopRow(table, "Alice Student")).getByRole("button", {
        name: "Delete user Alice Student",
      })
    )
    const nextDialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    const nextConfirmButton = within(nextDialog).getByRole("button", { name: "Delete" })
    expect(nextConfirmButton).toBeEnabled()
    expect(nextConfirmButton).toHaveAttribute("aria-busy", "false")

    await user.click(nextConfirmButton)
    expect(apiDeleteMock).toHaveBeenCalledTimes(2)
    expect(apiDeleteMock).toHaveBeenNthCalledWith(1, "/users/u-student")
    expect(apiDeleteMock).toHaveBeenNthCalledWith(2, "/users/u-student")
    expect(nextConfirmButton).toBeDisabled()
    expect(nextConfirmButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      firstDelete.resolve(makeAxiosResponse({ success: true }))
    })
    expect(screen.getByRole("alertdialog", { name: "Delete this user?" })).toBeInTheDocument()
    expect(nextConfirmButton).toBeDisabled()
    expect(nextConfirmButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      secondDelete.resolve(makeAxiosResponse({ success: true }))
    })
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("opens step-up MFA for group updates after auth finishes hydrating", async () => {
    const requireMfa = vi.fn().mockResolvedValue(null)
    apiPatchMock.mockRejectedValueOnce(makeAxiosStatusError(428, "Step-up required"))

    const { rerenderWithAuth } = renderFeature({
      authValue: makeAuthValue(null, true, { requireMfa }),
    })
    const table = await screen.findByRole("table")

    rerenderWithAuth(makeAuthValue(currentAdmin, false, { requireMfa }))

    const desktopStudentGroup = within(getDesktopRow(table, "Alice Student")).getByRole(
      "combobox",
      { name: "Group for Alice Student" }
    )
    fireEvent.change(desktopStudentGroup, { target: { value: "g2" } })

    expect(await screen.findByRole("dialog", { name: "Confirm it's you" })).toBeInTheDocument()
    expect(
      await screen.findByText("Couldn't request an MFA challenge. Try again later.")
    ).toBeInTheDocument()
  })

  it("opens step-up MFA for user deletion after auth finishes hydrating", async () => {
    const requireMfa = vi.fn().mockResolvedValue(null)
    apiDeleteMock.mockRejectedValueOnce(makeAxiosStatusError(428, "Step-up required"))

    const { user, rerenderWithAuth } = renderFeature({
      authValue: makeAuthValue(null, true, { requireMfa }),
    })
    const table = await screen.findByRole("table")

    rerenderWithAuth(makeAuthValue(currentAdmin, false, { requireMfa }))

    await user.click(
      within(getDesktopRow(table, "Alice Student")).getByRole("button", {
        name: "Delete user Alice Student",
      })
    )
    const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    await user.click(within(dialog).getByRole("button", { name: "Delete" }))

    expect(await screen.findByRole("dialog", { name: "Confirm it's you" })).toBeInTheDocument()
    expect(
      await screen.findByText("Couldn't request an MFA challenge. Try again later.")
    ).toBeInTheDocument()
  })

  it("shows an error alert snackbar when updating a student's group fails and auto-dismisses it", async () => {
    vi.useFakeTimers()
    apiPatchMock.mockRejectedValueOnce(makeAxiosStatusError(500, "Patch failed"))

    renderFeature()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    const table = screen.getByRole("table")
    const studentRow = getDesktopRow(table, "Alice Student")
    const desktopStudentGroup = within(studentRow).getByRole("combobox", {
      name: "Group for Alice Student",
    })
    await act(async () => {
      fireEvent.change(desktopStudentGroup, { target: { value: "g2" } })
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(screen.getByRole("alert")).toBeVisible()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("invalidates admin users and teacher accounts after deleting a user", async () => {
    const { user, queryClient } = renderFeature()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    const table = await screen.findByRole("table")

    await user.click(
      within(getDesktopRow(table, "Carol Teacher")).getByRole("button", {
        name: "Delete user Carol Teacher",
      })
    )
    const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    await user.click(within(dialog).getByRole("button", { name: "Delete" }))

    await waitFor(() => {
      expect(apiDeleteMock).toHaveBeenCalledExactlyOnceWith("/users/u-teacher")
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    })
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["admin", "users"] })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["schedule", "teacher-accounts"] })
    })
  })

  it("keeps the current table page when loading more users", async () => {
    const firstPage: AdminUser[] = Array.from({ length: 50 }, (_, index) => ({
      id: `u-${index + 1}`,
      full_name: `User ${index + 1}`,
      email: `user${index + 1}@example.edu`,
      role: "student",
      group_id: null,
      avatar_url: null,
    }))
    const secondPage: AdminUser[] = Array.from({ length: 10 }, (_, index) => ({
      id: `u-${index + 51}`,
      full_name: `User ${index + 51}`,
      email: `user${index + 51}@example.edu`,
      role: "student",
      group_id: null,
      avatar_url: null,
    }))
    let usersPageCalls = 0
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === "/groups") return makeAxiosResponse(sampleGroups)
      if (url === "/users") {
        usersPageCalls += 1
        return makeAxiosResponse(usersPageCalls === 1 ? firstPage : secondPage)
      }
      return makeAxiosResponse([])
    })

    const { user } = renderFeature()
    await screen.findByRole("table")
    expect(screen.getByText("Page 1 of 5")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Go to last page" }))
    expect(screen.getByText("Page 5 of 5")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Load more" }))
    await screen.findByText(/Page \d+ of 6/)

    expect(apiGetMock).toHaveBeenCalledWith(
      "/users",
      expect.objectContaining({
        params: { limit: 50, after_id: "u-50" },
      })
    )
    expect(screen.getByText("Page 5 of 6")).toBeInTheDocument()
  })

  it("resets back to page 1 when debounced filters change", async () => {
    const allUsers: AdminUser[] = Array.from({ length: 50 }, (_, index) => ({
      id: `u-${index + 1}`,
      full_name: `User ${index + 1}`,
      email: `user${index + 1}@example.edu`,
      role: "student",
      group_id: null,
      avatar_url: null,
    }))
    const filteredUsers = allUsers.slice(0, 25)
    apiGetMock.mockImplementation(async (url: string, config?: AxiosRequestConfig) => {
      if (url === "/groups") return makeAxiosResponse(sampleGroups)
      if (url === "/users") {
        const params = config?.params as { full_name?: string } | undefined
        return makeAxiosResponse(params?.full_name === "Alice" ? filteredUsers : allUsers)
      }
      return makeAxiosResponse([])
    })

    const { user } = renderFeature()
    expect(await screen.findByText("Page 1 of 5")).toBeInTheDocument()

    const searchInput = screen.getByLabelText("Full name")
    // Populate both filter cache slots so switching back keeps the table mounted.
    fireEvent.change(searchInput, { target: { value: "Alice" } })
    expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument()

    fireEvent.change(searchInput, { target: { value: "" } })
    expect(await screen.findByText("Page 1 of 5")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Go to last page" }))
    expect(await screen.findByText("Page 5 of 5")).toBeInTheDocument()

    fireEvent.change(searchInput, { target: { value: "Alice" } })
    expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument()
  })

  it("clamps to the new last page when deleting the final user shrinks the table", async () => {
    const allUsers: AdminUser[] = Array.from({ length: 41 }, (_, index) => ({
      id: `u-${index + 1}`,
      full_name: `User ${index + 1}`,
      email: `user${index + 1}@example.edu`,
      role: "student",
      group_id: null,
      avatar_url: null,
    }))
    let currentUsers = allUsers
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === "/groups") return makeAxiosResponse(sampleGroups)
      if (url === "/users") return makeAxiosResponse(currentUsers)
      return makeAxiosResponse([])
    })
    apiDeleteMock.mockImplementationOnce(async () => {
      currentUsers = allUsers.slice(0, 40)
      return makeAxiosResponse({ success: true })
    })

    const { user } = renderFeature()
    const table = await screen.findByRole("table")
    expect(screen.getByText("Page 1 of 5")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Go to last page" }))
    expect(screen.getByText("Page 5 of 5")).toBeInTheDocument()

    await user.click(
      within(getDesktopRow(table, "User 41")).getByRole("button", { name: "Delete user User 41" })
    )
    const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    await user.click(within(dialog).getByRole("button", { name: "Delete" }))

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    })
    expect(await screen.findByText("Page 4 of 4")).toBeInTheDocument()
    expect(apiDeleteMock).toHaveBeenCalledExactlyOnceWith("/users/u-41")
  })

  it("sets aria-sort only on sortable desktop table headers", async () => {
    renderFeature()
    const table = await screen.findByRole("table")

    expect(within(table).getByRole("columnheader", { name: "Avatar" })).not.toHaveAttribute(
      "aria-sort"
    )
    expect(within(table).getByRole("columnheader", { name: "Role" })).not.toHaveAttribute(
      "aria-sort"
    )
    expect(within(table).getByRole("columnheader", { name: "Group" })).not.toHaveAttribute(
      "aria-sort"
    )
    expect(within(table).getByRole("columnheader", { name: /Full name/ })).toHaveAttribute(
      "aria-sort",
      "none"
    )
    expect(within(table).getByRole("columnheader", { name: /Email/ })).toHaveAttribute(
      "aria-sort",
      "none"
    )
  })

  it("remounts TeacherLinksCard and clears its state when the acting admin changes", async () => {
    teacherLinksMockState.enabled = true
    const adminA = makeAuthUser("admin-1", "Admin One", "admin1@example.edu")
    const adminB = makeAuthUser("admin-2", "Admin Two", "admin2@example.edu")

    const { user, rerenderWithAuth } = renderFeature({
      authValue: makeAuthValue(adminA, false),
    })
    await screen.findByRole("table")

    await user.click(screen.getByRole("button", { name: "Trigger teacher link" }))
    expect(screen.getByRole("status")).toHaveTextContent("1 lesson linked")

    rerenderWithAuth(makeAuthValue(adminB, false))

    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("remounts TeacherLinksCard and clears its status when another tab rotates the session generation", async () => {
    teacherLinksMockState.enabled = true
    const generationKey = "ecosystem.session.generation.v1"
    const previousGeneration = window.localStorage.getItem(generationKey)
    const firstGeneration = JSON.stringify({ nonce: "gen-a", hash: null })
    const secondGeneration = JSON.stringify({ nonce: "gen-b", hash: null })
    window.localStorage.setItem(generationKey, firstGeneration)
    acceptBrowserSessionGeneration()
    try {
      const { user } = renderFeature()
      await screen.findByRole("table")

      await user.click(screen.getByRole("button", { name: "Trigger teacher link" }))
      expect(screen.getByRole("status")).toHaveTextContent("1 lesson linked")

      await act(async () => {
        window.localStorage.setItem(generationKey, secondGeneration)
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: generationKey,
            oldValue: firstGeneration,
            newValue: secondGeneration,
          })
        )
        await Promise.resolve()
      })

      expect(screen.queryByRole("status")).not.toBeInTheDocument()
    } finally {
      cleanup()
      if (previousGeneration === null) {
        window.localStorage.removeItem(generationKey)
      } else {
        window.localStorage.setItem(generationKey, previousGeneration)
      }
      await act(async () => {
        acceptBrowserSessionGeneration()
        await Promise.resolve()
      })
    }
  })

  it("clears the delete confirmation name when the acting admin changes", async () => {
    confirmDialogMockState.captureClosedMessage = true
    const { user, rerenderWithAuth } = renderFeature({
      authValue: makeAuthValue(currentAdmin, false),
    })
    const table = await screen.findByRole("table")

    await user.click(
      within(getDesktopRow(table, "Alice Student")).getByRole("button", {
        name: "Delete user Alice Student",
      })
    )
    const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    expect(dialog).toHaveAccessibleDescription(/Alice Student/)

    rerenderWithAuth(makeAuthValue(nextAdmin, false))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByTestId("closed-confirm-dialog-message")).not.toHaveTextContent(
      /Alice Student/
    )
  })

  it("refreshes the list when a superseded group change is saved and the newer one fails", async () => {
    const firstPatch = deferred<AxiosResponse<unknown>>()
    const secondPatch = deferred<AxiosResponse<unknown>>()
    apiPatchMock.mockReturnValueOnce(firstPatch.promise).mockReturnValueOnce(secondPatch.promise)

    const { queryClient } = renderFeature()
    const table = await screen.findByRole("table")
    const groupSelect = within(getDesktopRow(table, "Alice Student")).getByRole("combobox", {
      name: "Group for Alice Student",
    })
    await within(groupSelect).findByRole("option", { name: "Beta" })

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    fireEvent.change(groupSelect, { target: { value: "g2" } })
    fireEvent.change(groupSelect, { target: { value: "" } })
    await act(async () => {
      secondPatch.reject(makeAxiosStatusError(500, "Database unavailable"))
      await secondPatch.promise.catch(() => undefined)
    })
    expect(invalidateSpy).not.toHaveBeenCalled()

    await act(async () => {
      firstPatch.resolve(makeAxiosResponse({ success: true }))
      await firstPatch.promise
    })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["admin", "users"] })
  })

  it("does not invalidate queries when a group change resolves after session epoch invalidation", async () => {
    const pendingPatch = deferred<AxiosResponse<unknown>>()
    apiPatchMock.mockReturnValueOnce(pendingPatch.promise)

    const { queryClient } = renderFeature()
    const table = await screen.findByRole("table")
    const groupSelect = within(getDesktopRow(table, "Alice Student")).getByRole("combobox", {
      name: "Group for Alice Student",
    })
    await within(groupSelect).findByRole("option", { name: "Beta" })

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    fireEvent.change(groupSelect, { target: { value: "g2" } })
    expect(apiPatchMock).toHaveBeenCalledExactlyOnceWith("/users/u-student", { group_id: "g2" })

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      pendingPatch.resolve(makeAxiosResponse({ success: true }))
      await pendingPatch.promise
    })

    expect(invalidateSpy).not.toHaveBeenCalled()
  })

  it("does not open step-up MFA when a group change fails with HTTP 428 after session epoch invalidation", async () => {
    const requireMfa = vi.fn().mockResolvedValue(null)
    const pendingPatch = deferred<AxiosResponse<unknown>>()
    apiPatchMock.mockReturnValueOnce(pendingPatch.promise)

    renderFeature({
      authValue: makeAuthValue(currentAdmin, false, { requireMfa }),
    })
    const table = await screen.findByRole("table")
    const groupSelect = within(getDesktopRow(table, "Alice Student")).getByRole("combobox", {
      name: "Group for Alice Student",
    })
    await within(groupSelect).findByRole("option", { name: "Beta" })

    fireEvent.change(groupSelect, { target: { value: "g2" } })
    expect(apiPatchMock).toHaveBeenCalledExactlyOnceWith("/users/u-student", { group_id: "g2" })

    await act(async () => {
      invalidateSessionEpoch()
      pendingPatch.reject(makeAxiosStatusError(428, "Step-up required"))
      await pendingPatch.promise.catch(() => undefined)
    })

    expect(screen.queryByRole("dialog", { name: "Confirm it's you" })).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(requireMfa).not.toHaveBeenCalled()
  })

  it("does not invalidate queries when a user deletion resolves after session epoch invalidation", async () => {
    const pendingDelete = deferred<AxiosResponse<unknown>>()
    apiDeleteMock.mockReturnValueOnce(pendingDelete.promise)

    const { user, queryClient } = renderFeature()
    const table = await screen.findByRole("table")
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    await user.click(
      within(getDesktopRow(table, "Alice Student")).getByRole("button", {
        name: "Delete user Alice Student",
      })
    )
    const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    await user.click(within(dialog).getByRole("button", { name: "Delete" }))
    expect(apiDeleteMock).toHaveBeenCalledExactlyOnceWith("/users/u-student")

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      pendingDelete.resolve(makeAxiosResponse({ success: true }))
      await pendingDelete.promise
    })

    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("does not show an error alert when a user deletion fails with HTTP 500 after session epoch invalidation", async () => {
    const pendingDelete = deferred<AxiosResponse<unknown>>()
    apiDeleteMock.mockReturnValueOnce(pendingDelete.promise)

    const { user } = renderFeature()
    const table = await screen.findByRole("table")

    await user.click(
      within(getDesktopRow(table, "Alice Student")).getByRole("button", {
        name: "Delete user Alice Student",
      })
    )
    const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    await user.click(within(dialog).getByRole("button", { name: "Delete" }))
    expect(apiDeleteMock).toHaveBeenCalledExactlyOnceWith("/users/u-student")

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      pendingDelete.reject(makeAxiosStatusError(500, "Database unavailable"))
      await pendingDelete.promise.catch(() => undefined)
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("closes the delete dialog and skips invalidation when another tab rotates the session generation", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    const previousGeneration = window.localStorage.getItem(generationKey)
    const firstGeneration = JSON.stringify({ nonce: "gen-a", hash: null })
    const secondGeneration = JSON.stringify({ nonce: "gen-b", hash: null })
    window.localStorage.setItem(generationKey, firstGeneration)
    acceptBrowserSessionGeneration()
    try {
      const pendingDelete = deferred<AxiosResponse<unknown>>()
      apiDeleteMock.mockReturnValueOnce(pendingDelete.promise)

      const { user, queryClient } = renderFeature()
      const table = await screen.findByRole("table")
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

      await user.click(
        within(getDesktopRow(table, "Alice Student")).getByRole("button", {
          name: "Delete user Alice Student",
        })
      )
      const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
      await user.click(within(dialog).getByRole("button", { name: "Delete" }))
      expect(apiDeleteMock).toHaveBeenCalledExactlyOnceWith("/users/u-student")

      await act(async () => {
        window.localStorage.setItem(generationKey, secondGeneration)
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: generationKey,
            oldValue: firstGeneration,
            newValue: secondGeneration,
          })
        )
        await Promise.resolve()
      })
      await act(async () => {
        pendingDelete.resolve(makeAxiosResponse({ success: true }))
        await pendingDelete.promise
      })

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(invalidateSpy).not.toHaveBeenCalled()
    } finally {
      cleanup()
      if (previousGeneration === null) {
        window.localStorage.removeItem(generationKey)
      } else {
        window.localStorage.setItem(generationKey, previousGeneration)
      }
      await act(async () => {
        acceptBrowserSessionGeneration()
        await Promise.resolve()
      })
    }
  })

  it("ignores a duplicate synchronous confirm click while deleting a user", async () => {
    const pendingDelete = deferred<AxiosResponse<unknown>>()
    apiDeleteMock
      .mockReturnValueOnce(pendingDelete.promise)
      .mockRejectedValueOnce(makeAxiosStatusError(404, "Not found"))

    const { user, queryClient } = renderFeature()
    const table = await screen.findByRole("table")
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    await user.click(
      within(getDesktopRow(table, "Alice Student")).getByRole("button", {
        name: "Delete user Alice Student",
      })
    )
    const dialog = screen.getByRole("alertdialog", { name: "Delete this user?" })
    const confirmButton = within(dialog).getByRole("button", { name: "Delete" })

    act(() => {
      fireEvent.click(confirmButton)
      fireEvent.click(confirmButton)
    })

    expect(apiDeleteMock).toHaveBeenCalledExactlyOnceWith("/users/u-student")

    await act(async () => {
      pendingDelete.resolve(makeAxiosResponse({ success: true }))
      await pendingDelete.promise
    })

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["admin", "users"] })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
