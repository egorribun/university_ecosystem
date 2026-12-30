import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { invalidateSessionEpoch, rotateBrowserSession } from "@/stores/sessionEpoch"

const profileState = vi.hoisted(() => ({
  avatarInputRef: { current: null as HTMLInputElement | null },
  uploadAvatar: vi.fn(),
  triggerAvatarPick: vi.fn(),
  removeAvatar: vi.fn(),
  setUser: vi.fn(),
  put: vi.fn(),
  userId: "user-1",
  loading: false,
  user: {} as Record<string, unknown>,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "ru" } }),
}))

vi.mock("@/api/client", () => ({
  default: { put: profileState.put },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: profileState.userId, ...profileState.user },
    loading: profileState.loading,
    setUser: profileState.setUser,
  }),
}))

vi.mock("@/pages/settings/hooks/useAvatarUpload", () => ({
  useAvatarUpload: () => ({
    avatarSrc: "https://example.test/avatar.png",
    handleError: vi.fn(),
    triggerPick: profileState.triggerAvatarPick,
    busy: false,
    remove: profileState.removeAvatar,
    inputRef: profileState.avatarInputRef,
    upload: profileState.uploadAvatar,
  }),
}))

import { ProfileSection } from "../ProfileSection"

const studentUser = {
  full_name: "Ada Lovelace",
  email: "ada@example.test",
  role: "student",
  profile_detail: { about: "Analyst", status: "Studying", telegram: "@ada" },
  education_path: { course: "2", institute: "Engines" },
}

const createQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
let queryClient = createQueryClient()

beforeEach(() => {
  queryClient = createQueryClient()
  rotateBrowserSession()
  vi.clearAllMocks()
  profileState.avatarInputRef.current = null
  profileState.userId = "user-1"
  profileState.loading = false
  profileState.user = {}
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const view = (props: { editRequested?: boolean; onEditEnd?: () => void } = {}) => (
  <QueryClientProvider client={queryClient}>
    <LazyMotion features={domAnimation}>
      <ProfileSection setSnackbar={vi.fn()} {...props} />
    </LazyMotion>
  </QueryClientProvider>
)

const openPicker = () => {
  fireEvent.click(screen.getByRole("button", { name: "settings:media.avatar.change" }))
}

const avatarInput = (container: HTMLElement) =>
  container.querySelector<HTMLInputElement>('input[type="file"]')!

describe("ProfileSection closure", () => {
  it("renders empty-profile fallbacks without cover or remove controls", () => {
    const { container } = render(view())

    expect(screen.getByAltText("profile:aria.avatarFallback")).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2, name: "profile:aria.page" })).toBeVisible()
    expect(screen.getByText("profile:placeholders.email")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "settings:media.avatar.delete" })
    ).not.toBeInTheDocument()
    expect(container.querySelectorAll('input[type="file"]')).toHaveLength(1)
    expect(container.innerHTML).not.toMatch(
      /media.cover|cover-preview|backdrop-blur|glass|gradient/iu
    )
  })

  it("renders the profile header and forwards a selected avatar to the uploader", () => {
    profileState.user = { ...studentUser, avatar_url: "/media/avatar.png" }
    const { container } = render(view())

    expect(screen.getByAltText("Ada Lovelace")).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2, name: "Ada Lovelace" })).toBeInTheDocument()
    expect(screen.getByText("Studying")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "settings:media.avatar.delete" }))
    expect(profileState.removeAvatar).toHaveBeenCalledOnce()

    const file = new File(["avatar"], "avatar.png", { type: "image/png" })
    openPicker()
    fireEvent.change(avatarInput(container), { target: { files: [file] } })
    expect(profileState.uploadAvatar).toHaveBeenCalledWith(file)
  })

  it("ignores empty file selections", () => {
    const { container } = render(view())
    fireEvent.change(avatarInput(container), { target: { files: [] } })
    expect(profileState.uploadAvatar).not.toHaveBeenCalled()
  })

  it("consumes the avatar pick once and allows a fresh pick in the same session", () => {
    const { container } = render(view())
    const input = avatarInput(container)
    const file = new File(["image"], "image.png", { type: "image/png" })

    openPicker()
    fireEvent.change(input, { target: { files: [file] } })
    expect(profileState.uploadAvatar).toHaveBeenCalledOnce()
    fireEvent.change(input, { target: { files: [file] } })
    expect(profileState.uploadAvatar).toHaveBeenCalledOnce()

    openPicker()
    fireEvent.change(input, { target: { files: [file] } })
    expect(profileState.uploadAvatar).toHaveBeenCalledTimes(2)
  })

  it.each(["epoch", "generation", "user"] as const)(
    "rejects an old avatar selection after a %s change and allows a fresh pick",
    (transition) => {
      const { container, rerender } = render(view())
      const input = avatarInput(container)
      const file = new File(["image"], "image.png", { type: "image/png" })
      openPicker()

      if (transition === "epoch") invalidateSessionEpoch()
      else if (transition === "generation") rotateBrowserSession()
      else profileState.userId = "user-2"
      rerender(view())
      fireEvent.change(input, { target: { files: [file] } })
      expect(profileState.uploadAvatar).not.toHaveBeenCalled()

      openPicker()
      fireEvent.change(input, { target: { files: [file] } })
      expect(profileState.uploadAvatar).toHaveBeenCalledOnce()
      expect(profileState.uploadAvatar).toHaveBeenCalledWith(file)
    }
  )

  it("clears the avatar receipt on empty selection or cancellation", () => {
    const { container } = render(view())
    const input = avatarInput(container)
    const file = new File(["image"], "image.png", { type: "image/png" })

    openPicker()
    fireEvent.change(input, { target: { files: [] } })
    fireEvent.change(input, { target: { files: [file] } })
    expect(profileState.uploadAvatar).not.toHaveBeenCalled()

    openPicker()
    fireEvent(input, new Event("cancel", { bubbles: true }))
    fireEvent.change(input, { target: { files: [file] } })
    expect(profileState.uploadAvatar).not.toHaveBeenCalled()

    openPicker()
    fireEvent.change(input, { target: { files: [file] } })
    expect(profileState.uploadAvatar).toHaveBeenCalledOnce()
  })

  it("refuses to open the avatar picker with an outdated rendered session", async () => {
    render(view())
    await act(async () => {
      invalidateSessionEpoch()
      openPicker()
      expect(profileState.triggerAvatarPick).not.toHaveBeenCalled()
      await Promise.resolve()
    })
  })

  it("retains an avatar receipt through temporary loading in the same session", () => {
    const { container, rerender } = render(view())
    const file = new File(["image"], "image.png", { type: "image/png" })
    openPicker()
    profileState.loading = true
    rerender(view())
    profileState.loading = false
    rerender(view())
    fireEvent.change(avatarInput(container), { target: { files: [file] } })
    expect(profileState.uploadAvatar).toHaveBeenCalledWith(file)
  })

  it("edits in place, moves focus between the editor and the edit button, and cancels", async () => {
    const user = userEvent.setup()
    const onEditEnd = vi.fn()
    profileState.user = studentUser
    render(view({ onEditEnd }))

    await user.click(screen.getByRole("button", { name: "profile:buttons.edit" }))
    const name = screen.getByRole("textbox", { name: "profile:form.name" })
    expect(name).toHaveValue("Ada Lovelace")
    expect(name).toHaveFocus()
    expect(screen.getByRole("textbox", { name: "profile:form.about" })).toHaveValue("Analyst")

    await user.clear(name)
    await user.type(name, "Unsaved")
    await user.click(screen.getByRole("button", { name: "profile:form.cancel" }))
    expect(onEditEnd).toHaveBeenCalledOnce()
    expect(profileState.put).not.toHaveBeenCalled()
    expect(screen.queryByRole("textbox", { name: "profile:form.name" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "profile:buttons.edit" })).toHaveFocus()

    await user.click(screen.getByRole("button", { name: "profile:buttons.edit" }))
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveValue("Ada Lovelace")
  })

  it("opens a requested editor without stealing focus and saves the profile payload", async () => {
    const user = userEvent.setup()
    const onEditEnd = vi.fn()
    profileState.user = studentUser
    profileState.put.mockResolvedValue({
      data: { id: "user-1", ...studentUser, full_name: "Ada King" },
    })
    render(view({ editRequested: true, onEditEnd }))

    const name = screen.getByRole("textbox", { name: "profile:form.name" })
    expect(name).not.toHaveFocus()
    await user.clear(name)
    // Surrounding spaces are not part of the name that is saved.
    await user.type(name, "  Ada King  ")
    await user.click(screen.getByRole("button", { name: "profile:form.save" }))

    await waitFor(() => expect(profileState.setUser).toHaveBeenCalledOnce())
    expect(profileState.put).toHaveBeenCalledWith("/users/me", { full_name: "Ada King" })
    expect(onEditEnd).toHaveBeenCalledOnce()
    const feedback = screen.getByTestId("profile-save-feedback")
    expect(feedback).toHaveTextContent("profile:snackbar.profileUpdated")
    const toast = document.body.querySelector(".fixed.z-toast")
    expect(toast).toHaveClass("right-4", "sm:right-8", "max-w-[calc(100vw-2rem)]", "md:bottom-8")
    expect(toast).not.toHaveClass("left-4", "sm:left-8", "top-1/2")
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.close" }))
    // Closing removes the toast and empties the live region.
    expect(feedback.textContent).toBe("")
  })

  it.each([
    ["a string detail", { response: { data: { detail: "Too long" } } }, "Too long"],
    [
      "validation details",
      { response: { data: { detail: [{ msg: "First" }, { message: "Second" }, {}] } } },
      "First; Second",
    ],
    ["an unknown failure", new Error("network"), "profile:snackbar.error"],
    ["a failure response without a detail", { response: { data: {} } }, "profile:snackbar.error"],
    ["an empty detail", { response: { data: { detail: "" } } }, "profile:snackbar.error"],
    [
      "an unrecognised detail shape",
      { response: { data: { detail: { unexpected: true } } } },
      "profile:snackbar.error",
    ],
  ])("keeps the draft and reports %s when saving fails", async (_, failure, message) => {
    const user = userEvent.setup()
    profileState.user = studentUser
    profileState.put.mockRejectedValue(failure)
    render(view({ editRequested: true }))

    await user.type(screen.getByRole("textbox", { name: "profile:form.about" }), "!")
    await user.click(screen.getByRole("button", { name: "profile:form.save" }))

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent(message)
    expect(profileState.setUser).not.toHaveBeenCalled()
    expect(screen.getByRole("textbox", { name: "profile:form.about" })).toHaveValue("Analyst!")
    expect(screen.getByRole("button", { name: "profile:form.save" })).toBeEnabled()
  })

  it.each([false, true])(
    "returns focus to the edit button after a save only if focus was lost (moved away: %s)",
    async (movedAway) => {
      let resolvePut!: (value: unknown) => void
      profileState.put.mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePut = resolve
        })
      )
      profileState.user = studentUser
      const user = userEvent.setup()
      render(
        <>
          {view()}
          <button type="button">Elsewhere</button>
        </>
      )

      await user.click(screen.getByRole("button", { name: "profile:buttons.edit" }))
      await user.click(screen.getByRole("button", { name: "profile:form.save" }))
      const elsewhere = screen.getByRole("button", { name: "Elsewhere" })
      if (movedAway) await user.click(elsewhere)

      await act(async () => {
        resolvePut({ data: { id: "user-1", ...studentUser } })
      })

      const edit = screen.getByRole("button", { name: "profile:buttons.edit" })
      expect(movedAway ? elsewhere : edit).toHaveFocus()
    }
  )

  it("ignores a save response that belongs to another account", async () => {
    const user = userEvent.setup()
    const onEditEnd = vi.fn()
    profileState.user = studentUser
    profileState.put.mockResolvedValue({ data: { id: "someone-else" } })
    render(view({ editRequested: true, onEditEnd }))

    await user.click(screen.getByRole("button", { name: "profile:form.save" }))
    await waitFor(() => expect(profileState.put).toHaveBeenCalledOnce())
    expect(profileState.setUser).not.toHaveBeenCalled()
    expect(onEditEnd).not.toHaveBeenCalled()
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toBeInTheDocument()
  })

  it("copies contacts and reports clipboard failures", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
    profileState.user = studentUser
    render(view())
    // Feedback is announced from a polite region mounted before any message.
    const region = screen
      .getByTestId("profile-save-feedback")
      .querySelector('[aria-live="polite"][aria-atomic="true"].sr-only')
    expect(region).toBeEmptyDOMElement()

    fireEvent.click(screen.getByRole("button", { name: "ada@example.test" }))
    // A copy confirmation is a polite status, never an alert; the region speaks
    // it, so the toast is not live itself and the message is heard once.
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("profile:snackbar.copied")
    )
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "off")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(region).toHaveTextContent("profile:snackbar.copied")
    expect(writeText).toHaveBeenCalledWith("ada@example.test")

    writeText.mockRejectedValueOnce(new Error("denied"))
    fireEvent.click(screen.getByRole("button", { name: "@ada" }))
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("profile:snackbar.error")
    )
    // An error interrupts through its own alert; the polite region stays empty.
    expect(region).toBeEmptyDOMElement()
    expect(writeText).toHaveBeenLastCalledWith("@ada")

    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined })
    fireEvent.click(screen.getByRole("button", { name: "ada@example.test" }))
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("profile:snackbar.error")
    )
  })

  it("shows the contact QR code in a labelled dialog", async () => {
    const user = userEvent.setup()
    profileState.user = studentUser
    render(view())

    await user.click(screen.getByRole("button", { name: "profile:buttons.viewQR" }))
    const dialog = screen.getByRole("dialog", { name: "profile:dialog.qr.title" })
    expect(dialog).toHaveAccessibleDescription("profile:dialog.qr.hint")
    await user.click(screen.getByRole("button", { name: "common:buttons.done" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("closes the contact QR dialog from its backdrop", async () => {
    const user = userEvent.setup()
    profileState.user = studentUser
    render(view())

    await user.click(screen.getByRole("button", { name: "profile:buttons.viewQR" }))
    expect(screen.getByRole("dialog", { name: "profile:dialog.qr.title" })).toBeInTheDocument()
    const backdrop = document.querySelector<HTMLElement>(".bg-drawer-overlay")
    expect(backdrop).not.toBeNull()
    await user.click(backdrop!)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("stops listening for picker cancellation when the section unmounts", () => {
    const { container, unmount } = render(view())
    const removeListener = vi.spyOn(avatarInput(container), "removeEventListener")

    unmount()

    expect(removeListener).toHaveBeenCalledWith("cancel", expect.any(Function))
  })
})
