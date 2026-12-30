import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { User } from "@/types/User"

const { authState, apiState, avatarState } = vi.hoisted(() => ({
  authState: {
    user: null as User | null,
    loading: false,
    setUser: vi.fn(),
  },
  apiState: { put: vi.fn() },
  avatarState: {
    inputRef: { current: null as HTMLInputElement | null },
    setSnackbar: null as unknown,
  },
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => authState,
}))

vi.mock("@/api/client", () => ({
  default: apiState,
}))

vi.mock("@/pages/settings/hooks/useAvatarUpload", () => ({
  useAvatarUpload: (setSnackbar: unknown) => {
    avatarState.setSnackbar = setSnackbar
    return {
      avatarSrc: "https://example.test/avatar.png",
      handleError: vi.fn(),
      triggerPick: vi.fn(),
      busy: false,
      remove: vi.fn(),
      inputRef: avatarState.inputRef,
      upload: vi.fn(),
    }
  },
}))

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { SettingsAccount } from "../SettingsAccount"

// No toast and nothing announced: only the Snackbar's empty live region remains.
function expectNoProfileFeedback() {
  expect(screen.getByTestId("profile-save-feedback").textContent).toBe("")
  expect(document.body.querySelector(".z-toast")).toBeNull()
}

const user = {
  id: "user-1",
  full_name: "Ada Lovelace",
  email: "ada@example.com",
  role: "student",
  profile_detail: {
    about: "Analyst",
    status: "Studying",
    telegram: "@ada",
    achievements: "Award | Royal Society | 1843 | https://example.org/award; Mentor",
  },
  education_path: { course: "2", program: "Computer Science" },
} as unknown as User

const createQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
let queryClient = createQueryClient()

const view = (props: { editRequested?: boolean; onEditEnd?: () => void } = {}) => (
  <QueryClientProvider client={queryClient}>
    <LazyMotion features={domAnimation}>
      <SettingsAccount setSnackbar={vi.fn()} {...props} />
    </LazyMotion>
  </QueryClientProvider>
)

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")

beforeEach(() => {
  queryClient = createQueryClient()
  vi.clearAllMocks()
  rotateBrowserSession()
  authState.user = user
  authState.loading = false
  apiState.put.mockResolvedValue({ data: user })
  avatarState.inputRef.current = null
})

afterEach(() => {
  cleanup()
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard)
  else Reflect.deleteProperty(navigator, "clipboard")
})

describe("SettingsAccount", () => {
  it("renders the profile card and achievements as plain sections", () => {
    const { container } = render(view())

    const root = screen.getByTestId("profile-root")
    expect(within(root).getByRole("region", { name: "Ada Lovelace" })).toBeInTheDocument()
    const achievements = screen.getByRole("region", { name: "profile:sections.achievements" })
    expect(within(achievements).getAllByRole("listitem")).toHaveLength(2)
    expect(container.innerHTML).not.toMatch(
      /media\.cover|cover_url|backdrop-blur|glass|gradient|font-bold/u
    )
  })

  it("opens an achievement dialog with its organizer and link", async () => {
    const userAction = userEvent.setup()
    render(view())

    await userAction.click(screen.getByRole("button", { name: "Award" }))
    const dialog = screen.getByRole("dialog", { name: "Award" })
    const labelledBy = dialog.getAttribute("aria-labelledby")
    const describedBy = dialog.getAttribute("aria-describedby")
    expect(labelledBy).toBeTruthy()
    expect(describedBy).toBeTruthy()
    expect(labelledBy).not.toBe(describedBy)
    const titleEl = document.getElementById(labelledBy!)
    const descEl = document.getElementById(describedBy!)
    expect(titleEl).not.toBeNull()
    expect(descEl).not.toBeNull()
    expect(dialog).toContainElement(titleEl)
    expect(dialog).toContainElement(descEl)
    expect(titleEl).toHaveTextContent("Award")
    expect(descEl).toHaveTextContent("Royal Society")
    expect(within(dialog).getByText("Royal Society")).toBeInTheDocument()
    const link = within(dialog).getByRole("link", { name: "profile:dialog.achievement.openLink" })
    expect(link).toHaveAttribute("href", "https://example.org/award")
    expect(link).toHaveAttribute("target", "_blank")
    expect(link).toHaveAttribute("rel", "noopener noreferrer")
    expect(descEl).toContainElement(link)
    await userAction.click(
      within(dialog).getByRole("button", { name: "profile:dialog.achievement.close" })
    )
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    await userAction.click(screen.getByRole("button", { name: "Mentor" }))
    const plain = screen.getByRole("dialog", { name: "Mentor" })
    expect(within(plain).queryByText("profile:fields.organizer")).not.toBeInTheDocument()
    expect(within(plain).queryByText("profile:form.achievementDate")).not.toBeInTheDocument()
    expect(within(plain).queryByRole("link")).not.toBeInTheDocument()
  })

  it("omits the date section for a whitespace-only date and closes on Escape", async () => {
    authState.user = {
      ...user,
      profile_detail: {
        ...user.profile_detail,
        achievements: "Blank date | Archive |    ",
      },
    }
    const userAction = userEvent.setup()
    render(view())

    await userAction.click(screen.getByRole("button", { name: "Blank date" }))
    const dialog = screen.getByRole("dialog", { name: "Blank date" })
    expect(within(dialog).getByText("Archive")).toBeInTheDocument()
    expect(within(dialog).queryByText("profile:form.achievementDate")).not.toBeInTheDocument()

    await userAction.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
  })

  it("dates an achievement given as a moment by the campus calendar", async () => {
    authState.user = {
      ...user,
      profile_detail: {
        ...user.profile_detail,
        achievements: "Night win|Council|2026-04-30T22:30:00Z",
      },
    } as User
    const userAction = userEvent.setup()
    render(<CampusTimezoneProvider timeZone="Europe/Moscow">{view()}</CampusTimezoneProvider>)

    await userAction.click(screen.getByRole("button", { name: "Night win" }))

    const dialog = screen.getByRole("dialog", { name: "Night win" })
    expect(within(dialog).getByText("May 1, 2026")).toBeInTheDocument()
  })

  it("gives the avatar upload the page's message bar", () => {
    const setSnackbar = vi.fn()
    render(
      <QueryClientProvider client={queryClient}>
        <LazyMotion features={domAnimation}>
          <SettingsAccount setSnackbar={setSnackbar} />
        </LazyMotion>
      </QueryClientProvider>
    )

    expect(avatarState.setSnackbar).toBe(setSnackbar)
  })

  it("closes an achievement dialog from its backdrop", async () => {
    const userAction = userEvent.setup()
    render(view())

    await userAction.click(screen.getByRole("button", { name: "Award" }))
    expect(screen.getByRole("dialog", { name: "Award" })).toBeInTheDocument()
    const backdrop = document.querySelector<HTMLElement>(".bg-drawer-overlay")
    expect(backdrop).not.toBeNull()
    await userAction.click(backdrop!)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("shows each achievement's organizer and month, also in its dialog", async () => {
    authState.user = {
      ...user,
      profile_detail: {
        ...user.profile_detail,
        achievements: "Hackathon winner|Student council|2026-04\nMentor",
      },
    } as User
    const userAction = userEvent.setup()
    render(view())

    expect(screen.getByText("Student council · April 2026")).toBeInTheDocument()
    expect(screen.getByText("profile:fields.achievementIssuerFallback")).toBeInTheDocument()
    await userAction.click(screen.getByRole("button", { name: "Hackathon winner" }))
    const dialog = screen.getByRole("dialog", { name: "Hackathon winner" })
    expect(within(dialog).getByText("profile:form.achievementDate")).toBeInTheDocument()
    expect(within(dialog).getByText("April 2026")).toBeInTheDocument()
    expect(within(dialog).queryByText(/\|/u)).not.toBeInTheDocument()
  })

  it("edits achievements as fields and hides the repeated list while editing", async () => {
    const onEditEnd = vi.fn()
    render(view({ editRequested: true, onEditEnd }))

    expect(
      screen.queryByRole("region", { name: "profile:sections.achievements" })
    ).not.toBeInTheDocument()
    const editor = screen.getByRole("group", { name: "profile:form.achievements" })
    const names = within(editor).getAllByRole("textbox", { name: "profile:form.achievementName" })
    expect(names.map((input) => (input as HTMLInputElement).value)).toEqual(["Award", "Mentor"])
    expect(editor.querySelector("textarea")).toBeNull()

    fireEvent.change(names[1]!, { target: { value: "Mentor of the year" } })
    fireEvent.click(screen.getByRole("button", { name: "profile:form.save" }))
    await waitFor(() => expect(apiState.put).toHaveBeenCalledOnce())
    expect(apiState.put.mock.calls[0]?.[1]).toMatchObject({
      profile_detail: {
        achievements: "Award|Royal Society|1843|https://example.org/award\nMentor of the year",
      },
    })
    // Saving closes the editor and brings the read-only list back.
    await waitFor(() => expect(onEditEnd).toHaveBeenCalled())
    expect(
      await screen.findByRole("region", { name: "profile:sections.achievements" })
    ).toBeInTheDocument()
  })

  it("drops the achievements in the signed-out view", () => {
    const { rerender } = render(view())
    expect(
      screen.getByRole("region", { name: "profile:sections.achievements" })
    ).toBeInTheDocument()

    authState.user = null
    rerender(view())
    expect(
      screen.queryByRole("region", { name: "profile:sections.achievements" })
    ).not.toBeInTheDocument()
  })

  it("initializes a deep-linked editor when the authenticated user arrives asynchronously", async () => {
    authState.user = null
    const { rerender } = render(view({ editRequested: true }))
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveValue("")

    authState.user = user
    rerender(view({ editRequested: true }))
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveValue("Ada Lovelace")
    )
    fireEvent.click(screen.getByRole("button", { name: "profile:form.save" }))
    await waitFor(() => expect(apiState.put).toHaveBeenCalledOnce())
    // Nothing was touched, so nothing the account holds is written back.
    expect(apiState.put.mock.calls[0]?.[1]).toEqual({})
  })

  it("enters edit mode when the request appears after the initial render", async () => {
    const { rerender } = render(view())
    expect(screen.queryByRole("textbox", { name: "profile:form.name" })).not.toBeInTheDocument()

    rerender(view({ editRequested: true }))
    const name = await screen.findByRole("textbox", { name: "profile:form.name" })
    expect(name).not.toHaveFocus()
  })

  it("preserves in-progress editor fields during a same-account refresh", async () => {
    const { rerender } = render(view({ editRequested: true }))
    fireEvent.change(screen.getByRole("textbox", { name: "profile:form.name" }), {
      target: { value: "Grace Lovelace" },
    })

    authState.user = { ...user, full_name: "Ada refreshed" } as User
    rerender(view({ editRequested: true }))
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveValue(
        "Grace Lovelace"
      )
    )
  })

  it("initializes every editor field safely when optional profile records are absent", () => {
    authState.user = { id: "partial-user", role: "student" } as unknown as User
    render(view({ editRequested: true }))
    for (const field of screen.getAllByRole("textbox")) expect(field).toHaveValue("")
  })

  it.each(["logout", "switch"] as const)("ignores a delayed save after %s", async (transition) => {
    let resolvePut!: (value: { data: User }) => void
    const pending = new Promise<{ data: User }>((resolve) => {
      resolvePut = resolve
    })
    apiState.put.mockReturnValueOnce(pending)
    const onEditEnd = vi.fn()
    const { rerender } = render(view({ editRequested: true, onEditEnd }))
    fireEvent.click(screen.getByRole("button", { name: "profile:form.save" }))
    expect(screen.getByRole("button", { name: "profile:form.saving" })).toBeDisabled()

    rotateBrowserSession()
    authState.user =
      transition === "switch" ? ({ ...user, id: "user-2", full_name: "Account B" } as User) : null
    rerender(view({ editRequested: true, onEditEnd }))
    await act(async () => {
      resolvePut({ data: user })
      await pending
    })

    expect(authState.setUser).not.toHaveBeenCalled()
    expect(onEditEnd).not.toHaveBeenCalled()
    expectNoProfileFeedback()
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveValue(
      transition === "switch" ? "Account B" : ""
    )
  })

  it("does not show account A's delayed save error in account B's editor", async () => {
    let reject!: (reason: unknown) => void
    const pending = new Promise<never>((_resolve, rejectPromise) => {
      reject = rejectPromise
    })
    apiState.put.mockReturnValueOnce(pending)
    const { rerender } = render(view({ editRequested: true }))
    fireEvent.click(screen.getByRole("button", { name: "profile:form.save" }))
    rotateBrowserSession()
    authState.user = { ...user, id: "user-2", full_name: "Account B" } as User
    rerender(view({ editRequested: true }))
    await act(async () => {
      reject(new Error("Account A failed"))
      await pending.catch(() => undefined)
    })
    expectNoProfileFeedback()
    expect(screen.getByRole("button", { name: "profile:form.save" })).toBeEnabled()
  })

  it("does not save or copy while the origin session belongs to a different tab", () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    render(view({ editRequested: true }))
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "other-tab", hash: null })
    )
    fireEvent.click(screen.getByRole("button", { name: "profile:form.save" }))
    expect(apiState.put).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "profile:form.save" })).toBeEnabled()

    fireEvent.click(screen.getByRole("button", { name: "profile:form.cancel" }))
    fireEvent.click(screen.getByRole("button", { name: "ada@example.com" }))
    expect(writeText).not.toHaveBeenCalled()
    expectNoProfileFeedback()
    localStorage.removeItem("ecosystem.session.generation.v1")
  })

  it("does not copy a contact when another tab changes the session before a rerender", () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    render(view())
    const copyEmail = screen.getByRole("button", { name: "ada@example.com" })
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "other-tab", hash: null })
    )

    // The rendered button is still enabled, so the session guard drops the click.
    expect(copyEmail).toBeEnabled()
    fireEvent.click(copyEmail)
    expect(writeText).not.toHaveBeenCalled()
    expectNoProfileFeedback()
    localStorage.removeItem("ecosystem.session.generation.v1")
  })

  it("does not show a clipboard failure after the session changes", async () => {
    let rejectWrite: ((reason: unknown) => void) | undefined
    const writeText = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectWrite = reject
        })
    )
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const { rerender } = render(view())
    fireEvent.click(screen.getByRole("button", { name: "ada@example.com" }))
    expect(writeText).toHaveBeenCalledWith("ada@example.com")

    rotateBrowserSession()
    authState.user = { ...user, id: "user-2", email: "grace@example.com" } as User
    rerender(view())
    await act(async () => {
      rejectWrite!(new Error("clipboard denied"))
    })
    expectNoProfileFeedback()
  })

  it("says that copying failed where the browser has no clipboard", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined })
    render(view())
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "ada@example.com" }))
    })
    expect(screen.getByRole("alert")).toHaveTextContent(/error/iu)
  })

  it("ignores a completed clipboard write after the session changes", async () => {
    let resolveWrite: (() => void) | undefined
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve
        })
    )
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const { rerender } = render(view())
    fireEvent.click(screen.getByRole("button", { name: "ada@example.com" }))
    expect(writeText).toHaveBeenCalledWith("ada@example.com")

    rotateBrowserSession()
    authState.user = { ...user, id: "user-2", email: "grace@example.com" } as User
    rerender(view())
    await act(async () => {
      resolveWrite!()
    })
    expectNoProfileFeedback()
  })
})
