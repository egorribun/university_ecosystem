import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AxiosError } from "axios"
import type { ChangeEventHandler, ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AdminUsersFeature } from "../AdminUsersFeature"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock("@/hooks/useDebounced", () => ({
  useDebounced: <T,>(value: T) => value,
}))

// The teacher names card has its own tests and its own requests.
vi.mock("../components/TeacherLinksCard", () => ({ TeacherLinksCard: () => null }))

vi.mock("@/api/client", () => ({
  default: {
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock("@/api/hooks/adminUsers", () => ({
  useAdminUsersQuery: vi.fn(),
  useAdminGroupsQuery: vi.fn(),
  invalidateAllAdminUsers: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: vi.fn(),
}))

vi.mock("@/utils/avatar", () => ({
  buildAvatarUrl: (url: string | null, id: string) => url ?? `/avatar/${id}`,
}))

vi.mock("@/components/settings", () => ({
  Alert: ({ children }: { children: ReactNode }) => <div role="alert">{children}</div>,
  Snackbar: ({
    open,
    message,
    severity,
    anchorOrigin,
    children,
  }: {
    open: boolean
    message: string
    severity?: string
    anchorOrigin?: { vertical: string; horizontal: string }
    children: ReactNode
  }) =>
    open ? (
      <div
        data-testid="users-snackbar"
        data-message={message}
        data-severity={severity}
        data-anchor={`${anchorOrigin?.vertical} ${anchorOrigin?.horizontal}`}
      >
        {children}
      </div>
    ) : null,
  Avatar: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
  SectionCard: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  TextField: ({
    id,
    label,
    value,
    onChange,
  }: {
    id: string
    label: string
    value: string
    onChange: ChangeEventHandler<HTMLInputElement>
  }) => (
    <label htmlFor={id}>
      {label}
      <input id={id} value={value} onChange={onChange} />
    </label>
  ),
}))

vi.mock("@/components/ui/data-table/DataTableColumnHeader", () => ({
  DataTableColumnHeader: ({ title }: { title: string }) => <span>{title}</span>,
}))

vi.mock("@/components/ui/data-table/DataTable", () => ({
  DataTable: ({
    columns,
    data,
  }: {
    columns: Array<{
      header?: ReactNode | ((context: unknown) => ReactNode)
      cell?: (context: unknown) => ReactNode
    }>
    data: unknown[]
  }) => (
    <div data-testid="admin-users-table">
      <div data-testid="admin-users-headers">
        {columns.map((column, index) => (
          <div key={index}>
            {typeof column.header === "function"
              ? (column.header as (context: unknown) => ReactNode)({ column: {} })
              : column.header}
          </div>
        ))}
      </div>
      {data.map((user) => {
        const record = user as Record<string, unknown>
        const row = {
          original: user,
          getValue: (key: string) => record[key],
        }
        return (
          <div key={String(record.id)} data-testid={`admin-users-row-${String(record.id)}`}>
            {columns.map((column, index) => (
              <div key={index}>{column.cell?.({ row })}</div>
            ))}
          </div>
        )
      })}
    </div>
  ),
}))

vi.mock("@/components/mfa/StepUpDialog", () => ({
  StepUpDialog: ({ onClose, onCompleted }: { onClose: () => void; onCompleted: () => void }) => (
    <div data-testid="step-up-dialog">
      <button type="button" onClick={onCompleted}>
        step-up-complete
      </button>
      <button type="button" onClick={onClose}>
        step-up-close
      </button>
    </div>
  ),
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
    onCancel,
    isLoading,
  }: {
    open: boolean
    onConfirm: () => void
    onCancel: () => void
    isLoading: boolean
  }) =>
    open ? (
      <div role="dialog" aria-busy={isLoading}>
        <button type="button" onClick={onConfirm}>
          confirm-delete
        </button>
        <button type="button" onClick={onCancel}>
          cancel-delete
        </button>
      </div>
    ) : null,
}))

import api from "@/api/client"
import {
  invalidateAllAdminUsers,
  useAdminGroupsQuery,
  useAdminUsersQuery,
} from "@/api/hooks/adminUsers"
import { useAuth } from "@/contexts/AuthContext"

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = (value) => resolvePromise(value)
    reject = (reason) => rejectPromise(reason)
  })
  return { promise, resolve, reject }
}

const apiPatchMock = vi.mocked(api.patch)
const apiDeleteMock = vi.mocked(api.delete)
const invalidateMock = vi.mocked(invalidateAllAdminUsers)
const usersQueryMock = vi.mocked(useAdminUsersQuery)
const groupsQueryMock = vi.mocked(useAdminGroupsQuery)
const authMock = vi.mocked(useAuth)

const users = [
  {
    id: "u-current",
    full_name: "Current Admin",
    email: "current@example.test",
    role: "admin",
    group_id: null,
    avatar_url: null,
  },
  {
    id: "u-student",
    full_name: "Student",
    email: "student@example.test",
    role: "student",
    group_id: "g1",
    avatar_url: null,
  },
  {
    id: "u-student-empty",
    full_name: "Unassigned Student",
    email: "empty@example.test",
    role: "student",
    group_id: null,
    avatar_url: null,
  },
  {
    id: "u-teacher",
    full_name: "Teacher",
    email: "teacher@example.test",
    role: "teacher",
    group_id: null,
    avatar_url: null,
  },
  {
    id: "u-admin",
    full_name: "Other Admin",
    email: "admin@example.test",
    role: "admin",
    group_id: null,
    avatar_url: null,
  },
]

const groups = [
  { id: "g1", name: "Group One" },
  { id: "g2", name: "Group Two" },
]

const renderFeature = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <AdminUsersFeature />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  usersQueryMock.mockReturnValue({ data: users } as never)
  groupsQueryMock.mockReturnValue({ data: groups } as never)
  authMock.mockReturnValue({ user: { id: "u-current", role: "admin" } } as never)
  apiPatchMock.mockResolvedValue({} as never)
  apiDeleteMock.mockResolvedValue({} as never)
  invalidateMock.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("AdminUsersFeature closure", () => {
  it("handles filters, group assignments, and both empty/non-empty group values", async () => {
    renderFeature()

    fireEvent.change(screen.getByLabelText("users.filters.fullName"), {
      target: { value: "Student" },
    })
    fireEvent.change(screen.getByLabelText("users.filters.group"), {
      target: { value: "g2" },
    })
    fireEvent.change(screen.getByLabelText("users.filters.role"), {
      target: { value: "teacher" },
    })

    const studentGroups = screen
      .getAllByRole("combobox")
      .filter((element) => (element as HTMLSelectElement).value === "g1")
    expect(studentGroups).toHaveLength(2)
    const studentGroup = studentGroups[0]

    fireEvent.change(studentGroup!, { target: { value: "g2" } })
    await waitFor(() => {
      expect(apiPatchMock).toHaveBeenCalledWith("/users/u-student", { group_id: "g2" })
    })
    await waitFor(() => expect(invalidateMock).toHaveBeenCalled())

    // The second student select is the mobile-card renderer and has a
    // separate callback closure from the desktop table cell.
    fireEvent.change(studentGroups[1]!, { target: { value: "g2" } })
    await waitFor(() =>
      expect(apiPatchMock).toHaveBeenCalledWith("/users/u-student", { group_id: "g2" })
    )

    fireEvent.change(studentGroup!, { target: { value: "" } })
    await waitFor(() => {
      expect(apiPatchMock).toHaveBeenLastCalledWith("/users/u-student", { group_id: null })
    })
  })

  it("names each group select after its user and aligns the name filter with the selects", () => {
    renderFeature()

    // One select per student in the table and one in the mobile card.
    const named = screen.getAllByRole("combobox", { name: "users.table.groupFor" })
    expect(named).toHaveLength(4)
    expect(screen.getByLabelText("users.filters.fullName")).toHaveClass("w-full", "min-h-11")
    expect(screen.getByText("users.filters.fullName")).toHaveClass("text-text-secondary")
  })

  it("marks the unassigned group option as selected in server-rendered desktop and mobile selects", () => {
    const unassignedStudent = users.find((user) => user.id === "u-student-empty")
    if (!unassignedStudent) throw new Error("Missing unassigned student fixture")
    usersQueryMock.mockReturnValue({ data: [unassignedStudent] } as never)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    try {
      const html = renderToString(
        <QueryClientProvider client={client}>
          <AdminUsersFeature />
        </QueryClientProvider>
      )
      const doc = new DOMParser().parseFromString(html, "text/html")
      const desktopSelect = doc.querySelector(
        '[data-testid="admin-users-row-u-student-empty"] select'
      )
      const studentSelects = Array.from(
        doc.querySelectorAll('select[aria-label="users.table.groupFor"]')
      )

      expect(desktopSelect).not.toBeNull()
      expect(studentSelects).toHaveLength(2)
      expect(studentSelects[0]).toBe(desktopSelect)

      for (const select of studentSelects) {
        const selectedOption = select.querySelector("option[selected]")
        expect(selectedOption).not.toBeNull()
        expect(selectedOption?.getAttribute("value")).toBe("")
        expect(selectedOption?.textContent).toBe("-")
      }
    } finally {
      client.clear()
    }
  })

  it("shows loading, failed and empty user lists as such", () => {
    usersQueryMock.mockReturnValue({ data: undefined, isPending: true } as never)
    const { unmount } = renderFeature()
    expect(screen.getByRole("status")).toHaveTextContent("common:loading")
    expect(screen.queryByTestId("admin-users-table")).not.toBeInTheDocument()
    unmount()

    usersQueryMock.mockReturnValue({ data: undefined, isPending: false, isError: true } as never)
    const failed = renderFeature()
    expect(screen.getByRole("alert")).toHaveTextContent("users.loadError")
    expect(screen.queryByTestId("admin-users-table")).not.toBeInTheDocument()
    failed.unmount()

    // Rows already loaded stay on screen when a later refresh fails.
    usersQueryMock.mockReturnValue({ data: users, isPending: false, isError: true } as never)
    const stale = renderFeature()
    expect(screen.getByTestId("admin-users-table")).toBeInTheDocument()
    expect(screen.queryByText("users.loadError")).not.toBeInTheDocument()
    stale.unmount()

    usersQueryMock.mockReturnValue({ data: [], isPending: false } as never)
    renderFeature()
    expect(screen.getByTestId("admin-users-table")).toBeInTheDocument()
    // The mobile list has no table to say so.
    expect(screen.getByText("common:noResults")).toBeInTheDocument()
  })

  it("shows an error alert, disables group selects, and preserves assigned group values when groups fail to load", () => {
    groupsQueryMock.mockReturnValue({ data: undefined, isError: true } as never)
    renderFeature()

    expect(screen.getByRole("alert")).toHaveTextContent("users.groupsLoadError")

    const groupFilter = screen.getByLabelText("users.filters.group")
    expect(groupFilter).toHaveAttribute("id", "group-filter")
    expect(groupFilter).toBeDisabled()

    const desktopAssigned = within(screen.getByTestId("admin-users-row-u-student")).getByRole(
      "combobox"
    ) as HTMLSelectElement
    const desktopUnassigned = within(
      screen.getByTestId("admin-users-row-u-student-empty")
    ).getByRole("combobox") as HTMLSelectElement

    const assignedCard = screen.getByRole("heading", { level: 3, name: "Student" }).parentElement
    const unassignedCard = screen.getByRole("heading", {
      level: 3,
      name: "Unassigned Student",
    }).parentElement
    if (!assignedCard || !unassignedCard) {
      throw new Error("Missing mobile card containers")
    }
    const mobileAssigned = within(assignedCard).getByRole("combobox") as HTMLSelectElement
    const mobileUnassigned = within(unassignedCard).getByRole("combobox") as HTMLSelectElement

    expect(desktopAssigned).toBeDisabled()
    expect(desktopUnassigned).toBeDisabled()
    expect(mobileAssigned).toBeDisabled()
    expect(mobileUnassigned).toBeDisabled()

    expect(desktopAssigned.selectedIndex).toBeGreaterThanOrEqual(0)
    expect(desktopAssigned).toHaveValue("g1")
    expect(mobileAssigned.selectedIndex).toBeGreaterThanOrEqual(0)
    expect(mobileAssigned).toHaveValue("g1")
  })

  it("keeps stale groups usable without an error alert when a groups refresh fails", () => {
    groupsQueryMock.mockReturnValue({ data: groups, isError: true } as never)
    renderFeature()

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("users.groupsLoadError")).not.toBeInTheDocument()

    const groupFilter = screen.getByLabelText("users.filters.group")
    expect(groupFilter).toHaveAttribute("id", "group-filter")
    expect(groupFilter).toBeEnabled()

    const studentSelects = screen.getAllByRole("combobox", { name: "users.table.groupFor" })
    expect(studentSelects).toHaveLength(4)
    for (const select of studentSelects) {
      expect(select).toBeEnabled()
    }

    const desktopAssigned = within(screen.getByTestId("admin-users-row-u-student")).getByRole(
      "combobox"
    )
    expect(desktopAssigned).toHaveValue("g1")
  })

  it("offers the next page only while the API has more users", () => {
    const fetchNextPage = vi.fn().mockResolvedValue(undefined)
    usersQueryMock.mockReturnValue({
      data: users,
      isPending: false,
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage,
    } as never)
    const { unmount } = renderFeature()
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.loadMore" }))
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
    unmount()

    // While the next page loads, the button is busy and a click does nothing.
    usersQueryMock.mockReturnValue({
      data: users,
      isPending: false,
      hasNextPage: true,
      isFetchingNextPage: true,
      fetchNextPage,
    } as never)
    const loading = renderFeature()
    const busyButton = screen.getByRole("button", { name: "common:buttons.loadMore" })
    expect(busyButton).toHaveAttribute("aria-busy", "true")
    fireEvent.click(busyButton)
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
    loading.unmount()

    // A failed next page keeps the loaded rows, says so and can be retried.
    usersQueryMock.mockReturnValue({
      data: users,
      isPending: false,
      isError: true,
      isFetchNextPageError: true,
      hasNextPage: true,
      fetchNextPage,
    } as never)
    const failed = renderFeature()
    expect(screen.getByTestId("admin-users-table")).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent("common:errors.generic")
    expect(screen.getByRole("button", { name: "common:buttons.loadMore" })).toBeInTheDocument()
    failed.unmount()

    usersQueryMock.mockReturnValue({ data: users, isPending: false, hasNextPage: false } as never)
    renderFeature()
    expect(
      screen.queryByRole("button", { name: "common:buttons.loadMore" })
    ).not.toBeInTheDocument()
  })

  it("opens, confirms, and closes the delete dialog with invalidation", async () => {
    renderFeature()

    const deleteButtons = screen.getAllByRole("button", { name: "users.table.deleteUserFor" })
    expect(deleteButtons.length).toBeGreaterThan(0)
    fireEvent.click(deleteButtons[0]!)

    expect(screen.getByRole("dialog")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))

    await waitFor(() => {
      expect(apiDeleteMock).toHaveBeenCalledWith("/users/u-student")
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    })
    expect(invalidateMock).toHaveBeenCalled()

    // Exercise the mobile-card delete callback and the dialog cancel path.
    const mobileDeleteButton = screen
      .getAllByRole("button", { name: "users.table.deleteUserFor" })
      .at(-1)
    expect(mobileDeleteButton).toBeDefined()
    fireEvent.click(mobileDeleteButton!)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "cancel-delete" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })
})

describe("AdminUsersFeature mutation failure feedback", () => {
  it("announces a localized group assignment failure without invalidating users", async () => {
    apiPatchMock.mockRejectedValueOnce(new Error("upstream detail"))
    renderFeature()

    const studentGroup = screen
      .getAllByRole("combobox")
      .find((element) => (element as HTMLSelectElement).value === "g1")
    expect(studentGroup).toBeDefined()
    fireEvent.change(studentGroup!, { target: { value: "g2" } })

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("common:errors.generic")
    expect(alert).not.toHaveTextContent("upstream detail")
    // The toast is an error: its alert announces it, so the Snackbar's polite
    // region stays empty and the failure is heard once.
    const snackbar = screen.getByTestId("users-snackbar")
    expect(snackbar).toHaveAttribute("data-severity", "error")
    expect(snackbar).toHaveAttribute("data-message", "common:errors.generic")
    expect(snackbar).toHaveAttribute("data-anchor", "bottom center")
    expect(invalidateMock).not.toHaveBeenCalled()
    const dismissButton = screen.getByRole("button", { name: "common:buttons.close" })
    expect(dismissButton).toHaveClass("min-h-[44px]", "min-w-[44px]")
    fireEvent.click(dismissButton)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("ignores an older group failure after a newer group update succeeds", async () => {
    const firstRequest = createDeferred<unknown>()
    const secondRequest = createDeferred<unknown>()
    apiPatchMock
      .mockReturnValueOnce(firstRequest.promise as never)
      .mockReturnValueOnce(secondRequest.promise as never)
    renderFeature()

    const studentGroup = screen
      .getAllByRole("combobox")
      .find((element) => (element as HTMLSelectElement).value === "g1")
    expect(studentGroup).toBeDefined()
    fireEvent.change(studentGroup!, { target: { value: "g2" } })
    fireEvent.change(studentGroup!, { target: { value: "" } })
    expect(apiPatchMock).toHaveBeenCalledTimes(2)

    await act(async () => {
      secondRequest.resolve({})
      await secondRequest.promise
    })
    await waitFor(() => expect(invalidateMock).toHaveBeenCalledTimes(1))

    await act(async () => {
      firstRequest.reject(new Error("stale upstream detail"))
      await firstRequest.promise.catch(() => undefined)
    })

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(invalidateMock).toHaveBeenCalledTimes(1)
  })

  it("keeps errors scoped to each user and group field", async () => {
    const olderUserRequest = createDeferred<unknown>()
    const newerUserRequest = createDeferred<unknown>()
    const nextNewerUserRequest = createDeferred<unknown>()
    const retryNewerUserRequest = createDeferred<unknown>()
    apiPatchMock
      .mockReturnValueOnce(olderUserRequest.promise as never)
      .mockReturnValueOnce(newerUserRequest.promise as never)
      .mockReturnValueOnce(nextNewerUserRequest.promise as never)
      .mockReturnValueOnce(retryNewerUserRequest.promise as never)
    renderFeature()

    const olderUserGroup = within(screen.getByTestId("admin-users-row-u-student")).getByRole(
      "combobox"
    )
    const newerUserGroup = within(screen.getByTestId("admin-users-row-u-student-empty")).getByRole(
      "combobox"
    )
    fireEvent.change(olderUserGroup, { target: { value: "g2" } })
    fireEvent.change(newerUserGroup, { target: { value: "g2" } })

    await act(async () => {
      newerUserRequest.resolve({})
      await newerUserRequest.promise
    })
    await waitFor(() => expect(invalidateMock).toHaveBeenCalledTimes(1))

    await act(async () => {
      olderUserRequest.reject(new Error("older user failure"))
      await olderUserRequest.promise.catch(() => undefined)
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("common:errors.generic")

    fireEvent.change(
      within(screen.getByTestId("admin-users-row-u-student-empty")).getByRole("combobox"),
      {
        target: { value: "g1" },
      }
    )
    expect(screen.getByRole("alert")).toBeInTheDocument()
    await act(async () => {
      nextNewerUserRequest.reject(new Error("newer user failure"))
      await nextNewerUserRequest.promise.catch(() => undefined)
    })
    expect(screen.getAllByRole("alert")).toHaveLength(1)

    fireEvent.change(
      within(screen.getByTestId("admin-users-row-u-student-empty")).getByRole("combobox"),
      { target: { value: "g2" } }
    )
    expect(screen.getByRole("alert")).toBeInTheDocument()
    await act(async () => {
      retryNewerUserRequest.resolve({})
      await retryNewerUserRequest.promise
    })
    expect(screen.getByRole("alert")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.close" }))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("waits for the latest same-user group update before showing a failure", async () => {
    const firstRequest = createDeferred<unknown>()
    const secondRequest = createDeferred<unknown>()
    apiPatchMock
      .mockReturnValueOnce(firstRequest.promise as never)
      .mockReturnValueOnce(secondRequest.promise as never)
    renderFeature()

    const studentGroup = within(screen.getByTestId("admin-users-row-u-student")).getByRole(
      "combobox"
    )
    fireEvent.change(studentGroup, { target: { value: "g2" } })
    fireEvent.change(studentGroup, { target: { value: "" } })

    await act(async () => {
      firstRequest.reject(new Error("stale upstream detail"))
      await firstRequest.promise.catch(() => undefined)
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      secondRequest.reject(new Error("latest upstream detail"))
      await secondRequest.promise.catch(() => undefined)
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("common:errors.generic")
  })

  it("resets mutation feedback and pending delete state when the acting admin changes", async () => {
    const pendingDeleteForPreviousAdmin = createDeferred<unknown>()
    const pendingDeleteForCurrentAdmin = createDeferred<unknown>()
    apiPatchMock.mockRejectedValueOnce(new Error("old admin failure"))
    apiDeleteMock
      .mockReturnValueOnce(pendingDeleteForPreviousAdmin.promise as never)
      .mockReturnValueOnce(pendingDeleteForCurrentAdmin.promise as never)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <AdminUsersFeature />
      </QueryClientProvider>
    )

    const studentGroup = within(screen.getByTestId("admin-users-row-u-student")).getByRole(
      "combobox"
    )
    fireEvent.change(studentGroup, { target: { value: "g2" } })
    expect(await screen.findByRole("alert")).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole("button", { name: "users.table.deleteUserFor" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-busy", "true")

    authMock.mockReturnValue({ user: { id: "u-next-admin", role: "admin" } } as never)
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <AdminUsersFeature />
      </QueryClientProvider>
    )
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    })

    // The new acting admin can start deleting the same target before the old
    // admin's request completes. The old completion must not close this dialog.
    fireEvent.click(screen.getAllByRole("button", { name: "users.table.deleteUserFor" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))
    expect(apiDeleteMock).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      pendingDeleteForPreviousAdmin.resolve({})
      await pendingDeleteForPreviousAdmin.promise
    })
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-busy", "true")
    expect(invalidateMock).not.toHaveBeenCalled()

    await act(async () => {
      pendingDeleteForCurrentAdmin.resolve({})
      await pendingDeleteForCurrentAdmin.promise
    })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(invalidateMock).toHaveBeenCalledTimes(1)
  })

  it("keeps another user's delete dialog and pending state when a delete completes", async () => {
    const firstDelete = createDeferred<unknown>()
    const secondDelete = createDeferred<unknown>()
    apiDeleteMock
      .mockReturnValueOnce(firstDelete.promise as never)
      .mockReturnValueOnce(secondDelete.promise as never)
    renderFeature()

    fireEvent.click(
      within(screen.getByTestId("admin-users-row-u-student")).getByRole("button", {
        name: "users.table.deleteUserFor",
      })
    )
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-busy", "true")

    fireEvent.click(
      within(screen.getByTestId("admin-users-row-u-student-empty")).getByRole("button", {
        name: "users.table.deleteUserFor",
      })
    )
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))
    expect(apiDeleteMock).toHaveBeenNthCalledWith(1, "/users/u-student")
    expect(apiDeleteMock).toHaveBeenNthCalledWith(2, "/users/u-student-empty")
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      firstDelete.resolve({})
      await firstDelete.promise
    })
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-busy", "true")
    expect(invalidateMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      secondDelete.resolve({})
      await secondDelete.promise
    })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(invalidateMock).toHaveBeenCalledTimes(2)
  })

  it("announces a localized delete failure and leaves the confirmation available to retry", async () => {
    apiDeleteMock.mockRejectedValueOnce(new Error("upstream detail"))
    renderFeature()

    fireEvent.click(screen.getAllByRole("button", { name: "users.table.deleteUserFor" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("common:errors.generic")
    expect(alert).not.toHaveTextContent("upstream detail")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(invalidateMock).not.toHaveBeenCalled()

    apiDeleteMock.mockResolvedValueOnce({} as never)
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))

    await waitFor(() => {
      expect(apiDeleteMock).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    })
    expect(apiDeleteMock).toHaveBeenNthCalledWith(1, "/users/u-student")
    expect(apiDeleteMock).toHaveBeenNthCalledWith(2, "/users/u-student")
    expect(invalidateMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})

describe("AdminUsersFeature MFA step-up", () => {
  const stepUpRequired = () =>
    new AxiosError("step-up required", "ERR_BAD_REQUEST", undefined, undefined, {
      status: 428,
      statusText: "Precondition Required",
      headers: {},
      config: {} as never,
      data: { code: "mfa_step_up_required" },
    })
  const studentSelect = () =>
    within(screen.getByTestId("admin-users-row-u-student")).getByRole("combobox")

  it("verifies MFA and repeats a group change the API refused with 428", async () => {
    apiPatchMock.mockRejectedValueOnce(stepUpRequired())
    renderFeature()

    fireEvent.change(studentSelect(), { target: { value: "g2" } })

    expect(await screen.findByTestId("step-up-dialog")).toBeInTheDocument()
    expect(apiPatchMock).toHaveBeenCalledTimes(1)
    // The refusal is not a failure: no error is announced while MFA is pending.
    expect(screen.queryByTestId("users-snackbar")).not.toBeInTheDocument()
    expect(invalidateMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "step-up-complete" }))

    await waitFor(() => expect(apiPatchMock).toHaveBeenCalledTimes(2))
    expect(apiPatchMock).toHaveBeenNthCalledWith(2, "/users/u-student", { group_id: "g2" })
    await waitFor(() => expect(invalidateMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId("step-up-dialog")).not.toBeInTheDocument()
    expect(screen.queryByTestId("users-snackbar")).not.toBeInTheDocument()
  })

  it("reports a group change that is still refused after verification instead of looping", async () => {
    apiPatchMock.mockRejectedValue(stepUpRequired())
    renderFeature()

    fireEvent.change(studentSelect(), { target: { value: "g2" } })
    fireEvent.click(await screen.findByRole("button", { name: "step-up-complete" }))

    expect(await screen.findByTestId("users-snackbar")).toHaveAttribute(
      "data-message",
      "common:errors.generic"
    )
    expect(apiPatchMock).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("step-up-dialog")).not.toBeInTheDocument()
    expect(invalidateMock).not.toHaveBeenCalled()
  })

  it("drops the pending change when the verification dialog is closed", async () => {
    apiPatchMock.mockRejectedValueOnce(stepUpRequired())
    renderFeature()

    fireEvent.change(studentSelect(), { target: { value: "g2" } })
    fireEvent.click(await screen.findByRole("button", { name: "step-up-close" }))

    await waitFor(() => expect(screen.queryByTestId("step-up-dialog")).not.toBeInTheDocument())
    expect(apiPatchMock).toHaveBeenCalledTimes(1)
    expect(invalidateMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId("users-snackbar")).not.toBeInTheDocument()
  })

  it("verifies MFA for a confirmed deletion and repeats it without asking again", async () => {
    apiDeleteMock.mockRejectedValueOnce(stepUpRequired())
    renderFeature()

    fireEvent.click(screen.getAllByRole("button", { name: "users.table.deleteUserFor" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))

    expect(await screen.findByTestId("step-up-dialog")).toBeInTheDocument()
    // The confirmation is closed; it is not asked a second time.
    expect(screen.queryByRole("button", { name: "confirm-delete" })).not.toBeInTheDocument()
    expect(apiDeleteMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("users-snackbar")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "step-up-complete" }))

    await waitFor(() => expect(apiDeleteMock).toHaveBeenCalledTimes(2))
    expect(apiDeleteMock).toHaveBeenNthCalledWith(1, "/users/u-student")
    expect(apiDeleteMock).toHaveBeenNthCalledWith(2, "/users/u-student")
    await waitFor(() => expect(invalidateMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId("step-up-dialog")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "confirm-delete" })).not.toBeInTheDocument()
  })

  it("reports a deletion that is still refused after verification instead of looping", async () => {
    apiDeleteMock.mockRejectedValue(stepUpRequired())
    renderFeature()

    fireEvent.click(screen.getAllByRole("button", { name: "users.table.deleteUserFor" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))
    fireEvent.click(await screen.findByRole("button", { name: "step-up-complete" }))

    expect(await screen.findByTestId("users-snackbar")).toBeInTheDocument()
    expect(apiDeleteMock).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("step-up-dialog")).not.toBeInTheDocument()
    expect(invalidateMock).not.toHaveBeenCalled()
  })

  it("keeps another user's pending deletion open when a step-up retry starts", async () => {
    const firstDelete = createDeferred<unknown>()
    apiDeleteMock.mockReturnValueOnce(firstDelete.promise as never)
    renderFeature()

    fireEvent.click(screen.getAllByRole("button", { name: "users.table.deleteUserFor" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))
    // While that deletion is in flight the administrator opens another account.
    fireEvent.click(
      within(screen.getByTestId("admin-users-row-u-student-empty")).getByRole("button", {
        name: "users.table.deleteUserFor",
      })
    )

    await act(async () => {
      firstDelete.reject(stepUpRequired())
      await firstDelete.promise.catch(() => undefined)
    })
    expect(await screen.findByTestId("step-up-dialog")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "confirm-delete" })).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "step-up-complete" }))

    await waitFor(() => expect(apiDeleteMock).toHaveBeenCalledTimes(2))
    expect(apiDeleteMock).toHaveBeenNthCalledWith(2, "/users/u-student")
    expect(screen.getByRole("button", { name: "confirm-delete" })).toBeInTheDocument()
  })

  it("repeats the newest group choice when the older change is refused last", async () => {
    groupsQueryMock.mockReturnValue({
      data: [...groups, { id: "g3", name: "Group Three" }],
    } as never)
    const older = createDeferred<unknown>()
    const newer = createDeferred<unknown>()
    apiPatchMock
      .mockReturnValueOnce(older.promise as never)
      .mockReturnValueOnce(newer.promise as never)
    renderFeature()

    fireEvent.change(studentSelect(), { target: { value: "g2" } })
    fireEvent.change(studentSelect(), { target: { value: "g3" } })
    await act(async () => {
      newer.reject(stepUpRequired())
      await newer.promise.catch(() => undefined)
    })
    await act(async () => {
      older.reject(stepUpRequired())
      await older.promise.catch(() => undefined)
    })
    fireEvent.click(screen.getByRole("button", { name: "step-up-complete" }))

    await waitFor(() => expect(apiPatchMock).toHaveBeenCalledTimes(3))
    expect(apiPatchMock).toHaveBeenNthCalledWith(3, "/users/u-student", { group_id: "g3" })
  })

  it("keeps the next administrator's confirmation when the previous one is refused", async () => {
    const previousDelete = createDeferred<unknown>()
    apiDeleteMock.mockReturnValueOnce(previousDelete.promise as never)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <AdminUsersFeature />
      </QueryClientProvider>
    )
    const view = render(tree())
    const askToDeleteStudent = () =>
      fireEvent.click(
        within(screen.getByTestId("admin-users-row-u-student")).getByRole("button", {
          name: "users.table.deleteUserFor",
        })
      )

    askToDeleteStudent()
    fireEvent.click(screen.getByRole("button", { name: "confirm-delete" }))
    authMock.mockReturnValue({ user: { id: "u-next-admin", role: "admin" } } as never)
    view.rerender(tree())
    askToDeleteStudent()

    await act(async () => {
      previousDelete.reject(stepUpRequired())
      await previousDelete.promise.catch(() => undefined)
    })

    expect(screen.getByRole("button", { name: "confirm-delete" })).toBeInTheDocument()
    expect(screen.queryByTestId("step-up-dialog")).not.toBeInTheDocument()
  })
})
