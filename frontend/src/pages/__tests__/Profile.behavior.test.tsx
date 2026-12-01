import type { ReactNode, Ref } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { User } from "@/types/User"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import { LiveRegionProvider } from "@/components/ui/LiveRegionProvider"

const {
  authState,
  apiState,
  mediaState,
  nowPlayingState,
  navigate,
  searchState,
  mediaQueries,
  translationNamespaces,
  motionCalls,
  profileState,
} = vi.hoisted(() => ({
  authState: {
    user: null as User | null,
    loading: false,
    setUser: vi.fn(),
  },
  apiState: {
    put: vi.fn(),
  },
  mediaState: {} as Record<string, boolean>,
  mediaQueries: [] as string[],
  nowPlayingState: {
    data: null as unknown,
  },
  navigate: vi.fn(),
  searchState: { edit: undefined as string | undefined },
  translationNamespaces: [] as unknown[],
  motionCalls: [] as Array<{
    initial?: unknown
    animate?: unknown
    transition?: unknown
  }>,
  profileState: {
    header: vi.fn(),
    backdrop: vi.fn(),
    editor: vi.fn(),
    vCard: vi.fn(),
  },
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => authState,
}))

vi.mock("@/api/client", () => ({
  default: apiState,
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  useSearch: () => searchState,
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    mediaQueries.push(query)
    return mediaState[query] ?? false
  },
}))

vi.mock("@/hooks/useNowPlaying", () => ({
  useNowPlaying: () => ({ data: nowPlayingState.data }),
}))

vi.mock("react-i18next", () => ({
  useTranslation: (namespaces: unknown) => {
    translationNamespaces.push(namespaces)
    return {
      t: (key: string, fallback?: unknown) => (typeof fallback === "string" ? fallback : key),
    }
  },
}))

vi.mock("framer-motion", () => ({
  m: {
    div: ({
      children,
      className,
      initial,
      animate,
      transition,
    }: {
      children?: ReactNode
      className?: string
      initial?: unknown
      animate?: unknown
      transition?: unknown
    }) => {
      motionCalls.push({ initial, animate, transition })
      return <div className={className}>{children}</div>
    },
  },
}))

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/components/motion/PageFadeIn", () => ({
  default: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/ui/SEO", async () =>
  vi.importActual<typeof import("@/components/ui/SEO")>("@/components/ui/SEO")
)

vi.mock("qrcode.react", () => ({
  QRCodeSVG: ({ value }: { value: string }) => <svg data-testid="qr-code" data-value={value} />,
}))

vi.mock("@/components/settings", async () => {
  const { Alert: RealAlert, Snackbar: RealSnackbar } = await vi.importActual<
    typeof import("@/components/settings/ui/Feedback")
  >("@/components/settings/ui/Feedback")

  function Button({
    as,
    children,
    disabled,
    href,
    onClick,
  }: {
    as?: "a" | "button"
    children?: ReactNode
    disabled?: boolean
    href?: string
    onClick?: () => void
  }) {
    if (as === "a") return <a href={href}>{children}</a>
    return (
      <button type="button" disabled={disabled} onClick={onClick}>
        {children}
      </button>
    )
  }

  function Dialog({
    children,
    onClose,
    open,
  }: {
    children?: ReactNode
    onClose?: () => void
    open: boolean
  }) {
    if (!open) return null
    return (
      <div role="dialog">
        {children}
        <button type="button" aria-label="close dialog" onClick={onClose} />
      </div>
    )
  }

  const DialogTitle = ({ children }: { children?: ReactNode }) => <h2>{children}</h2>
  const DialogContent = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const DialogActions = ({ children }: { children?: ReactNode }) => <div>{children}</div>
  const Alert = ({
    children,
    onClose,
    severity,
  }: {
    children?: ReactNode
    onClose?: () => void
    severity?: "info" | "error" | "warning" | "success"
  }) => (
    <>
      <RealAlert severity={severity}>{children}</RealAlert>
      {onClose && (
        <button type="button" aria-label="close alert" onClick={onClose}>
          close
        </button>
      )}
    </>
  )
  const Snackbar = ({
    children,
    onClose,
    open,
    autoHideDuration,
  }: {
    children?: ReactNode
    onClose?: () => void
    open: boolean
    autoHideDuration?: number
  }) =>
    open ? (
      <div data-testid="snackbar">
        <button type="button" aria-label="close snackbar" onClick={onClose} />
        <RealSnackbar
          open={open}
          onClose={onClose ?? (() => undefined)}
          autoHideDuration={autoHideDuration}
        >
          {children}
        </RealSnackbar>
      </div>
    ) : null

  return { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Snackbar }
})

vi.mock("@/components/profile", () => {
  const ProfileSkeleton = () => <div data-testid="profile-skeleton" />
  const ProfileBackdrop = (props: Record<string, unknown>) => {
    profileState.backdrop(props)
    return <div data-testid="profile-backdrop" />
  }
  const NowPlayingCard = () => <div data-testid="now-playing-card" />

  const ProfileHeader = (props: Record<string, unknown>) => {
    profileState.header(props)
    const { user, onEmailClick, onQrClick, onTelegramClick, copyDisabled } = props as {
      user: User | null
      onEmailClick: () => void
      onQrClick: () => void
      onTelegramClick: () => void
      copyDisabled?: boolean
    }
    return (
      <div data-testid="profile-header">
        <button
          type="button"
          data-testid="email-button"
          onClick={onEmailClick}
          disabled={copyDisabled}
        >
          {user?.email || "profile:placeholders.email"}
        </button>
        {user?.profile_detail?.telegram && (
          <button
            type="button"
            data-testid="telegram-button"
            onClick={onTelegramClick}
            disabled={copyDisabled}
          >
            {user.profile_detail.telegram}
          </button>
        )}
        <button type="button" data-testid="qr-button" onClick={onQrClick} />
      </div>
    )
  }

  const ProfileDetails = ({ isOpen, onToggle }: { isOpen: boolean; onToggle: () => void }) => (
    <section>
      <button type="button" onClick={onToggle}>
        toggle details
      </button>
      <span data-testid="details-state">{String(isOpen)}</span>
    </section>
  )

  const AchievementsSection = ({
    achievements,
    onAchievementClick,
  }: {
    achievements: Array<{ name: string }>
    onAchievementClick: (achievement: { name: string; issuer?: string; url?: string }) => void
  }) => (
    <section>
      {achievements.map((achievement) => (
        <button
          type="button"
          key={achievement.name}
          onClick={() => onAchievementClick(achievement)}
        >
          {achievement.name}
        </button>
      ))}
    </section>
  )

  const ProfileEditor = (props: Record<string, unknown>) => {
    profileState.editor(props)
    const {
      about,
      email,
      fullName,
      fullNameInputRef,
      onCancel,
      onSave,
      saving,
      saveDisabled,
      setAbout,
      setFullName,
    } = props as {
      email: string
      fullName: string
      fullNameInputRef?: Ref<HTMLInputElement>
      about: string
      onCancel: () => void
      onSave: () => void
      saving: boolean
      saveDisabled?: boolean
      setAbout: (value: string) => void
      setFullName: (value: string) => void
    }
    return (
      <section data-testid="profile-editor">
        <input
          ref={fullNameInputRef}
          aria-label="full name"
          value={fullName}
          onChange={(event) => setFullName(event.target.value)}
        />
        <textarea
          aria-label="about"
          value={about}
          onChange={(event) => setAbout(event.target.value)}
        />
        <input aria-label="email" value={email} readOnly />
        <span data-testid="saving-state">{String(saving)}</span>
        <button type="button" onClick={onSave} disabled={saving || saveDisabled}>
          save profile
        </button>
        <button type="button" onClick={onCancel}>
          cancel profile
        </button>
      </section>
    )
  }

  return {
    AchievementsSection,
    NowPlayingCard,
    ProfileBackdrop,
    ProfileDetails,
    ProfileEditor,
    ProfileHeader,
    ProfileSkeleton,
    buildVCardString: (value: unknown) => {
      profileState.vCard(value)
      return "BEGIN:VCARD"
    },
    calculateAvatarSize: (isMobile: boolean, isWideScreen: boolean) =>
      isMobile ? 80 : isWideScreen ? 160 : 120,
    calculateHeroLayout: (avatarSize: number) => ({ heroPaddingBottom: avatarSize }),
    calculateStatusIndicator: () => ({ offset: 2, size: 16 }),
    parseAchievements: (value: unknown) =>
      value ? [{ name: "Award", issuer: "University", url: "https://example.test/award" }] : [],
  }
})

import Profile from "@/pages/Profile"

const user = {
  id: "user-1",
  full_name: "Ada Lovelace",
  email: "ada@example.com",
  role: "student",
  is_online: true,
  spotify_connected: true,
  profile_detail: {
    about: "Builds analytical engines",
    status: "active",
    telegram: "@ada",
    achievements: "Award",
    department: "Computing",
    position: "Student",
  },
  education_path: {
    record_book_number: "RB-1",
    institute: "Institute",
    course: "2",
    education_level: "bachelor",
    track: "Software",
    program: "Computer Science",
  },
} as unknown as User

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")

function mockClipboard(writeText?: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: writeText ? { writeText } : undefined,
  })
}

describe("Profile behavior", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rotateBrowserSession()
    authState.user = user
    authState.loading = false
    authState.setUser.mockReset()
    apiState.put.mockResolvedValue({ data: user })
    nowPlayingState.data = {
      track_id: "track-1",
      track_name: "Analytical Engine",
      artists: ["Ada"],
    }
    searchState.edit = undefined
    Object.keys(mediaState).forEach((key) => delete mediaState[key])
    mediaQueries.splice(0)
    translationNamespaces.splice(0)
    motionCalls.splice(0)
    profileState.header.mockReset()
    profileState.backdrop.mockReset()
    profileState.editor.mockReset()
    profileState.vCard.mockReset()
  })

  it.each(["ssr-stub", "-1"])(
    "disables guarded actions for %s until identity is confirmed",
    (id) => {
      authState.user = { ...user, id }
      searchState.edit = "1"
      const { rerender } = render(<Profile />)

      expect(screen.getByTestId("email-button")).toBeDisabled()
      expect(screen.getByTestId("telegram-button")).toBeDisabled()
      expect(screen.getByRole("button", { name: "save profile" })).toBeDisabled()
      expect(screen.getByTestId("saving-state")).toHaveTextContent("false")
      expect(screen.getByRole("button", { name: "cancel profile" })).toBeEnabled()

      authState.user = user
      rerender(<Profile />)
      expect(screen.getByTestId("email-button")).toBeEnabled()
      expect(screen.getByTestId("telegram-button")).toBeEnabled()
      expect(screen.getByRole("button", { name: "save profile" })).toBeEnabled()
    }
  )

  afterEach(() => {
    cleanup()
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor)
    } else {
      Reflect.deleteProperty(navigator, "clipboard")
    }
  })

  it("renders the loading skeleton before user data is ready", () => {
    authState.loading = true

    render(<Profile />)

    expect(screen.getByTestId("profile-skeleton")).toBeInTheDocument()
    expect(screen.queryByTestId("profile-root")).not.toBeInTheDocument()
    expect(document.title).toBe("profile:pageTitle | University Ecosystem")
    expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      "brandDescription"
    )
  })

  it("opens the editor when settings links to the profile edit search state", () => {
    searchState.edit = "1"

    render(<Profile />)

    expect(screen.getByTestId("profile-editor")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "email" })).toHaveValue("ada@example.com")
  })

  it("initializes a deep-linked editor when the authenticated user arrives asynchronously", async () => {
    searchState.edit = "1"
    authState.user = null

    const { rerender } = render(<Profile />)
    expect(screen.getByRole("textbox", { name: "full name" })).toHaveValue("")

    authState.user = user
    rerender(<Profile />)

    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "full name" })).toHaveValue(user.full_name)
    )
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))

    await waitFor(() => expect(apiState.put).toHaveBeenCalledOnce())
    expect(apiState.put).toHaveBeenCalledWith(
      "/users/me",
      expect.objectContaining({
        full_name: user.full_name,
        profile_detail: expect.objectContaining({ telegram: "@ada" }),
        education_path: expect.objectContaining({ program: "Computer Science" }),
      })
    )
    expect(apiState.put.mock.calls[0]?.[1]).not.toHaveProperty("email")
  })

  it("renders profile details, now playing, responsive backdrop, and dialogs", () => {
    mediaState["(max-width: 768px)"] = true
    mediaState["(min-width: 1350px)"] = true
    mediaState["(max-width: 900px)"] = true
    render(<Profile />)

    expect(screen.getByTestId("profile-root")).toBeInTheDocument()
    expect(screen.getByTestId("now-playing-card")).toBeInTheDocument()
    expect(screen.getByTestId("profile-backdrop")).toBeInTheDocument()
    expect(screen.getByTestId("details-state")).toHaveTextContent("true")
    expect(mediaQueries).toEqual(
      expect.arrayContaining([
        "(prefers-reduced-motion: reduce)",
        "(min-width: 1350px)",
        "(max-width: 768px)",
        "(max-width: 900px)",
      ])
    )
    expect(translationNamespaces).toContainEqual(["profile", "common"])
    expect(profileState.backdrop).toHaveBeenLastCalledWith(
      expect.objectContaining({
        isNarrow: true,
        isMobile: true,
        prefersReducedMotion: false,
      })
    )
    expect(profileState.header).toHaveBeenLastCalledWith(
      expect.objectContaining({
        avatarSize: "80px",
        heroPaddingBottom: 80,
        isOnline: true,
        reduceMotion: false,
      })
    )
    expect(motionCalls[0]).toMatchObject({
      initial: false,
      animate: { opacity: 1, y: 0 },
      transition: { duration: 0 },
    })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(motionCalls[1]).toMatchObject({
      initial: false,
      animate: { opacity: 1, y: 0 },
      transition: { duration: 0 },
    })

    fireEvent.click(screen.getByText("toggle details"))
    expect(screen.getByTestId("details-state")).toHaveTextContent("false")

    fireEvent.click(screen.getByTestId("qr-button"))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByTestId("qr-code")).toHaveAttribute("data-value", "BEGIN:VCARD")
    fireEvent.click(screen.getByRole("button", { name: "close dialog" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("qr-button"))
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.done" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Award" }))
    expect(screen.getByRole("dialog")).toHaveTextContent("Award")
    expect(
      screen.getByRole("link", { name: "profile:dialog.achievement.openLink" })
    ).toHaveAttribute("href", "https://example.test/award")
    fireEvent.click(screen.getByRole("button", { name: "close dialog" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Award" }))
    fireEvent.click(screen.getByRole("button", { name: "profile:dialog.achievement.close" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("leaves the doodle wallpaper strength to the themed profile-pattern token", () => {
    render(<Profile />)

    const pattern = document.querySelector<HTMLElement>(".profile-pattern")
    expect(pattern).toHaveClass("absolute", "inset-0", "bg-repeat")
    expect(pattern?.parentElement).toHaveAttribute("aria-hidden")
    // An inline opacity would override the light/dark rule in profile.css; the
    // former inline 50% washed the light page lavender (text at 2.2-2.9:1).
    expect(pattern?.style.opacity).toBe("")
    expect(pattern?.style.backgroundImage).toMatch(/^url\(/)
  })

  it("copies displayed contact values and shows feedback only after the write resolves", async () => {
    const writeResolutions: Array<() => void> = []
    const writeText = vi.fn(
      (_value: string) =>
        new Promise<void>((resolve) => {
          writeResolutions.push(resolve)
        })
    )
    mockClipboard(writeText)
    render(<Profile />)

    const emailButton = screen.getByTestId("email-button")
    expect(emailButton).toHaveTextContent("ada@example.com")
    fireEvent.click(emailButton)
    expect(writeText).toHaveBeenNthCalledWith(1, "ada@example.com")
    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()

    await act(async () => {
      writeResolutions[0]!()
    })
    expect(await screen.findByTestId("snackbar")).toHaveTextContent("profile:snackbar.copied")
    fireEvent.click(screen.getByRole("button", { name: "close snackbar" }))
    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()

    const telegramButton = screen.getByTestId("telegram-button")
    expect(telegramButton).toHaveTextContent("@ada")
    fireEvent.click(telegramButton)
    expect(writeText).toHaveBeenNthCalledWith(2, "@ada")
    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()

    await act(async () => {
      writeResolutions[1]!()
    })
    expect(await screen.findByTestId("snackbar")).toHaveTextContent("profile:snackbar.copied")
    fireEvent.click(screen.getByRole("button", { name: "close alert" }))
    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()
  })

  it("reports a clipboard rejection instead of copied feedback", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"))
    mockClipboard(writeText)
    render(<Profile />)

    fireEvent.click(screen.getByTestId("email-button"))

    expect(writeText).toHaveBeenCalledWith("ada@example.com")
    expect(await screen.findByTestId("snackbar")).toHaveTextContent("profile:snackbar.error")
    expect(screen.getByTestId("snackbar")).not.toHaveTextContent("profile:snackbar.copied")
  })

  it("reports an unavailable clipboard instead of copied feedback", async () => {
    mockClipboard()
    render(<Profile />)

    fireEvent.click(screen.getByTestId("email-button"))

    expect(await screen.findByTestId("snackbar")).toHaveTextContent("profile:snackbar.error")
    expect(screen.getByTestId("snackbar")).not.toHaveTextContent("profile:snackbar.copied")
  })

  it("ignores a completed clipboard write after the session changes", async () => {
    let resolveWrite: (() => void) | undefined
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve
        })
    )
    mockClipboard(writeText)
    const { rerender } = render(<Profile />)
    fireEvent.click(screen.getByTestId("email-button"))
    expect(writeText).toHaveBeenCalledWith("ada@example.com")

    rotateBrowserSession()
    authState.user = { ...user, id: "user-2", email: "grace@example.com" }
    rerender(<Profile />)
    await act(async () => {
      resolveWrite!()
    })

    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()
  })

  it("does not write contact details when the current identity is signed out", () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    mockClipboard(writeText)
    authState.user = null
    render(<Profile />)

    fireEvent.click(screen.getByTestId("email-button"))

    expect(writeText).not.toHaveBeenCalled()
    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()
  })

  it("does not copy contact details when another tab changes the session before rerender", () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    mockClipboard(writeText)
    render(<Profile />)
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "other-tab", hash: null })
    )

    fireEvent.click(screen.getByTestId("email-button"))
    expect(writeText).not.toHaveBeenCalled()
    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()
  })

  it("does not show clipboard rejection feedback after the session changes", async () => {
    let rejectWrite: ((reason?: unknown) => void) | undefined
    const writeText = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectWrite = reject
        })
    )
    mockClipboard(writeText)
    const { rerender } = render(<Profile />)

    fireEvent.click(screen.getByTestId("email-button"))
    expect(writeText).toHaveBeenCalledWith("ada@example.com")
    expect(rejectWrite).toBeDefined()

    rotateBrowserSession()
    authState.user = { ...user, id: "user-2", email: "grace@example.com" }
    rerender(<Profile />)
    await act(async () => {
      rejectWrite!(new Error("clipboard denied"))
    })

    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()
  })

  it("enters edit mode and saves the complete profile payload", async () => {
    const updatedUser = { ...user, full_name: "Grace Lovelace" } as User
    apiState.put.mockResolvedValueOnce({ data: updatedUser })
    render(<Profile />)

    fireEvent.click(screen.getByText("profile:buttons.edit"))
    expect(screen.getByTestId("profile-editor")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "email" })).toHaveValue("ada@example.com")
    fireEvent.change(screen.getByRole("textbox", { name: "full name" }), {
      target: { value: "Grace Lovelace" },
    })
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))

    await waitFor(() => expect(apiState.put).toHaveBeenCalledOnce())
    expect(apiState.put).toHaveBeenCalledWith("/users/me", {
      full_name: "Grace Lovelace",
      profile_detail: {
        about: "Builds analytical engines",
        status: "active",
        telegram: "@ada",
        achievements: "Award",
        department: "Computing",
        position: "Student",
      },
      education_path: {
        record_book_number: "RB-1",
        institute: "Institute",
        course: "2",
        education_level: "bachelor",
        track: "Software",
        program: "Computer Science",
      },
    })
    expect(apiState.put.mock.calls[0]?.[1]).not.toHaveProperty("email")

    // The API promise resolving and React committing the success state are
    // separate turns.  Waiting only for the mock call races the success
    // snackbar/edit-mode transition under a busy CI worker.
    await waitFor(() => {
      expect(authState.setUser).toHaveBeenCalledWith(updatedUser)
      expect(navigate).toHaveBeenCalledWith({ to: "/profile", replace: true })
      expect(screen.getByTestId("snackbar")).toHaveTextContent("profile:snackbar.profileUpdated")
    })
  })

  it.each(["logout", "switch"] as const)("ignores a delayed save after %s", async (transition) => {
    let resolvePut!: (value: { data: User }) => void
    const pending = new Promise<{ data: User }>((resolve) => {
      resolvePut = resolve
    })
    apiState.put.mockReturnValueOnce(pending)
    searchState.edit = "1"
    const { rerender } = render(<Profile />)
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))
    expect(screen.getByTestId("saving-state")).toHaveTextContent("true")
    rotateBrowserSession()
    authState.user =
      transition === "switch" ? { ...user, id: "user-2", full_name: "Account B" } : null
    rerender(<Profile />)
    await act(async () => {
      resolvePut({ data: user })
      await pending
    })
    expect(authState.setUser).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()
    expect(screen.getByTestId("saving-state")).toHaveTextContent("false")
    expect(screen.getByRole("textbox", { name: "full name" })).toHaveValue(
      transition === "switch" ? "Account B" : ""
    )
  })

  it("initializes every editor field safely when optional profile records are absent", async () => {
    searchState.edit = "1"
    authState.user = {
      id: "partial-user",
      full_name: undefined,
      email: undefined,
      role: "student",
      spotify_connected: false,
      profile_detail: undefined,
      education_path: undefined,
    } as unknown as User

    render(<Profile />)

    expect(screen.getByRole("textbox", { name: "full name" })).toHaveValue("")
    expect(screen.getByRole("textbox", { name: "email" })).toHaveValue("")
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))

    await waitFor(() => expect(apiState.put).toHaveBeenCalledOnce())
    expect(apiState.put).toHaveBeenCalledWith("/users/me", {
      full_name: "",
      profile_detail: {
        about: "",
        status: "",
        telegram: "",
        achievements: "",
        department: "",
        position: "",
      },
      education_path: {
        record_book_number: "",
        institute: "",
        course: "",
        education_level: "",
        track: "",
        program: "",
      },
    })
  })

  it("rehydrates all editor defaults when a sparse profile enters edit mode", async () => {
    searchState.edit = undefined
    authState.user = {
      id: "sparse-user",
      full_name: undefined,
      email: undefined,
      role: "student",
      spotify_connected: false,
      profile_detail: undefined,
      education_path: undefined,
    } as unknown as User

    render(<Profile />)

    fireEvent.click(screen.getByText("profile:buttons.edit"))

    await waitFor(() => expect(screen.getByTestId("profile-editor")).toBeInTheDocument())
    expect(profileState.editor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        fullName: "",
        email: "",
        about: "",
        recordBookNumber: "",
        status: "",
        institute: "",
        course: "",
        educationLevel: "",
        track: "",
        program: "",
        telegram: "",
        achievements: "",
        department: "",
        position: "",
      })
    )
  })

  it("preserves in-progress editor fields during a same-account refresh", async () => {
    searchState.edit = "1"
    const { rerender } = render(<Profile />)

    fireEvent.change(screen.getByRole("textbox", { name: "full name" }), {
      target: { value: "Grace Lovelace" },
    })

    authState.user = { ...user, full_name: "Ada refreshed" } as User
    rerender(<Profile />)

    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "full name" })).toHaveValue("Grace Lovelace")
    )
  })

  it("enters edit mode when the search flag appears after the initial render", async () => {
    const { rerender } = render(<Profile />)
    expect(screen.queryByTestId("profile-editor")).not.toBeInTheDocument()

    searchState.edit = "1"
    rerender(<Profile />)

    await waitFor(() => expect(screen.getByTestId("profile-editor")).toBeInTheDocument())
    expect(screen.getByRole("textbox", { name: "full name" })).not.toHaveFocus()
  })

  it("renders a server string validation error while leaving edit mode active", async () => {
    apiState.put.mockRejectedValueOnce({ response: { data: { detail: "Email is already used" } } })
    render(<Profile />)

    fireEvent.click(screen.getByText("profile:buttons.edit"))
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))

    await waitFor(() =>
      expect(screen.getByTestId("snackbar")).toHaveTextContent("Email is already used")
    )
    expect(screen.getByTestId("profile-editor")).toBeInTheDocument()
    expect(authState.setUser).not.toHaveBeenCalled()
  })

  it("joins structured validation errors and handles generic failures", async () => {
    apiState.put.mockRejectedValueOnce({
      response: {
        data: { detail: [{ msg: "Name is required" }, { message: "Email is invalid" }] },
      },
    })
    render(<Profile />)

    fireEvent.click(screen.getByText("profile:buttons.edit"))
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))
    await waitFor(() =>
      expect(screen.getByTestId("snackbar")).toHaveTextContent("Name is required; Email is invalid")
    )

    apiState.put.mockRejectedValueOnce(new Error("network down"))
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))
    await waitFor(() =>
      expect(screen.getByTestId("snackbar")).toHaveTextContent("profile:snackbar.error")
    )

    apiState.put.mockRejectedValueOnce({ response: { data: {} } })
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))
    await waitFor(() =>
      expect(screen.getByTestId("snackbar")).toHaveTextContent("profile:snackbar.error")
    )

    apiState.put.mockRejectedValueOnce({ response: { data: { detail: { unexpected: true } } } })
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))
    await waitFor(() =>
      expect(screen.getByTestId("snackbar")).toHaveTextContent("profile:snackbar.error")
    )
  })

  it.each([
    {
      status: 422,
      data: { detail: "About is too long" },
      expectedMessage: "About is too long",
    },
    { status: 500, data: {}, expectedMessage: "profile:snackbar.error" },
  ])(
    "renders the scoped profile alert beside the global live region and retains the draft after a $status save failure",
    async ({ status, data, expectedMessage }) => {
      searchState.edit = "1"
      apiState.put.mockRejectedValueOnce({ response: { status, data } })

      render(
        <LiveRegionProvider>
          <Profile />
        </LiveRegionProvider>
      )
      const profileFeedback = screen.getByTestId("profile-save-feedback")
      fireEvent.change(screen.getByRole("textbox", { name: "full name" }), {
        target: { value: "Ada draft" },
      })
      fireEvent.change(screen.getByRole("textbox", { name: "about" }), {
        target: { value: "Unsubmitted profile text" },
      })
      fireEvent.click(screen.getByRole("button", { name: "save profile" }))

      const alert = await within(profileFeedback).findByRole("alert")
      await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2))
      expect(within(profileFeedback).getAllByRole("alert")).toHaveLength(1)
      expect(alert).toBeVisible()
      expect(alert).toHaveTextContent(expectedMessage)
      expect(screen.getByTestId("profile-editor")).toBeInTheDocument()
      expect(screen.getByRole("textbox", { name: "full name" })).toHaveValue("Ada draft")
      expect(screen.getByRole("textbox", { name: "about" })).toHaveValue("Unsubmitted profile text")
      await waitFor(() => expect(screen.getByTestId("saving-state")).toHaveTextContent("false"))
      expect(apiState.put).toHaveBeenCalledWith(
        "/users/me",
        expect.objectContaining({
          full_name: "Ada draft",
          profile_detail: expect.objectContaining({ about: "Unsubmitted profile text" }),
        })
      )
      expect(authState.setUser).not.toHaveBeenCalled()
    }
  )

  it("cancels edit mode and navigates back to the profile route", () => {
    render(<Profile />)

    fireEvent.click(screen.getByText("profile:buttons.edit"))
    fireEvent.click(screen.getByRole("button", { name: "cancel profile" }))

    expect(screen.queryByTestId("profile-editor")).not.toBeInTheDocument()
    expect(navigate).toHaveBeenCalledWith({ to: "/profile", replace: true })
  })

  it("moves keyboard focus to the profile editor and returns it after cancel", async () => {
    const keyboard = userEvent.setup()
    render(<Profile />)

    screen.getByRole("button", { name: "profile:buttons.edit" }).focus()
    await keyboard.keyboard("{Enter}")
    expect(screen.getByRole("textbox", { name: "full name" })).toHaveFocus()

    screen.getByRole("button", { name: "cancel profile" }).focus()
    await keyboard.keyboard("{Enter}")
    expect(screen.getByRole("button", { name: "profile:buttons.edit" })).toHaveFocus()
  })

  it.each([false, true])(
    "restores focus after save only if needed (outside focus: %s)",
    async (outsideFocus) => {
      let resolvePut!: (value: { data: User }) => void
      apiState.put.mockReturnValueOnce(
        new Promise<{ data: User }>((resolve) => {
          resolvePut = resolve
        })
      )
      const keyboard = userEvent.setup()
      render(
        <>
          <Profile />
          <button type="button">Stay here</button>
        </>
      )
      await keyboard.click(screen.getByRole("button", { name: "profile:buttons.edit" }))
      await keyboard.click(screen.getByRole("button", { name: "save profile" }))
      const outsideButton = screen.getByRole("button", { name: "Stay here" })
      if (outsideFocus) outsideButton.focus()

      await act(async () => {
        resolvePut({ data: user })
      })

      const editButton = screen.getByRole("button", { name: "profile:buttons.edit" })
      expect(outsideFocus ? outsideButton : editButton).toHaveFocus()
    }
  )

  it.each([
    [false, null],
    [false, undefined],
    [true, null],
    [true, undefined],
  ])("omits now playing with Spotify connected %s and no data (%s)", (spotifyConnected, data) => {
    authState.user = { ...user, spotify_connected: spotifyConnected } as User
    nowPlayingState.data = data

    render(<Profile />)

    expect(screen.queryByTestId("now-playing-card")).not.toBeInTheDocument()
  })

  it("accepts each supported now-playing identity field", () => {
    nowPlayingState.data = { track_id: "", track_name: "Named track", artists: [] }
    const { rerender } = render(<Profile />)
    expect(screen.getByTestId("now-playing-card")).toBeInTheDocument()

    nowPlayingState.data = { track_id: "", track_name: "", artists: ["Artist"] }
    rerender(<Profile />)
    expect(screen.getByTestId("now-playing-card")).toBeInTheDocument()

    nowPlayingState.data = { track_id: "", track_name: "", artists: [] }
    rerender(<Profile />)
    expect(screen.queryByTestId("now-playing-card")).not.toBeInTheDocument()
  })

  it("uses online and field defaults for partially populated users", () => {
    authState.user = {
      ...user,
      full_name: "",
      email: "",
      is_online: undefined,
      online: false,
      profile_detail: {},
      education_path: {},
      spotify_connected: false,
    } as User

    render(<Profile />)

    expect(screen.getByTestId("profile-root")).toBeInTheDocument()
    expect(screen.queryByTestId("now-playing-card")).not.toBeInTheDocument()
    expect(profileState.header).toHaveBeenLastCalledWith(
      expect.objectContaining({ isOnline: false })
    )
  })

  it("uses the null-user view without attempting Spotify playback", () => {
    authState.user = null

    render(<Profile />)

    expect(screen.getByTestId("profile-root")).toBeInTheDocument()
    expect(screen.queryByTestId("now-playing-card")).not.toBeInTheDocument()
    expect(profileState.header).toHaveBeenLastCalledWith(
      expect.objectContaining({ isOnline: true })
    )

    fireEvent.click(screen.getByTestId("qr-button"))
    expect(screen.getByTestId("qr-code")).toHaveAttribute("data-value", "")
    expect(profileState.vCard).not.toHaveBeenCalled()
  })

  it("supports the legacy Spotify connection field when deciding to show playback", () => {
    authState.user = {
      ...user,
      spotify_connected: undefined,
      spotify_is_connected: true,
    } as unknown as User

    render(<Profile />)

    expect(screen.getByTestId("now-playing-card")).toBeInTheDocument()
  })

  it("renders production motion transitions when the app is not in test mode", async () => {
    vi.stubEnv("MODE", "production")
    vi.resetModules()
    const { default: ProductionProfile } = await import("@/pages/Profile")

    render(<ProductionProfile />)

    expect(screen.getByTestId("profile-root")).toBeInTheDocument()
    expect(screen.getByTestId("profile-header")).toBeInTheDocument()
  })
  it("does not save while the origin session belongs to a different tab", () => {
    searchState.edit = "1"
    render(<Profile />)
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "other-tab", hash: null })
    )
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))
    expect(apiState.put).not.toHaveBeenCalled()
    expect(screen.getByTestId("saving-state")).toHaveTextContent("false")
  })

  it("does not show account A's delayed save error in account B's editor", async () => {
    let reject!: (reason: unknown) => void
    const pending = new Promise<never>((_resolve, rejectPromise) => {
      reject = rejectPromise
    })
    apiState.put.mockReturnValueOnce(pending)
    searchState.edit = "1"
    const { rerender } = render(<Profile />)
    fireEvent.click(screen.getByRole("button", { name: "save profile" }))
    rotateBrowserSession()
    authState.user = { ...user, id: "user-2", full_name: "Account B" }
    rerender(<Profile />)
    await act(async () => {
      reject(new Error("Account A failed"))
      await pending.catch(() => undefined)
    })
    expect(screen.queryByTestId("snackbar")).not.toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "full name" })).toHaveValue("Account B")
    expect(screen.getByTestId("saving-state")).toHaveTextContent("false")
  })
})
