import type { ContextType } from "react"
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import { logError } from "@/app/logger"
import { AuthContext } from "@/contexts/AuthContext"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import enAdmin from "@/i18n/locales/en/admin.json"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { deferred } from "@/tests/helpers/testHarness"
import { TeacherLinksCard } from "../components/TeacherLinksCard"

vi.mock("@/api/client", () => ({
  default: { get: vi.fn(), post: vi.fn() },
  resetEtagCache: vi.fn(),
}))
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))

const ACCOUNTS = [
  { id: "t-1", full_name: "Ada Lovelace", email: "ada@example.com" },
  { id: "t-2", full_name: "", email: "noname@example.com" },
]
const NAMES = [{ teacher: "A. Lovelace", lessons: 2, groups: ["CS-101", "CS-102"] }]

let unlinked: typeof NAMES

function renderCard(user: { id: string } | null = { id: "admin-1" }) {
  const client = createTestQueryClient()
  const i18n = createLazyI18n(
    { admin: enAdmin, common: enCommon, schedule: enSchedule },
    { loading: "microtask" }
  )
  /** Every namespace of the card has arrived and reached the component. */
  const translated = () =>
    waitFor(() => {
      for (const namespace of ["admin", "schedule", "common"]) {
        expect(i18n.hasResourceBundle("en", namespace)).toBe(true)
      }
    })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <AuthContext value={{ user } as ContextType<typeof AuthContext>}>
          <TeacherLinksCard />
        </AuthContext>
      </QueryClientProvider>
    </I18nextProvider>
  )
  return { ...view, client, i18n, translated }
}

beforeEach(() => {
  unlinked = NAMES
  vi.mocked(logError).mockClear()
  vi.mocked(api.post).mockReset()
  vi.mocked(api.get).mockReset()
  vi.mocked(api.get).mockImplementation(async (url: string) => ({
    data: url === "/schedule/unlinked-teachers" ? unlinked : ACCOUNTS,
  }))
})

describe("TeacherLinksCard", () => {
  it("links a name to the chosen account and says how many lessons it reached", async () => {
    vi.mocked(api.post).mockImplementation(async () => {
      unlinked = []
      return { data: { linked: 2 } }
    })
    const user = userEvent.setup()
    const { client } = renderCard()
    client.setQueryData(["schedule", "lessons"], [])
    client.setQueryData(["news"], [])

    expect(await screen.findByText("2 lessons · CS-101, CS-102")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: enAdmin.teacherLinks.title })).toBeInTheDocument()
    expect(screen.getByText(enAdmin.teacherLinks.description)).toBeInTheDocument()
    // The region that announces the outcome is there before the outcome.
    const status = screen.getByRole("status")
    expect(status).toBeEmptyDOMElement()
    expect(status).toHaveClass("sr-only")
    const link = screen.getByRole("button", { name: "Link “A. Lovelace”" })
    expect(link).toHaveTextContent(enAdmin.teacherLinks.link)
    expect(link).toBeDisabled()
    const select = screen.getByRole("combobox", { name: "Account for “A. Lovelace”" })
    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    expect(client.getQueryState(["schedule", "unlinked-teachers", "admin-1"])?.status).toBe(
      "success"
    )
    expect(client.getQueryState(["schedule", "teacher-accounts", "admin-1"])?.status).toBe(
      "success"
    )
    expect(screen.getByRole("option", { name: "noname@example.com" })).toBeInTheDocument()
    expect(select).toHaveDisplayValue(enAdmin.teacherLinks.choose)
    await user.selectOptions(select, "t-1")
    expect(select).toHaveValue("t-1")
    await user.click(link)

    expect(api.post).toHaveBeenCalledExactlyOnceWith("/schedule/teacher-links", {
      teacher: "A. Lovelace",
      teacher_id: "t-1",
    })
    await waitFor(() => expect(status).toHaveTextContent("2 lessons linked"))
    expect(status).not.toHaveClass("sr-only")
    expect(screen.getByRole("heading")).toHaveFocus()
    await waitFor(() => expect(screen.queryByRole("listitem")).not.toBeInTheDocument())
    // The timetable is asked for again; nothing else is.
    expect(client.getQueryState(["schedule", "lessons"])?.isInvalidated).toBe(true)
    expect(client.getQueryState(["news"])?.isInvalidated).toBe(false)
  })

  it("keeps the heading out of the tab order and ends a row without groups cleanly", async () => {
    unlinked = [{ teacher: "A. Lovelace", lessons: 2, groups: [] }]
    const user = userEvent.setup()
    renderCard()

    expect(await screen.findByText("2 lessons")).toHaveTextContent(/^2 lessons$/u)
    await user.tab()
    expect(screen.getByRole("combobox")).toHaveFocus()
  })

  it("keeps its place when the last name leaves before the accounts answer", async () => {
    let linked = false
    let answerAccounts = () => {}
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url === "/schedule/unlinked-teachers") return { data: unlinked }
      if (linked) await new Promise<void>((resolve) => (answerAccounts = resolve))
      return { data: ACCOUNTS }
    })
    vi.mocked(api.post).mockImplementation(async () => {
      linked = true
      unlinked = []
      return { data: { linked: 2 } }
    })
    const user = userEvent.setup()
    renderCard()

    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    const status = screen.getByRole("status")
    await user.selectOptions(screen.getByRole("combobox"), "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    await waitFor(() => expect(screen.queryByRole("listitem")).not.toBeInTheDocument())
    expect(screen.getByRole("heading")).toHaveFocus()
    expect(status).toBeInTheDocument()
    expect(status).toBeEmptyDOMElement()
    await act(async () => answerAccounts())

    await waitFor(() => expect(status).toHaveTextContent("2 lessons linked"))
  })

  it("says that linking failed", async () => {
    vi.mocked(api.post).mockRejectedValue(new Error("refused"))
    const user = userEvent.setup()
    renderCard()

    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    await user.selectOptions(screen.getByRole("combobox"), "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    expect(await screen.findByText("Could not link the lessons.")).toBeInTheDocument()
    expect(logError).toHaveBeenCalledWith("Failed to link a teacher name", expect.any(Error))
  })

  it("says that the accounts could not be loaded and asks for them again", async () => {
    let fail = true
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url === "/schedule/unlinked-teachers") return { data: unlinked }
      if (fail) throw new Error("down")
      return { data: ACCOUNTS }
    })
    const user = userEvent.setup()
    renderCard()

    // The query retries once on its own before it gives up.
    const alert = await screen.findByRole("alert", {}, { timeout: 4000 })
    expect(alert).toHaveTextContent("Could not load teacher accounts.")
    fail = false
    await user.click(screen.getByRole("button", { name: "Try again" }))
    // The button leaves with its alert; the focus stays in the card.
    expect(screen.getByRole("heading")).toHaveFocus()

    expect(
      await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    ).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("keeps each row's selection independent and disables every link button while linking", async () => {
    const linkRequest = deferred<{ data: { linked: number } }>()
    unlinked = [
      { teacher: "A. Lovelace", lessons: 2, groups: ["CS-101"] },
      { teacher: "G. Hopper", lessons: 1, groups: ["CS-202"] },
    ]
    vi.mocked(api.post).mockImplementationOnce(async () => {
      unlinked = [{ teacher: "G. Hopper", lessons: 1, groups: ["CS-202"] }]
      return linkRequest.promise
    })
    const user = userEvent.setup()
    renderCard()

    const firstSelect = await screen.findByRole("combobox", { name: "Account for “A. Lovelace”" })
    const secondSelect = screen.getByRole("combobox", { name: "Account for “G. Hopper”" })
    await within(firstSelect).findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    const firstLink = screen.getByRole("button", { name: "Link “A. Lovelace”" })
    const secondLink = screen.getByRole("button", { name: "Link “G. Hopper”" })

    await user.selectOptions(firstSelect, "t-1")
    expect(firstSelect).toHaveValue("t-1")
    expect(firstLink).toBeEnabled()
    expect(secondSelect).toHaveValue("")
    expect(secondLink).toBeDisabled()

    await user.selectOptions(secondSelect, "t-2")
    expect(firstSelect).toHaveValue("t-1")
    expect(secondSelect).toHaveValue("t-2")
    expect(firstLink).toBeEnabled()
    expect(secondLink).toBeEnabled()

    await user.click(firstLink)
    expect(api.post).toHaveBeenCalledExactlyOnceWith("/schedule/teacher-links", {
      teacher: "A. Lovelace",
      teacher_id: "t-1",
    })
    await waitFor(() => expect(firstLink).toBeDisabled())
    expect(secondLink).toBeDisabled()

    await act(async () => linkRequest.resolve({ data: { linked: 2 } }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 lessons linked"))
    await waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: "Account for “A. Lovelace”" })
      ).not.toBeInTheDocument()
    )
    expect(screen.getByRole("heading")).toHaveFocus()
    expect(screen.getByRole("combobox", { name: "Account for “G. Hopper”" })).toHaveValue("t-2")
    expect(screen.getByRole("button", { name: "Link “G. Hopper”" })).toBeEnabled()
  })

  it("disables try again while retrying failed accounts after a previous load", async () => {
    const retryAccounts = deferred<{ data: typeof ACCOUNTS }>()
    let accountsMode: "ok" | "fail" | "pending" = "ok"
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === "/schedule/unlinked-teachers") return Promise.resolve({ data: unlinked })
      if (accountsMode === "fail") return Promise.reject(new Error("down"))
      if (accountsMode === "pending") return retryAccounts.promise
      return Promise.resolve({ data: ACCOUNTS })
    })
    const user = userEvent.setup()
    const { client } = renderCard()

    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    accountsMode = "fail"
    act(() => {
      void client.invalidateQueries({ queryKey: ["schedule", "teacher-accounts", "admin-1"] })
    })

    // The query retries once on its own before it gives up.
    const alert = await screen.findByRole("alert", {}, { timeout: 4000 })
    expect(alert).toHaveTextContent("Could not load teacher accounts.")
    const tryAgain = screen.getByRole("button", { name: "Try again" })
    expect(tryAgain).toBeEnabled()

    accountsMode = "pending"
    await user.click(tryAgain)
    expect(screen.getByRole("heading")).toHaveFocus()
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled())

    await act(async () => retryAccounts.resolve({ data: ACCOUNTS }))
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
    expect(
      screen.getByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    ).toBeInTheDocument()
  })

  it("says that the names could not be loaded", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("down"))
    renderCard()

    const errorText = await screen.findByText("Could not load the teacher names.")
    expect(errorText.closest('[role="alert"]')).toBeInTheDocument()
  })

  it("adds nothing to the page when every name has an account", async () => {
    unlinked = []
    const { container, translated } = renderCard()

    await translated()
    await waitFor(() => expect(api.get).toHaveBeenCalledOnce())
    expect(vi.mocked(api.get).mock.calls.map(([url]) => url)).toEqual([
      "/schedule/unlinked-teachers",
    ])
    expect(container).toBeEmptyDOMElement()
  })

  it("resets a selected account when a refetch no longer includes it", async () => {
    let accounts = ACCOUNTS
    vi.mocked(api.get).mockImplementation(async (url: string) => ({
      data: url === "/schedule/unlinked-teachers" ? unlinked : accounts,
    }))
    const user = userEvent.setup()
    const { client } = renderCard()

    const select = await screen.findByRole("combobox", { name: "Account for “A. Lovelace”" })
    await within(select).findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    const linkButton = screen.getByRole("button", { name: "Link “A. Lovelace”" })

    await user.selectOptions(select, "t-1")
    expect(select).toHaveValue("t-1")
    expect(linkButton).toBeEnabled()

    accounts = ACCOUNTS.filter((account) => account.id === "t-2")
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["schedule", "teacher-accounts", "admin-1"] })
    })

    await waitFor(() =>
      expect(
        within(select).queryByRole("option", { name: "Ada Lovelace (ada@example.com)" })
      ).not.toBeInTheDocument()
    )
    expect(within(select).getByRole("option", { name: "noname@example.com" })).toBeInTheDocument()
    expect(select).toHaveValue("")
    expect(select).toHaveDisplayValue(enAdmin.teacherLinks.choose)
    expect(linkButton).toBeDisabled()

    accounts = ACCOUNTS
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["schedule", "teacher-accounts", "admin-1"] })
    })

    await within(select).findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    expect(select).toHaveValue("")
    expect(select).toHaveDisplayValue(enAdmin.teacherLinks.choose)
    expect(linkButton).toBeDisabled()
  })

  it("clears a selected account when the signed-in admin changes", async () => {
    const user = userEvent.setup()
    const { client, i18n, rerender } = renderCard({ id: "admin-1" })

    const select = await screen.findByRole("combobox", { name: "Account for “A. Lovelace”" })
    await within(select).findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    const linkButton = screen.getByRole("button", { name: "Link “A. Lovelace”" })

    await user.selectOptions(select, "t-1")
    expect(select).toHaveValue("t-1")
    expect(linkButton).toBeEnabled()

    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <AuthContext value={{ user: { id: "admin-2" } } as ContextType<typeof AuthContext>}>
            <TeacherLinksCard />
          </AuthContext>
        </QueryClientProvider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(client.getQueryState(["schedule", "teacher-accounts", "admin-2"])?.status).toBe(
        "success"
      )
    )
    const nextSelect = await screen.findByRole("combobox", { name: "Account for “A. Lovelace”" })
    await within(nextSelect).findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    const nextLinkButton = screen.getByRole("button", { name: "Link “A. Lovelace”" })
    expect(nextSelect).toHaveValue("")
    expect(nextSelect).toHaveDisplayValue(enAdmin.teacherLinks.choose)
    expect(nextLinkButton).toBeDisabled()
  })

  it("asks for nothing without an account", async () => {
    await renderCard(null).translated()

    expect(api.get).not.toHaveBeenCalled()
  })

  it("does not focus the heading or invalidate schedule queries when linking succeeds after session epoch invalidation", async () => {
    const linkRequest = deferred<{ data: { linked: number } }>()
    vi.mocked(api.post).mockReturnValueOnce(linkRequest.promise)
    const user = userEvent.setup()
    const { client } = renderCard()
    client.setQueryData(["schedule", "lessons"], [])

    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    const heading = screen.getByRole("heading")
    const focusSpy = vi.spyOn(heading, "focus")
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    await user.selectOptions(screen.getByRole("combobox"), "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      linkRequest.resolve({ data: { linked: 2 } })
      await linkRequest.promise
    })
    await waitFor(() => expect(client.isMutating()).toBe(0))

    expect(focusSpy).not.toHaveBeenCalled()
    expect(heading).not.toHaveFocus()
    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(client.getQueryState(["schedule", "lessons"])?.isInvalidated).toBe(false)
  })

  it("does not log an error when linking fails after session epoch invalidation", async () => {
    const linkRequest = deferred<{ data: { linked: number } }>()
    vi.mocked(api.post).mockReturnValueOnce(linkRequest.promise)
    const user = userEvent.setup()
    const { client } = renderCard()

    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    await user.selectOptions(screen.getByRole("combobox"), "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      linkRequest.reject(new Error("late failure"))
      await linkRequest.promise.catch(() => undefined)
    })
    await waitFor(() => expect(client.isMutating()).toBe(0))

    expect(logError).not.toHaveBeenCalled()
  })

  it("keeps the status empty when linking succeeds after session epoch invalidation", async () => {
    const linkRequest = deferred<{ data: { linked: number } }>()
    vi.mocked(api.post).mockReturnValueOnce(linkRequest.promise)
    const user = userEvent.setup()
    const { client } = renderCard()

    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    await user.selectOptions(screen.getByRole("combobox"), "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      linkRequest.resolve({ data: { linked: 2 } })
      await linkRequest.promise
    })
    await waitFor(() => expect(client.isMutating()).toBe(0))

    const status = screen.getByRole("status")
    expect(status).toBeEmptyDOMElement()
    expect(status).not.toHaveTextContent("2 lessons linked")
  })

  it("does not show an error alert when linking fails after session epoch invalidation", async () => {
    const linkRequest = deferred<{ data: { linked: number } }>()
    vi.mocked(api.post).mockReturnValueOnce(linkRequest.promise)
    const user = userEvent.setup()
    const { client } = renderCard()

    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    await user.selectOptions(screen.getByRole("combobox"), "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      linkRequest.reject(new Error("late failure"))
      await linkRequest.promise.catch(() => undefined)
    })
    await waitFor(() => expect(client.isMutating()).toBe(0))

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("clears the link status message when the signed-in admin changes", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { linked: 2 } })
    const user = userEvent.setup()
    const { client, i18n, rerender } = renderCard({ id: "admin-1" })

    const select = await screen.findByRole("combobox", { name: "Account for “A. Lovelace”" })
    await within(select).findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    await user.selectOptions(select, "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 lessons linked"))

    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <AuthContext value={{ user: { id: "admin-2" } } as ContextType<typeof AuthContext>}>
            <TeacherLinksCard />
          </AuthContext>
        </QueryClientProvider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(client.getQueryState(["schedule", "teacher-accounts", "admin-2"])?.status).toBe(
        "success"
      )
    )
    const status = screen.getByRole("status")
    expect(status).toBeEmptyDOMElement()
    expect(status).not.toHaveTextContent("2 lessons linked")
  })

  it.each(["resolve", "reject"] as const)(
    "unmounts without stale status or error when the last row leaves and linking %ss after session invalidation",
    async (outcome) => {
      const linkRequest = deferred<{ data: { linked: number } }>()
      vi.mocked(api.post).mockReturnValueOnce(linkRequest.promise)
      const user = userEvent.setup()
      const { client, container } = renderCard()

      await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
      await user.selectOptions(screen.getByRole("combobox"), "t-1")
      await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

      unlinked = []
      await act(async () => {
        await client.invalidateQueries({ queryKey: ["schedule", "unlinked-teachers", "admin-1"] })
      })
      await waitFor(() => expect(screen.queryByRole("listitem")).not.toBeInTheDocument())

      act(() => {
        invalidateSessionEpoch()
      })
      await act(async () => {
        if (outcome === "resolve") {
          linkRequest.resolve({ data: { linked: 2 } })
          await linkRequest.promise
        } else {
          linkRequest.reject(new Error("late failure"))
          await linkRequest.promise.catch(() => undefined)
        }
      })
      await waitFor(() => expect(client.isMutating()).toBe(0))

      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(container).toBeEmptyDOMElement()
    }
  )

  it("ignores a pending link that resolves after the signed-in admin changes", async () => {
    const linkRequest = deferred<{ data: { linked: number } }>()
    vi.mocked(api.post).mockReturnValueOnce(linkRequest.promise)
    const user = userEvent.setup()
    const { client, i18n, rerender } = renderCard({ id: "admin-1" })

    const select = await screen.findByRole("combobox", { name: "Account for “A. Lovelace”" })
    await within(select).findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    await user.selectOptions(select, "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <AuthContext value={{ user: { id: "admin-2" } } as ContextType<typeof AuthContext>}>
            <TeacherLinksCard />
          </AuthContext>
        </QueryClientProvider>
      </I18nextProvider>
    )

    await waitFor(() =>
      expect(client.getQueryState(["schedule", "teacher-accounts", "admin-2"])?.status).toBe(
        "success"
      )
    )

    await act(async () => {
      linkRequest.resolve({ data: { linked: 2 } })
      await linkRequest.promise
    })
    await waitFor(() => expect(client.isMutating()).toBe(0))

    expect(screen.getByRole("status")).toBeEmptyDOMElement()
  })
})
