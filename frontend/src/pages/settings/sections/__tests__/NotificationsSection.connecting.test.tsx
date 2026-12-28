import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"

import i18n from "@/i18n/config"
import { PUSH_SUBSCRIBE_TIMEOUT_MS } from "@/push/pushConnect"
import { NotificationsSection } from "@/pages/settings/sections/NotificationsSection"
import type { SettingsSectionProps } from "@/pages/settings/types"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { pushConsentStorage } from "@/utils/storage"

// The real section, hook, subscribe flow and service-worker registration run
// here; only the browser's push service and the HTTP API are faked, so the
// states a user sees while Chrome registers with Google are driven end to end.
vi.unmock("@/push/subscribe")

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const api = vi.hoisted(() => ({
  deleteSubscription: vi.fn(),
  fetchPushTopics: vi.fn(),
  fetchSessionUserId: vi.fn(),
  getVapidPublicKey: vi.fn(),
  saveSubscription: vi.fn(),
  updatePushTopics: vi.fn(),
}))
vi.mock("@/api/notifications", () => api)

const logger = vi.hoisted(() => ({ logError: vi.fn(), logWarning: vi.fn() }))
vi.mock("@/app/logger", () => logger)

const ATTEMPT_MS = PUSH_SUBSCRIBE_TIMEOUT_MS
const OWNER = "123"
const ALL_TOPICS = [
  "news.published",
  "schedule.changed",
  "events.published",
  "chat.message.created",
  "system.release",
]

const COPY = {
  en: {
    toggle: "Turn on notifications",
    connecting: "Connecting notifications… This usually takes a few seconds.",
    retrying: "Connecting is taking longer than usual, trying again…",
    enabled: "Notifications enabled",
    timeout:
      "Couldn't connect notifications: the browser didn't respond in time. Check your internet connection and turn notifications on again",
    enableFailed: "Couldn't enable notifications. Try again",
    workerNotReady:
      "The browser's service worker didn't start. Refresh the page and turn notifications on again",
  },
  ru: {
    toggle: "Включить уведомления",
    connecting: "Подключаем уведомления… Обычно это занимает несколько секунд.",
    retrying: "Подключение занимает дольше обычного, пробуем ещё раз…",
    enabled: "Уведомления включены",
    timeout:
      "Не удалось подключить уведомления: браузер не ответил вовремя. Проверьте интернет-соединение и включите уведомления ещё раз",
    enableFailed: "Не удалось включить уведомления. Попробуйте ещё раз",
    workerNotReady:
      "Сервис-воркер браузера не запустился. Обновите страницу и включите уведомления ещё раз",
  },
} as const

type Language = keyof typeof COPY

class FakeNotification {
  static permission: NotificationPermission = "granted"
  static requestPermission = vi.fn(async () => FakeNotification.permission)
}

/** The browser's registration: `subscribe()` stays pending until the test completes it. */
class FakeRegistration {
  installing = null
  waiting = null
  active = { postMessage: vi.fn() }
  current: PushSubscription | null = null
  requests: Array<(subscription: PushSubscription) => void> = []
  addEventListener = vi.fn()
  pushManager = {
    getSubscription: vi.fn(async () => this.current),
    subscribe: vi.fn(
      () =>
        new Promise<PushSubscription>((resolve) => {
          this.requests.push((subscription) => {
            this.current = subscription
            resolve(subscription)
          })
        })
    ),
  }

  /** The push service answered the oldest outstanding request. */
  answer() {
    const subscription = {
      endpoint: "https://fcm.example.test/send/connecting",
      expirationTime: null,
      options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
      toJSON: () => ({
        endpoint: "https://fcm.example.test/send/connecting",
        keys: { p256dh: "p256dh", auth: "auth" },
      }),
    } as unknown as PushSubscription
    const resolve = this.requests.shift()
    if (!resolve) throw new Error("the browser has no outstanding registration request")
    resolve(subscription)
  }
}

let registration: FakeRegistration
let setSnackbar: Mock<SettingsSectionProps["setSnackbar"]>
let queryClient: QueryClient

/** The service-worker module is loaded by a dynamic import that fake timers cannot advance. */
const untilTrue = (condition: () => boolean) =>
  act(async () => {
    await vi.waitFor(() => expect(condition()).toBe(true))
  })

const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)))
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

const installServiceWorker = (container: Record<string, unknown>) =>
  Object.defineProperty(navigator, "serviceWorker", { value: container, configurable: true })

const renderSection = async (language: Language) => {
  await i18n.changeLanguage(language)
  render(
    <QueryClientProvider client={queryClient}>
      <LazyMotion features={domAnimation}>
        <NotificationsSection
          setSnackbar={setSnackbar}
          dndEnabled={false}
          dndStart="22:00"
          dndEnd="07:00"
          dndSaving={false}
          onDndToggle={vi.fn()}
          onDndStartChange={vi.fn()}
          onDndStartBlur={vi.fn()}
          onDndEndChange={vi.fn()}
          onDndEndBlur={vi.fn()}
        />
      </LazyMotion>
    </QueryClientProvider>
  )
  await flush()
  fireEvent.click(screen.getByRole("button", { name: i18n.t("settings:notifications.push.title") }))
  await flush()
}

const pushSwitch = (language: Language) =>
  screen.getByRole("switch", { name: COPY[language].toggle })

const clickPushSwitch = async (language: Language) => {
  fireEvent.click(pushSwitch(language))
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  FakeNotification.permission = "granted"
  FakeNotification.requestPermission.mockImplementation(async () => FakeNotification.permission)
  Object.defineProperty(globalThis, "Notification", {
    value: FakeNotification,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(window, "PushManager", {
    value: function PushManager() {},
    configurable: true,
  })
  vi.stubEnv("VITE_VAPID_PUBLIC_KEY", "AQID")

  registration = new FakeRegistration()
  installServiceWorker({
    ready: Promise.resolve(registration),
    getRegistration: vi.fn(async () => registration),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })

  api.fetchPushTopics.mockResolvedValue({
    allowed: ALL_TOPICS,
    topics: ALL_TOPICS,
    has_preferences: true,
    updated_at: null,
  })
  api.saveSubscription.mockResolvedValue({})
  api.fetchSessionUserId.mockResolvedValue(OWNER)
  api.updatePushTopics.mockResolvedValue(undefined)

  useAuthStore.setState({ user: { id: OWNER } as never, loading: false })
  acceptBrowserSessionGeneration()
  setSnackbar = vi.fn<SettingsSectionProps["setSnackbar"]>()
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
})

afterEach(() => {
  cleanup()
  queryClient.clear()
  pushConsentStorage.remove()
  delete (navigator as unknown as Record<string, unknown>).serviceWorker
  delete (window as unknown as Record<string, unknown>).PushManager
  delete (globalThis as unknown as Record<string, unknown>).Notification
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe.each(["ru", "en"] as const)("push opt-in connecting states (%s)", (language) => {
  const copy = COPY[language]

  it("shows no connecting message and keeps the switch usable before the opt-in", async () => {
    await renderSection(language)

    expect(pushSwitch(language)).toBeEnabled()
    expect(pushSwitch(language)).not.toBeChecked()
    expect(screen.queryByText(copy.connecting)).not.toBeInTheDocument()
  })

  it("says it is connecting while the browser registers, then enables on success", async () => {
    await renderSection(language)

    await clickPushSwitch(language)

    // The switch stays on but cannot be touched, and the screen says why.
    expect(pushSwitch(language)).toBeChecked()
    expect(pushSwitch(language)).toBeDisabled()
    expect(screen.getByText(copy.connecting)).toBeInTheDocument()
    expect(registration.pushManager.subscribe).toHaveBeenCalledOnce()
    expect(setSnackbar).not.toHaveBeenCalled()

    await advance(3_000)
    act(() => registration.answer())
    await flush()

    expect(screen.queryByText(copy.connecting)).not.toBeInTheDocument()
    expect(pushSwitch(language)).toBeChecked()
    expect(pushSwitch(language)).toBeEnabled()
    expect(api.saveSubscription).toHaveBeenCalledOnce()
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: copy.enabled,
      severity: "success",
    })
  })

  it("announces the retry after a timeout and succeeds when the browser answers late", async () => {
    await renderSection(language)
    await clickPushSwitch(language)

    await advance(ATTEMPT_MS)

    expect(screen.queryByText(copy.connecting)).not.toBeInTheDocument()
    expect(screen.getByText(copy.retrying)).toBeInTheDocument()
    expect(pushSwitch(language)).toBeChecked()
    expect(pushSwitch(language)).toBeDisabled()
    // The retry joins the outstanding request instead of asking the browser twice.
    expect(registration.pushManager.subscribe).toHaveBeenCalledOnce()
    expect(logger.logWarning).toHaveBeenCalledWith("Push registration timed out, retrying once")

    // A 35 s registration lands inside the retry window.
    await advance(15_000)
    act(() => registration.answer())
    await flush()

    expect(screen.queryByText(copy.retrying)).not.toBeInTheDocument()
    expect(pushSwitch(language)).toBeChecked()
    expect(pushSwitch(language)).toBeEnabled()
    expect(api.saveSubscription).toHaveBeenCalledOnce()
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: copy.enabled,
      severity: "success",
    })
  })

  it("fails with a clear error after the retry, returns the switch to off and lets the user try again", async () => {
    await renderSection(language)
    await clickPushSwitch(language)

    await advance(ATTEMPT_MS)
    expect(screen.getByText(copy.retrying)).toBeInTheDocument()
    await advance(ATTEMPT_MS)

    expect(screen.queryByText(copy.retrying)).not.toBeInTheDocument()
    expect(screen.queryByText(copy.connecting)).not.toBeInTheDocument()
    expect(pushSwitch(language)).not.toBeChecked()
    expect(pushSwitch(language)).toBeEnabled()
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({ text: copy.timeout, severity: "error" })
    expect(api.saveSubscription).not.toHaveBeenCalled()
    expect(pushConsentStorage.get()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)

    // The abandoned request finally finishes; trying again finds its result.
    act(() => registration.answer())
    await flush()
    setSnackbar.mockClear()
    await clickPushSwitch(language)

    expect(registration.pushManager.subscribe).toHaveBeenCalledOnce()
    expect(pushSwitch(language)).toBeChecked()
    expect(pushSwitch(language)).toBeEnabled()
    expect(api.saveSubscription).toHaveBeenCalledOnce()
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: copy.enabled,
      severity: "success",
    })
  })

  it("reports a failure of the browser's registration with the generic error, not a timeout", async () => {
    registration.pushManager.subscribe.mockRejectedValueOnce(
      new DOMException("Registration failed - push service error", "AbortError")
    )
    await renderSection(language)

    await clickPushSwitch(language)

    expect(pushSwitch(language)).not.toBeChecked()
    expect(pushSwitch(language)).toBeEnabled()
    expect(screen.queryByText(copy.connecting)).not.toBeInTheDocument()
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: copy.enableFailed,
      severity: "error",
    })
    expect(registration.pushManager.subscribe).toHaveBeenCalledOnce()
  })

  it("reports an error from the permission prompt without connecting", async () => {
    FakeNotification.permission = "default"
    FakeNotification.requestPermission.mockRejectedValue(new Error("The prompt was dismissed"))
    await renderSection(language)

    await clickPushSwitch(language)

    expect(screen.queryByText(copy.connecting)).not.toBeInTheDocument()
    expect(pushSwitch(language)).not.toBeChecked()
    expect(pushSwitch(language)).toBeEnabled()
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: copy.enableFailed,
      severity: "error",
    })
  })

  it("registers the service worker again after a failed first install, then connects", async () => {
    // The opt-in registers a worker itself only in a production build.
    vi.stubEnv("PROD", true)
    // No worker is registered yet and `ready` stays pending, as after a failed install.
    const install: { fail?: () => void } = {}
    const failedWorker = {
      state: "installing",
      addEventListener: vi.fn((event: string, listener: () => void) => {
        if (event === "statechange") {
          install.fail = () => {
            failedWorker.state = "redundant"
            failedRegistration.installing = null
            listener()
          }
        }
      }),
    }
    const failedRegistration = {
      installing: failedWorker as unknown,
      waiting: null,
      active: null,
      addEventListener: vi.fn(),
    }
    let activate!: (value: unknown) => void
    const register = vi
      .fn()
      .mockResolvedValueOnce(failedRegistration)
      .mockImplementationOnce(async () => {
        activate(registration)
        return registration
      })
    installServiceWorker({
      ready: new Promise((resolve) => (activate = resolve)),
      getRegistration: vi.fn(async () => undefined),
      register,
      controller: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    await renderSection(language)

    // First opt-in: the worker's install fails, so there is nothing to subscribe with.
    await clickPushSwitch(language)
    await advance(2_000)
    await untilTrue(() => install.fail !== undefined)
    install.fail?.()
    await flush()

    expect(register).toHaveBeenCalledOnce()
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled()
    expect(pushSwitch(language)).not.toBeChecked()
    expect(pushSwitch(language)).toBeEnabled()
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: copy.workerNotReady,
      severity: "info",
    })

    // Second opt-in: the worker is registered again and the push connection starts.
    setSnackbar.mockClear()
    await clickPushSwitch(language)
    await advance(2_000)
    await untilTrue(() => registration.pushManager.subscribe.mock.calls.length === 1)

    expect(register).toHaveBeenCalledTimes(2)
    expect(registration.pushManager.subscribe).toHaveBeenCalledOnce()
    expect(screen.getByText(copy.connecting)).toBeInTheDocument()

    act(() => registration.answer())
    await flush()

    expect(pushSwitch(language)).toBeChecked()
    expect(pushSwitch(language)).toBeEnabled()
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: copy.enabled,
      severity: "success",
    })
  })
})
