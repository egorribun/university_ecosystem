import { act, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { axe } from "jest-axe"
import { QueryClient } from "@tanstack/react-query"

import Login from "../Login"
import { server } from "@/tests/mocks/server"
import { testUser } from "@/tests/mocks/handlers"
import i18n from "../../i18n/config"
import { createTestQueryClient, renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"

// Login's successful path warms the dashboard in the background.  Keep the
// page contract under test while making those optional dynamic imports settle
// inside this file's test environment; otherwise Vitest can tear down the
// module runner while the fire-and-forget warm-up is still resolving.
vi.mock("@/hooks/useDashboardStories", () => ({
  prefetchDashboardStories: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/hooks/useDashboardNews", () => ({
  prefetchDashboardNews: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/hooks/useDashboardEvents", () => ({
  prefetchDashboardEvents: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/api/hooks/events", () => ({
  EVENTS_PAGE_SIZE: 10,
  prefetchEventsListQuery: vi.fn().mockResolvedValue(undefined),
}))

const tAuth = (key: string, options: Record<string, unknown> = {}) => i18n.t(`auth:${key}`, options)
const matchText = (text: string) => (content: string) => content.startsWith(text)

const clients: QueryClient[] = []

interface RenderLoginOptions {
  /**
   * Opt-out of the default `/users/me → 401` msw override.
   * Default behavior (skipMeOverride: false): block /users/me so the
   * Reactive useEffect in Login.tsx (subscribes to
   * useAuthStore.user → navigate to /dashboard) doesn't fire mid-test.
   * Login UI tests don't care about authed state — they verify form
   * behavior. Set skipMeOverride: true for the dedicated
   * regression test that exercises the redirect explicitly.
   */
  skipMeOverride?: boolean
  /**
   * Override initialPath (default "/login") to inject
   * search.redirect query param for race-regression test.
   * E.g., "/login?redirect=http%3A%2F%2Flocalhost%2Fevents" exercises the
   * canonical TanStack `search.redirect` path through useLoginFlow +
   * Login.tsx useEffect + _public.tsx useEffect.
   */
  initialPath?: string
  /**
   * Override extraRoutes (default just /dashboard) to add
   * routes the redirect target may navigate to (e.g., /events). When
   * navigate({ to: "/events" }) fires, the test asserts on rendered content
   * from this extra route.
   */
  extraRoutes?: Array<{ path: string; Component: React.ComponentType }>
}

const renderLogin = async (options: RenderLoginOptions = {}) => {
  const client = createTestQueryClient()
  clients.push(client)
  if (!options.skipMeOverride) {
    // Block /users/me so Login.tsx useEffect
    // doesn't fire during form-behavior tests. See handlers.ts:373 for
    // the default mock that returns testUser.
    server.use(http.get("*/users/me", () => HttpResponse.json(null, { status: 401 })))
  }
  const result = await renderWithRouter({
    ui: Login,
    path: "/login",
    initialPath: options.initialPath ?? "/login",
    extraRoutes: options.extraRoutes ?? [
      { path: "/dashboard", Component: () => <div>Welcome!</div> },
    ],
    queryClient: client,
  })

  // AuthProvider performs the initial `/users/me` probe asynchronously.  Let
  // that decision settle before driving the form so its Zustand mirror cannot
  // update Login outside the `act` boundary established by user-event.  This
  // also prevents a late anonymous probe from racing a successful login and
  // clearing the freshly authenticated user before the redirect assertion.
  await waitFor(() => expect(useAuthStore.getState().loading).toBe(false), { timeout: 5_000 })

  return result
}

describe("Login page", () => {
  beforeEach(() => {
    localStorage.clear()
    acceptBrowserSessionGeneration()
    localStorage.setItem("ue:language", "en")
  })

  afterEach(() => {
    localStorage.clear()
    clients.splice(0).forEach((client) => client.clear())
    // Reset useAuthStore between tests. Previously this was
    // silent because Login.tsx didn't react to user state;
    // useEffect makes prior-test user-state pollution observable
    // (redirect-to-/dashboard fires immediately on mount). Match the
    // initial state from useAuthStore.ts:22-26 (loading:true optimistic).
    act(() => {
      useAuthStore.setState({
        user: null,
        loading: true,
        pendingMfa: null,
        authOperation: false,
      })
      useRegistrationNoticeStore.setState({ email: null })
    })
  })

  it("presents one centered, distraction-free sign-in form", async () => {
    await renderLogin()

    const region = screen.getByRole("region", { name: tAuth("login.title") })
    expect(region).toHaveAttribute("data-auth-screen", "login")
    expect(region.querySelectorAll("form")).toHaveLength(1)
    expect(region.querySelectorAll("img")).toHaveLength(1)
    expect(
      screen.getByRole("heading", { level: 1, name: tAuth("login.title") })
    ).toBeInTheDocument()
    expect(screen.getByText(tAuth("login.subtitle"))).toBeInTheDocument()
    expect(screen.queryByText(tAuth("login.heroBadge"))).not.toBeInTheDocument()
    expect(screen.queryByText(tAuth("login.heroHeading"))).not.toBeInTheDocument()
    expect(document.querySelector("canvas")).not.toBeInTheDocument()
  })

  it("blocks submission for invalid email", async () => {
    const user = userEvent.setup()
    await renderLogin()

    const emailInput = screen.getByLabelText(matchText(tAuth("fields.email")), {
      selector: 'input[type="email"]',
    })

    await user.type(emailInput, "invalid")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.password")), {
        selector: 'input[type="password"]',
      }),
      "secret123"
    )
    await user.click(screen.getByRole("button", { name: tAuth("actions.signIn") }))

    expect(await screen.findByText(tAuth("messages.invalidEmail"))).toBeInTheDocument()
  })

  it("submits credentials and redirects on success", async () => {
    const captured: Array<{ username: string | null; password: string | null }> = []
    server.use(
      http.post("*/auth/login", async ({ request }) => {
        const body = await request.text()
        const params = new URLSearchParams(body)
        captured.push({ username: params.get("username"), password: params.get("password") })
        return HttpResponse.json({
          access_token: "token-123",
          token_type: "bearer",
          user: testUser,
          session: { signing_key: "test-key-123" },
        })
      })
    )

    const user = userEvent.setup()
    await renderLogin()

    const emailInput = screen.getByLabelText(matchText(tAuth("fields.email")), {
      selector: 'input[type="email"]',
    })

    await user.type(emailInput, "user@example.com")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.password")), {
        selector: 'input[type="password"]',
      }),
      "secret123"
    )
    await user.click(screen.getByLabelText(tAuth("actions.showPassword")))
    await user.click(screen.getByLabelText(tAuth("actions.hideCredential")))
    await user.click(screen.getByRole("button", { name: tAuth("actions.signIn") }))

    await waitFor(() => expect(screen.getByText("Welcome!")).toBeInTheDocument())
    expect(captured).toEqual([{ username: "user@example.com", password: "secret123" }])
  }, 15000)

  // The real AuthProvider publishes the signed-in user only after `login()`
  // has returned, so the form cannot read the outcome from the store.
  it.each([
    ["remembers the address", true, "", "user@example.com"],
    ["forgets the saved address", false, "other@example.com", ""],
  ])(
    "after a password sign-in %s",
    async (_label, remember, saved, expected) => {
      if (saved) localStorage.setItem("auth:lastEmail", JSON.stringify(saved))
      server.use(
        http.post("*/auth/login", () =>
          HttpResponse.json({
            access_token: "token-123",
            token_type: "bearer",
            user: testUser,
            session: { signing_key: "test-key-123" },
          })
        )
      )
      const user = userEvent.setup()
      await renderLogin({
        initialPath: "/login?redirect=/events",
        extraRoutes: [
          { path: "/dashboard", Component: () => <div>Welcome!</div> },
          { path: "/events", Component: () => <div>Events page</div> },
        ],
      })
      const emailInput = screen.getByLabelText(matchText(tAuth("fields.email")), {
        selector: 'input[type="email"]',
      })
      await user.clear(emailInput)
      await user.type(emailInput, "user@example.com")
      await user.type(
        screen.getByLabelText(matchText(tAuth("fields.password")), {
          selector: 'input[type="password"]',
        }),
        "secret123"
      )
      const box = screen.getByRole("checkbox", { name: tAuth("actions.rememberEmail") })
      if ((box as HTMLInputElement).checked !== remember) await user.click(box)
      await user.click(screen.getByRole("button", { name: tAuth("actions.signIn") }))

      await waitFor(() => expect(screen.getByText("Events page")).toBeInTheDocument())
      expect(localStorage.getItem("auth:lastEmail")).toBe(JSON.stringify(expected))
    },
    15000
  )

  it.each([
    ["ru", "Сеанс завершён. Войдите снова."],
    ["en", "Your session has ended. Please sign in again."],
  ])("tells in %s that the session ended", async (language, text) => {
    const previous = i18n.language
    useLogoutNoticeStore.setState({ notice: "session-ended" })
    try {
      await renderLogin()
      await act(() => i18n.changeLanguage(language))
      expect(await screen.findByRole("alert")).toHaveTextContent(text)
    } finally {
      act(() => {
        useLogoutNoticeStore.setState({ notice: null })
      })
      await act(() => i18n.changeLanguage(previous))
    }
  })

  it("confirms a registration and prefills its email, never its password", async () => {
    useRegistrationNoticeStore.setState({ email: "new.student@example.com" })
    await renderLogin()

    const notice = await screen.findByRole("status")
    expect(notice).toHaveTextContent(tAuth("login.registered"))
    expect(notice).toHaveTextContent(tAuth("login.registeredExisting"))
    expect(
      within(notice).getByRole("link", { name: tAuth("login.registeredReset") })
    ).toHaveAttribute("href", "/forgot-password")
    expect(
      screen.getByLabelText(matchText(tAuth("fields.email")), { selector: 'input[type="email"]' })
    ).toHaveValue("new.student@example.com")
    expect(
      screen.getByLabelText(matchText(tAuth("fields.password")), {
        selector: 'input[type="password"]',
      })
    ).toHaveValue("")
  })

  it("shows no registration notice without a registration", async () => {
    await renderLogin()

    expect(screen.queryByText(tAuth("login.registered"))).not.toBeInTheDocument()
    expect(
      screen.getByLabelText(matchText(tAuth("fields.email")), { selector: 'input[type="email"]' })
    ).toHaveValue("")
  })

  it("clears the registration notice once an account signs in", async () => {
    useRegistrationNoticeStore.setState({ email: "new.student@example.com" })
    await renderLogin({ skipMeOverride: true })

    await waitFor(() => expect(useRegistrationNoticeStore.getState().email).toBeNull())
    expect(screen.queryByText(tAuth("login.registered"))).not.toBeInTheDocument()
  })

  it("forgets a registration once another account came and went outside the login page", async () => {
    // This tab registered an address, then left /login (say, for a reset link).
    useRegistrationNoticeStore.setState({ email: "new.student@example.com" })
    window.localStorage.setItem("auth:lastEmail", JSON.stringify("other@example.com"))
    // Another tab signs another account in, this tab adopts it, and that
    // account signs out here later: the auth store mirrors both changes.
    act(() => useAuthStore.setState({ user: { ...testUser, email: "other@example.com" } }))
    act(() => useAuthStore.setState({ user: null }))

    await renderLogin()

    expect(useRegistrationNoticeStore.getState().email).toBeNull()
    expect(screen.queryByText(tAuth("login.registered"))).not.toBeInTheDocument()
    // The form offers the signed-out account's remembered address, never the
    // registered one.
    expect(
      screen.getByLabelText(matchText(tAuth("fields.email")), { selector: 'input[type="email"]' })
    ).toHaveValue("other@example.com")
  })

  it("redirects authed user away from /login", async () => {
    // Regression test. With skipMeOverride:true, renderLogin
    // does NOT add the /users/me → 401 override → default msw (handlers.ts:373)
    // returns testUser → AuthProvider's useProfileSync populates useAuthStore
    // → Login.tsx useEffect observes user transition null→testUser
    // → fires navigate({to:"/dashboard", replace:true}) → extraRoutes' /dashboard
    // → "Welcome!" rendered. Regression-guards (route guards read
    // live Zustand) AND (Login.tsx reactive useEffect) from future
    // reverts.
    await renderLogin({ skipMeOverride: true })

    await waitFor(() => expect(screen.getByText("Welcome!")).toBeInTheDocument(), {
      timeout: 5_000,
    })
  })

  it("honors search.redirect param across authed-user redirect", async () => {
    // Race regression test.: unauth user
    // deep-links to /events → _auth.tsx:47 beforeLoad throws redirect to
    // /login?redirect=http://localhost/events → user auths → Login.tsx
    // UseEffect observes user transition null→testUser. Previously the
    // useEffect hardcoded /dashboard target, ignoring search.redirect →
    // user lands on /dashboard not /events (intended destination lost).
    // Fix: useEffect reads `useRouterState({select: s.location.search})`
    // + calls resolveRedirectPath → returns "/events" pathname → navigate
    // target is /events → "Events page" rendered (NOT "Welcome!" from /dashboard).
    //
    // skipMeOverride:true → useProfileSync populates testUser → useEffect fires
    // initialPath sets search.redirect explicitly
    // extraRoutes adds /events to the in-memory router (so navigation can resolve)
    // Test uses RELATIVE path "/events" (vs production writer's absolute URL
    // `location.href`). Helper accepts both forms — relative-path branch
    // returns the input verbatim, absolute-URL branch extracts pathname via
    // URL constructor + same-origin check. Test runs the relative branch to
    // keep the assertion environment-agnostic re: jsdom window.location.origin
    // (which equals "http://localhost" in default jsdom and matches the
    // helper's same-origin check — but the relative branch sidesteps that
    // dependency entirely for test isolation).
    await renderLogin({
      skipMeOverride: true,
      initialPath: "/login?redirect=/events",
      extraRoutes: [
        { path: "/dashboard", Component: () => <div>Welcome!</div> },
        { path: "/events", Component: () => <div>Events page</div> },
      ],
    })

    await waitFor(() => expect(screen.getByText("Events page")).toBeInTheDocument(), {
      timeout: 5_000,
    })
    // Negative assertion: /dashboard should NOT render (would happen previous)
    expect(screen.queryByText("Welcome!")).not.toBeInTheDocument()
  })

  it.each([
    ["en", "Could not validate credentials", "Incorrect email or password"],
    ["ru", "Не удалось подтвердить учётные данные", "Неверный email или пароль"],
  ])(
    "shows the UI's generic %s rejection for the backend's localized 401",
    async (language, backendDetail, expectedFeedback) => {
      // These API details come from errors.auth.credentials_invalid in the
      // backend dictionary; they deliberately differ from the UI's copy.
      localStorage.setItem("ue:language", language)
      await i18n.changeLanguage(language)
      server.use(
        http.post("*/auth/login", () =>
          HttpResponse.json({ detail: backendDetail }, { status: 401 })
        )
      )

      const user = userEvent.setup()
      await renderLogin()
      expect(document.documentElement).toHaveAttribute("lang", language)

      const emailInput = screen.getByLabelText(matchText(tAuth("fields.email")), {
        selector: 'input[type="email"]',
      })
      const identity = "user@example.com"
      const wrongPassword = crypto.randomUUID()

      await user.type(emailInput, identity)
      await user.type(
        screen.getByLabelText(matchText(tAuth("fields.password")), {
          selector: 'input[type="password"]',
        }),
        wrongPassword
      )
      await user.click(screen.getByRole("button", { name: tAuth("actions.signIn") }))

      const feedback = await screen.findByRole("alert")
      expect(feedback.textContent).toBe(expectedFeedback)
      expect(feedback.textContent?.includes(identity)).toBe(false)
      expect(feedback.textContent?.includes(wrongPassword)).toBe(false)
      expect(useAuthStore.getState().user).toBeNull()
      expect(emailInput).toBeVisible()
      expect(screen.queryByText("Welcome!")).not.toBeInTheDocument()
    }
  )

  it("shows lockout messaging with retry information", async () => {
    server.use(
      http.post("*/auth/login", () =>
        HttpResponse.json(
          {
            detail:
              "Too many failed attempts. Sign-in is temporarily limited. Try again in 2 minutes.",
          },
          { status: 423, headers: { "Retry-After": "120" } }
        )
      )
    )

    const user = userEvent.setup()
    await renderLogin()

    const emailInput = screen.getByLabelText(matchText(tAuth("fields.email")), {
      selector: 'input[type="email"]',
    })

    await user.type(emailInput, "user@example.com")
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.password")), {
        selector: 'input[type="password"]',
      }),
      "secret123"
    )
    await user.click(screen.getByRole("button", { name: tAuth("actions.signIn") }))

    const message = await screen.findByText(
      (content) =>
        content.includes("temporarily limited") && content.includes("Try again in 2 minutes")
    )
    expect(message).toBeInTheDocument()
  })

  it("transitions to MFA verification when additional challenges are required", async () => {
    // Removed vestigial `/users/me → mfa-user` override.
    // The MFA UI trigger is the POST /auth/login 202 response (handlers.ts:655-664
    // matches mfa@example.com + Password123 → returns PendingMfaResponse → useAuthApi
    // calls updatePendingMfa → useMfaFlow.loginChallenge becomes truthy → MfaChallengeView
    // renders). The previous /users/me override pre-populated useAuthStore.user, which
    // current would trigger Login.tsx's reactive useEffect → premature redirect
    // before the user could submit credentials. With the override removed, /users/me
    // resolves to 401 via renderLogin's default helper override → user stays null →
    // useEffect doesn't fire → MFA flow proceeds normally via POST /auth/login.
    const user = userEvent.setup()
    await renderLogin()

    // Wait for initial auth check to complete
    await waitFor(() => expect(screen.queryByText(/loading|загрузка/i)).not.toBeInTheDocument(), {
      timeout: 1000,
    }).catch(() => {}) // Ignore if no loading indicator

    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.email")), {
        selector: 'input[type="email"]',
      }),
      "mfa@example.com"
    )

    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.password")), {
        selector: 'input[type="password"]',
      }),
      "Password123"
    )

    await user.click(screen.getByRole("button", { name: tAuth("actions.signIn") }))

    await screen.findByText(tAuth("mfa.verifyTitle"))

    const otpInputs = await screen.findAllByRole("textbox", { name: /digit/i })
    await user.click(otpInputs[0]!)
    await user.keyboard("123456")
    // OtpEntry auto-submits on complete, so we just wait for the result
    await waitFor(() => expect(screen.getByText("Welcome!")).toBeInTheDocument())
  }, 15000)

  it("displays errors for invalid OTP attempts and allows retry", async () => {
    // Same rationale as the previous MFA test: removed vestigial
    // `/users/me → mfa-user` override. MFA flow triggers via POST /auth/login 202.
    const user = userEvent.setup()
    await renderLogin()

    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.email")), {
        selector: 'input[type="email"]',
      }),
      "mfa@example.com"
    )

    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.password")), {
        selector: 'input[type="password"]',
      }),
      "Password123"
    )

    await user.click(screen.getByRole("button", { name: tAuth("actions.signIn") }))

    await screen.findByText(tAuth("mfa.verifyTitle"))

    const otpInputs = await screen.findAllByRole("textbox", { name: /digit/i })
    await user.click(otpInputs[0]!)
    await user.keyboard("000000")
    // OtpEntry auto-submits on complete
    // The API's English detail is replaced by the interface's own wording.
    await screen.findByText(tAuth("mfa.errors.generic"))
    expect(screen.queryByText(/Invalid verification code/i)).not.toBeInTheDocument()

    // After error, OtpEntry auto-clears the inputs; typing the retry code clears
    // the stale error banner via onErrorClear and auto-submits once complete.
    await waitFor(() => expect(otpInputs[0]!).toHaveValue(""))
    await user.click(otpInputs[0]!)
    await user.keyboard("123456")
    await waitFor(() => expect(screen.getByText("Welcome!")).toBeInTheDocument())
  }, 15000)

  it("after a second factor returns to the requested page", async () => {
    const user = userEvent.setup()
    await renderLogin({
      initialPath: "/login?redirect=/events",
      extraRoutes: [
        { path: "/dashboard", Component: () => <div>Welcome!</div> },
        { path: "/events", Component: () => <div>Events page</div> },
      ],
    })
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.email")), {
        selector: 'input[type="email"]',
      }),
      "mfa@example.com"
    )
    await user.type(
      screen.getByLabelText(matchText(tAuth("fields.password")), {
        selector: 'input[type="password"]',
      }),
      "Password123"
    )
    await user.click(screen.getByRole("button", { name: tAuth("actions.signIn") }))
    await screen.findByText(tAuth("mfa.verifyTitle"))
    const otpInputs = await screen.findAllByRole("textbox", { name: /digit/i })
    await user.click(otpInputs[0]!)
    await user.keyboard("123456")
    await waitFor(() => expect(screen.getByText(/Events page|Welcome!/)).toBeInTheDocument())
    expect(screen.getByText("Events page")).toBeInTheDocument()
  }, 15000)

  it("meets basic accessibility requirements", async () => {
    const { container } = await renderLogin()
    // Wait for AuthProvider and Login component to settle (initial check/loading)
    await waitFor(() => expect(screen.queryByRole("progressbar")).not.toBeInTheDocument())

    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})
