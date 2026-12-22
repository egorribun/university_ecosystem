import type { ContextType } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import { logError } from "@/app/logger"
import { AuthContext } from "@/contexts/AuthContext"
import enAdmin from "@/i18n/locales/en/admin.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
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
  return render(
    <I18nextProvider i18n={createLazyI18n({ admin: enAdmin }, { loading: "microtask" })}>
      <QueryClientProvider client={client}>
        <AuthContext value={{ user } as ContextType<typeof AuthContext>}>
          <TeacherLinksCard />
        </AuthContext>
      </QueryClientProvider>
    </I18nextProvider>
  )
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
    renderCard()

    expect(await screen.findByText("2 lessons · CS-101, CS-102")).toBeInTheDocument()
    const link = screen.getByRole("button", { name: "Link “A. Lovelace”" })
    expect(link).toBeDisabled()
    const select = screen.getByRole("combobox", { name: "Account for “A. Lovelace”" })
    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    expect(screen.getByRole("option", { name: "noname@example.com" })).toBeInTheDocument()
    await user.selectOptions(select, "t-1")
    await user.click(link)

    expect(api.post).toHaveBeenCalledExactlyOnceWith("/schedule/teacher-links", {
      teacher: "A. Lovelace",
      teacher_id: "t-1",
    })
    expect(await screen.findByRole("status")).toHaveTextContent("2 lessons linked")
    await waitFor(() => expect(screen.queryByRole("listitem")).not.toBeInTheDocument())
  })

  it("says that linking failed", async () => {
    vi.mocked(api.post).mockRejectedValue(new Error("refused"))
    const user = userEvent.setup()
    renderCard()

    await screen.findByRole("option", { name: "Ada Lovelace (ada@example.com)" })
    await user.selectOptions(screen.getByRole("combobox"), "t-1")
    await user.click(screen.getByRole("button", { name: "Link “A. Lovelace”" }))

    expect(await screen.findByText("Could not link the lessons.")).toBeInTheDocument()
    expect(logError).toHaveBeenCalled()
  })

  it("says that the names could not be loaded", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("down"))
    renderCard()

    expect(await screen.findByText("Could not load the teacher names.")).toBeInTheDocument()
  })

  it("adds nothing to the page when every name has an account", async () => {
    unlinked = []
    const { container } = renderCard()

    await waitFor(() => expect(api.get).toHaveBeenCalledOnce())
    expect(container).toBeEmptyDOMElement()
  })

  it("asks for nothing without an account", () => {
    renderCard(null)

    expect(api.get).not.toHaveBeenCalled()
  })
})
