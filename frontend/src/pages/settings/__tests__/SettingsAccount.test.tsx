import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { User } from "@/types/User"

const { authState, apiState, nowPlayingState, avatarState } = vi.hoisted(() => ({
  authState: {
    user: null as User | null,
    loading: false,
    setUser: vi.fn(),
  },
  apiState: { put: vi.fn() },
  nowPlayingState: { data: null as unknown, enabledCalls: [] as boolean[] },
  avatarState: { inputRef: { current: null as HTMLInputElement | null } },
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

vi.mock("@/hooks/useNowPlaying", () => ({
  useNowPlaying: (enabled: boolean) => {
    nowPlayingState.enabledCalls.push(enabled)
    return { data: nowPlayingState.data }
  },
}))

vi.mock("@/pages/settings/hooks/useAvatarUpload", () => ({
  useAvatarUpload: () => ({
    avatarSrc: "https://example.test/avatar.png",
    handleError: vi.fn(),
    triggerPick: vi.fn(),
    busy: false,
    remove: vi.fn(),
    inputRef: avatarState.inputRef,
    upload: vi.fn(),
  }),
}))

import { SettingsAccount } from "../SettingsAccount"

const user = {
  id: "user-1",
  full_name: "Ada Lovelace",
  email: "ada@example.com",
  role: "student",
  spotify_connected: true,
  profile_detail: {
    about: "Analyst",
    status: "Studying",
    telegram: "@ada",
    achievements: "Award | Royal Society | 1843 | https://example.org/award; Mentor",
  },
  education_path: { course: "2", program: "Computer Science" },
} as unknown as User

const view = (props: { editRequested?: boolean; onEditEnd?: () => void } = {}) => (
  <LazyMotion features={domAnimation}>
    <SettingsAccount setSnackbar={vi.fn()} {...props} />
  </LazyMotion>
)

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")

beforeEach(() => {
  vi.clearAllMocks()
  rotateBrowserSession()
  authState.user = user
  authState.loading = false
  apiState.put.mockResolvedValue({ data: user })
  nowPlayingState.data = { track_id: "track-1", track_name: "Analytical Engine", artists: ["Ada"] }
  nowPlayingState.enabledCalls = []
  avatarState.inputRef.current = null
})

afterEach(() => {
  cleanup()
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard)
  else Reflect.deleteProperty(navigator, "clipboard")
})

describe("SettingsAccount", () => {
  it("renders the profile card, achievements and now playing as plain sections", () => {
    const { container } = render(view())

    const root = screen.getByTestId("profile-root")
    expect(within(root).getByRole("region", { name: "Ada Lovelace" })).toBeInTheDocument()
    const achievements = screen.getByRole("region", { name: "profile:sections.achievements" })
    expect(within(achievements).getAllByRole("listitem")).toHaveLength(2)
    const nowPlaying = screen.getByRole("region", { name: "profile:sections.nowPlaying" })
    expect(within(nowPlaying).getByText("Analytical Engine")).toBeInTheDocument()
    expect(nowPlayingState.enabledCalls.at(-1)).toBe(true)
    expect(container.innerHTML).not.toMatch(
      /media\.cover|cover_url|backdrop-blur|glass|gradient|font-bold/u
    )
  })

  it("opens an achievement dialog with its organizer and link", async () => {
    const userAction = userEvent.setup()
    render(view())

    await userAction.click(screen.getByRole("button", { name: "Award" }))
    const dialog = screen.getByRole("dialog", { name: "Award" })
    expect(within(dialog).getByText("Royal Society")).toBeInTheDocument()
    expect(
      within(dialog).getByRole("link", { name: "profile:dialog.achievement.openLink" })
    ).toHaveAttribute("href", "https://example.org/award")
    await userAction.click(
      within(dialog).getByRole("button", { name: "profile:dialog.achievement.close" })
    )
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    await userAction.click(screen.getByRole("button", { name: "Mentor" }))
    const plain = screen.getByRole("dialog", { name: "Mentor" })
    expect(within(plain).queryByText("profile:fields.organizer")).not.toBeInTheDocument()
    expect(within(plain).queryByRole("link")).not.toBeInTheDocument()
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

  it.each([
    ["no Spotify connection", { ...user, spotify_connected: false }, { track_id: "t" }],
    ["no playback", user, null],
    ["an empty playback identity", user, { track_id: null, track_name: null, artists: [] }],
  ])("hides now playing with %s", (_, account, data) => {
    authState.user = account as User
    nowPlayingState.data = data
    render(view())
    expect(
      screen.queryByRole("region", { name: "profile:sections.nowPlaying" })
    ).not.toBeInTheDocument()
  })

  it.each([
    ["track id", { track_id: "t", track_name: null, artists: [] }],
    ["track name", { track_id: null, track_name: "Name", artists: [] }],
    ["artists", { track_id: null, track_name: null, artists: ["Artist"] }],
  ])("shows now playing from its %s alone", (_, data) => {
    nowPlayingState.data = data
    render(view())
    expect(screen.getByRole("region", { name: "profile:sections.nowPlaying" })).toBeInTheDocument()
  })

  it("supports the legacy Spotify connection field and the signed-out view", () => {
    authState.user = { ...user, spotify_connected: false, spotify_is_connected: true } as User
    const { rerender } = render(view())
    expect(screen.getByRole("region", { name: "profile:sections.nowPlaying" })).toBeInTheDocument()

    authState.user = null
    rerender(view())
    expect(nowPlayingState.enabledCalls.at(-1)).toBe(false)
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
    expect(apiState.put.mock.calls[0]?.[1]).not.toHaveProperty("email")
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
    expect(screen.getByTestId("profile-save-feedback")).toBeEmptyDOMElement()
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
    expect(screen.getByTestId("profile-save-feedback")).toBeEmptyDOMElement()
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
    expect(screen.getByTestId("profile-save-feedback")).toBeEmptyDOMElement()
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
    expect(screen.getByTestId("profile-save-feedback")).toBeEmptyDOMElement()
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
    expect(screen.getByTestId("profile-save-feedback")).toBeEmptyDOMElement()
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
    expect(screen.getByTestId("profile-save-feedback")).toBeEmptyDOMElement()
  })
})
