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
]
const onChange = vi.fn()

function Field({ initial, active }: { initial: string | null; active: boolean }) {
  const [value, setValue] = useState(initial)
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

function renderField({
  initial = null as string | null,
  active = true,
  user = { id: "admin-1" } as { id: string } | null,
} = {}) {
  return render(
    <I18nextProvider i18n={createLazyI18n({ schedule: enSchedule }, { loading: "microtask" })}>
      <QueryClientProvider client={createTestQueryClient()}>
        <AuthContext value={{ user } as ContextType<typeof AuthContext>}>
          <Field initial={initial} active={active} />
        </AuthContext>
      </QueryClientProvider>
    </I18nextProvider>
  )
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

  it("keeps a link this viewer cannot choose, without naming the account", async () => {
    const user = userEvent.setup()
    renderField({ initial: "someone-else" })

    await waitFor(() => expect(trigger()).toHaveTextContent("Another account"))
    await user.click(trigger())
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
