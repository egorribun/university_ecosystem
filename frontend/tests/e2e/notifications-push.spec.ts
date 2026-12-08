import { expect, test, type Page, type Route } from "./test"
import { useMockApi } from "./utils/mockApi"
import { gotoWithTransientRetry } from "./utils/navigation"

const VAPID_PUBLIC_KEY = [
  "BEl62iUYgUivxIkv69y",
  "ViEuiBIa-Ib9-SkvMeAtA3LFg",
  "DzkrxZJjSgSnfc",
  "kjBJuBkr3qBUYI",
  "HBQFLXYp5Nksh8",
].join("")

async function stubNotificationApi(page: Page, permission: "granted" | "denied" | "default") {
  await page.addInitScript((perm) => {
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: class MockNotification {
        static permission: NotificationPermission = perm as NotificationPermission
        static requestPermission(): Promise<NotificationPermission> {
          return Promise.resolve(perm as NotificationPermission)
        }
        constructor(
          public title: string,
          public options?: NotificationOptions
        ) {}
        close() {}
      },
    })

    class MockPushManager {}
    Object.defineProperty(window, "PushManager", {
      configurable: true,
      writable: true,
      value: MockPushManager,
    })

    const messageListeners = new Set<EventListener>()
    const wrapListener = (listener: EventListenerOrEventListenerObject | null | undefined) => {
      if (!listener) return undefined
      if (typeof listener === "function") return listener as EventListener
      if (
        typeof listener === "object" &&
        typeof (listener as EventListenerObject).handleEvent === "function"
      ) {
        return (event: Event) => (listener as EventListenerObject).handleEvent(event)
      }
      return undefined
    }

    let currentSubscription: PushSubscription | null = null
    const mockSubscription = {
      endpoint: "https://push.example.com/mock-endpoint",
      expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: null },
      getKey: () => new Uint8Array([1, 2, 3, 4]).buffer,
      toJSON: () => ({
        endpoint: "https://push.example.com/mock-endpoint",
        keys: { p256dh: "dGVzdC1wMjU2ZGg", auth: "dGVzdC1hdXRo" },
      }),
      unsubscribe: () => {
        currentSubscription = null
        return Promise.resolve(true)
      },
    } as unknown as PushSubscription

    const mockPushManager = {
      subscribe: () => {
        currentSubscription = mockSubscription
        return Promise.resolve(mockSubscription)
      },
      getSubscription: () => Promise.resolve(currentSubscription),
      permissionState: () => Promise.resolve(perm as PermissionState),
    }

    const registration = {
      active: { state: "activated", postMessage: () => {} },
      installing: null,
      waiting: null,
      scope: window.location.origin,
      pushManager: mockPushManager,
      update: () => Promise.resolve(),
      unregister: () => Promise.resolve(true),
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as ServiceWorkerRegistration

    const serviceWorkerContainer = {
      controller: registration.active,
      ready: Promise.resolve(registration),
      register: async () => registration,
      getRegistrations: async () => [registration],
      getRegistration: async () => registration,
      addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
        if (type !== "message") return
        const wrapped = wrapListener(listener)
        if (wrapped) messageListeners.add(wrapped)
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
        if (type !== "message") return
        const wrapped = wrapListener(listener)
        if (wrapped) messageListeners.delete(wrapped)
      },
      dispatchEvent: () => false,
      oncontrollerchange: null,
      onmessage: null,
      onmessageerror: null,
      startMessages: () => {},
    } as unknown as ServiceWorkerContainer

    Object.defineProperty(serviceWorkerContainer, "__e2eMockServiceWorker", {
      configurable: false,
      enumerable: false,
      value: true,
    })

    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: serviceWorkerContainer,
    })

    const originalPermissions = navigator.permissions
    const originalQuery = originalPermissions?.query?.bind(originalPermissions)
    const permissionState: PermissionState =
      perm === "default" ? "prompt" : (perm as PermissionState)
    const mockStatus = {
      name: "notifications",
      state: permissionState,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    } as unknown as PermissionStatus
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: {
        query: (descriptor: PermissionDescriptor) => {
          if (descriptor?.name === "notifications") {
            return Promise.resolve(mockStatus)
          }
          if (originalQuery) {
            return originalQuery(descriptor)
          }
          return Promise.resolve({
            state: "prompt",
            onchange: null,
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          } as unknown as PermissionStatus)
        },
      },
    })

    ;(
      window as unknown as {
        __dispatchMockPushMessage?: (data: unknown) => void
      }
    ).__dispatchMockPushMessage = (data: unknown) => {
      const event = new MessageEvent("message", {
        data,
        origin: window.location.origin,
        source: window,
      })
      messageListeners.forEach((listener) => listener.call(serviceWorkerContainer, event))
      if (typeof serviceWorkerContainer.onmessage === "function") {
        serviceWorkerContainer.onmessage.call(serviceWorkerContainer, event)
      }
    }
  }, permission)
}

async function setupPushSubscriptionRoutes(page: Page) {
  await page.route("**/api/v1/push/vapid-public-key**", (route: Route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ publicKey: VAPID_PUBLIC_KEY }),
    })
  })

  await page.route("**/api/v1/push/subscribe**", (route: Route) => {
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "11111111-1111-4111-8111-111111111111",
        user_id: "22222222-2222-4222-8222-222222222222",
        endpoint: "https://push.example.com/mock-endpoint",
        p256dh: "dGVzdC1wMjU2ZGg",
        auth: "dGVzdC1hdXRo",
        topics: ["news.published", "events.published"],
        created_at: new Date().toISOString(),
      }),
    })
  })
}

async function openNotificationsPushAccordion(page: Page) {
  await gotoWithTransientRetry(page, "/settings?tab=notifications", {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  })
  await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })

  const pushAccordion = page.getByRole("button", { name: /Push notifications|Push-уведомления/i })
  await expect(pushAccordion).toBeVisible()
  if ((await pushAccordion.getAttribute("aria-expanded")) !== "true") {
    await pushAccordion.click()
  }
  await expect(pushAccordion).toHaveAttribute("aria-expanded", "true")
}

test.describe("Push notification UX", () => {
  test("subscribes to push notifications and shows active state", async ({ page, context }) => {
    await context.grantPermissions(["notifications"])
    await stubNotificationApi(page, "granted")

    const { login } = await useMockApi(page, { serviceWorker: "preserve" })
    await setupPushSubscriptionRoutes(page)
    await login(page)

    await openNotificationsPushAccordion(page)

    const toggle = page.getByRole("switch", {
      name: /Turn on notifications|Включить уведомления/i,
    })
    await expect(toggle).toBeVisible()
    await expect(toggle).not.toBeChecked()

    const subscribeRequest = page.waitForRequest(
      (req) => req.url().includes("/api/v1/push/subscribe") && req.method() === "POST"
    )
    await toggle.click()
    await subscribeRequest

    await expect(toggle).toBeChecked()
  })

  test("shows graceful fallback when push permission is denied", async ({ page, context }) => {
    await context.clearPermissions()
    await stubNotificationApi(page, "denied")

    const { login } = await useMockApi(page, { serviceWorker: "preserve" })
    await setupPushSubscriptionRoutes(page)
    await login(page)

    await openNotificationsPushAccordion(page)

    await expect(
      page.getByText(/Current status:.*denied|Текущее состояние:.*запрещено/i)
    ).toBeVisible()
    await expect(
      page.getByText(
        /Notifications are blocked in the browser|Уведомления заблокированы в браузере/i
      )
    ).toBeVisible()
    await expect(
      page.getByRole("switch", { name: /Turn on notifications|Включить уведомления/i })
    ).not.toBeVisible()
  })

  test("renders in-app notification when push payload is received", async ({ page, context }) => {
    await context.grantPermissions(["notifications"])
    await stubNotificationApi(page, "granted")

    const { login } = await useMockApi(page, { serviceWorker: "preserve" })
    await setupPushSubscriptionRoutes(page)
    await login(page)

    await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })

    await page.evaluate(() => {
      const dispatch = (
        window as unknown as { __dispatchMockPushMessage?: (data: unknown) => void }
      ).__dispatchMockPushMessage
      dispatch?.({
        type: "PUSH_NOTIFICATION",
        recipientUserId: "uuid-1",
        toast: {
          title: "E2E Test Notification",
          body: "This is a synthetic push test payload",
          url: "/dashboard",
          data: { url: "/dashboard", severity: "info" },
          timestamp: Date.now(),
        },
      })
    })

    const inAppToast = page
      .locator('[role="status"], [role="alert"]')
      .filter({ hasText: "E2E Test Notification" })
    await expect(inAppToast.first()).toBeVisible({ timeout: 10_000 })
  })
})
