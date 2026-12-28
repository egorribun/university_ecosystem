import { useState, type ContextType } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import { TeacherAccountField } from "@/components/schedule/dialogs/TeacherAccountField"
import { AuthContext } from "@/contexts/AuthContext"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"

vi.mock("@/api/client", () => ({ default: { get: vi.fn() }, resetEtagCache: vi.fn() }))

const ACCOUNTS = [
  { id: "t-1", full_name: "Ada Lovelace", email: "ada@example.com" },
  { id: "t-2", full_name: "", email: "noname@example.com" },
  { id: "t-3", full_name: "Grace Hopper", email: "grace@example.com" },
]
const onChange = vi.fn()

function Field({ initial, active }: { initial?: string | null; active: boolean }) {
  const [value, setValue] = useState<string | null | undefined>(initial)
  return (
    <TeacherAccountField
      id="account"
      active={active}
      value={value}
      onChange={(next, name) => {
        onChange(next, name)
        setValue(next)
      }}
    />
  )
}

function renderField(
  options: {
    initial?: string | null
    active?: boolean
    user?: { id: string } | null
  } = {}
) {
  const initial = "initial" in options ? options.initial : null
  const active = options.active ?? true
  const user = options.user === undefined ? { id: "admin-1" } : options.user
  const client = createTestQueryClient()
  return {
    client,
    ...render(
      <I18nextProvider i18n={createLazyI18n({ schedule: enSchedule }, { loading: "microtask" })}>
        <QueryClientProvider client={client}>
          <AuthContext value={{ user } as ContextType<typeof AuthContext>}>
            <Field initial={initial} active={active} />
          </AuthContext>
        </QueryClientProvider>
      </I18nextProvider>
    ),
  }
}

const trigger = () => screen.getByRole("combobox", { name: "Teacher account" })

beforeEach(() => {
  onChange.mockReset()
  vi.mocked(api.get).mockReset()
  vi.mocked(api.get).mockResolvedValue({ data: ACCOUNTS })
})

describe("TeacherAccountField", () => {
  it("chooses an account with its name, and removes it again", async () => {
    const user = userEvent.setup()
    renderField()
    await waitFor(() => expect(api.get).toHaveBeenCalledOnce())
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe("/schedule/teacher-accounts")
    expect(await screen.findByText(/gives no rights over the lesson/u)).toBeInTheDocument()
    expect(trigger()).toHaveTextContent("No account")
    expect(trigger()).toHaveAccessibleDescription(enSchedule.form.teacherAccountHint)
    const labelledBy = document.getElementById(trigger().getAttribute("aria-labelledby")!)
    expect(labelledBy).toHaveTextContent("Teacher account")
    await user.click(screen.getByText("Teacher account"))
    expect(trigger()).toHaveFocus()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    // The click on the label also opened the list.
    expect(screen.getByRole("option", { name: "noname@example.com" })).toBeInTheDocument()
    await user.click(screen.getByRole("option", { name: "Ada Lovelace (ada@example.com)" }))
    expect(onChange).toHaveBeenLastCalledWith("t-1", "Ada Lovelace")

    await user.click(trigger())
    await user.click(screen.getByRole("option", { name: "No account" }))
    expect(onChange).toHaveBeenLastCalledWith(null, undefined)
  })

  it("selects a non-first named account and an unnamed account without showing another account", async () => {
    const user = userEvent.setup()
    const { client } = renderField()

    await waitFor(() =>
      expect(client.getQueryState(["schedule", "teacher-accounts", "admin-1"])?.status).toBe(
        "success"
      )
    )
    await user.click(trigger())
    await user.click(
      await screen.findByRole("option", { name: "Grace Hopper (grace@example.com)" })
    )
    expect(onChange).toHaveBeenLastCalledWith("t-3", "Grace Hopper")
    expect(trigger()).toHaveTextContent("Grace Hopper (grace@example.com)")

    await user.click(trigger())
    expect(screen.queryByRole("option", { name: "Another account" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("option", { name: "noname@example.com" }))
    expect(onChange).toHaveBeenLastCalledWith("t-2", "")
    expect(trigger()).toHaveTextContent("noname@example.com")
  })

  it.each([
    ["empty string", ""],
    ["undefined", undefined],
  ])("shows no account without another account when value is %s", async (_label, initial) => {
    const user = userEvent.setup()
    renderField({ initial })

    await waitFor(() => expect(trigger()).toHaveTextContent("No account"))
    await user.click(trigger())
    expect(
      await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    ).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: "Another account" })).not.toBeInTheDocument()
  })

  it("keeps a link this viewer cannot choose, without naming the account", async () => {
    const user = userEvent.setup()
    renderField({ initial: "someone-else" })

    await waitFor(() => expect(trigger()).toHaveTextContent("Another account"))
    await user.click(trigger())
    expect(
      await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    ).toBeInTheDocument()
    await user.click(screen.getByRole("option", { name: "Another account" }))
    expect(onChange).toHaveBeenLastCalledWith("someone-else", undefined)
  })

  it("says that the accounts could not be loaded", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("down"))
    renderField()

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load teacher accounts.")
  })

  it.each([
    ["the dialog is closed", { active: false }],
    ["nobody is signed in", { user: null }],
  ])("asks for nothing while %s", async (_why, options) => {
    renderField(options)

    expect(await screen.findByText(/gives no rights/u)).toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalled()
  })
})
