import { expect, loginAs, test } from "./fixtures"
import type { Locator, Page } from "@playwright/test"

declare global {
  interface Window {
    __navbarLayoutShiftObserver?: PerformanceObserver
    __navbarLayoutShiftObserverSupported?: boolean
    __navbarLayoutShiftValues?: number[]
  }
}

const NAVBAR_CLS_LIMIT = 0.1
const NAVBAR_GEOMETRY_DIAGNOSTIC_LIMIT = 6
const NAVBAR_GEOMETRY_DIAGNOSTIC_COUNT_LIMIT = 99_999
const emittedNavbarGeometryRecords = new Set<string>()

interface NavbarGeometrySample {
  width: number
  contentRight: number
  settingsLeft: number
  settingsRight: number
  nameLeft: number
  nameRight: number
  messengerLeft: number
  referenceRight: number
  scrollWidth: number
  clientWidth: number
}

function boundedNavbarGeometryCount(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded >= 0 && rounded <= NAVBAR_GEOMETRY_DIAGNOSTIC_COUNT_LIMIT ? rounded : undefined
}

// Emits the exact geometry only when one of the spacing expectations below would fail.
function reportNavbarGeometryDiagnostic(sample: NavbarGeometrySample): void {
  try {
    const project = test.info().project.name
    if (project !== "desktop" && project !== "mobile") return
    const failing =
      sample.messengerLeft - sample.referenceRight < 12 ||
      sample.nameRight > sample.settingsLeft + 1 ||
      sample.settingsRight > sample.contentRight + 1 ||
      sample.scrollWidth > sample.clientWidth + 1
    if (!failing) return
    if (emittedNavbarGeometryRecords.size >= NAVBAR_GEOMETRY_DIAGNOSTIC_LIMIT) return

    const values = {
      width: boundedNavbarGeometryCount(sample.width),
      contentRight: boundedNavbarGeometryCount(sample.contentRight),
      settingsLeft: boundedNavbarGeometryCount(sample.settingsLeft),
      settingsRight: boundedNavbarGeometryCount(sample.settingsRight),
      nameLeft: boundedNavbarGeometryCount(sample.nameLeft),
      nameRight: boundedNavbarGeometryCount(sample.nameRight),
      messengerLeft: boundedNavbarGeometryCount(sample.messengerLeft),
      referenceRight: boundedNavbarGeometryCount(sample.referenceRight),
      scrollWidth: boundedNavbarGeometryCount(sample.scrollWidth),
      clientWidth: boundedNavbarGeometryCount(sample.clientWidth),
    }
    if (Object.values(values).some((value) => value === undefined)) return

    const record =
      "UE_LIVE_NAVBAR_GEOMETRY_V1 project=" +
      project +
      " width=" +
      values.width +
      " contentRight=" +
      values.contentRight +
      " settingsLeft=" +
      values.settingsLeft +
      " settingsRight=" +
      values.settingsRight +
      " nameLeft=" +
      values.nameLeft +
      " nameRight=" +
      values.nameRight +
      " messengerLeft=" +
      values.messengerLeft +
      " referenceRight=" +
      values.referenceRight +
      " scrollWidth=" +
      values.scrollWidth +
      " clientWidth=" +
      values.clientWidth +
      "\n"
    if (emittedNavbarGeometryRecords.has(record)) return
    emittedNavbarGeometryRecords.add(record)
    process.stdout.write(record)
  } catch {
    // Diagnostics must never replace the existing spacing assertions.
  }
}

async function assertDesktopNavbarSpacingMatrix(page: Page): Promise<void> {
  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")

  const context = page.context()
  for (const locale of ["ru", "en"] as const) {
    for (const theme of ["light", "dark"] as const) {
      await context.addCookies([
        { name: "ue:language", value: locale, url: liveBaseUrl },
        { name: "ue-mode", value: theme, url: liveBaseUrl },
      ])
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
      await page.evaluate(
        ({ selectedLocale, selectedTheme }) => {
          localStorage.setItem("ue:language", selectedLocale)
          localStorage.setItem("ue-mode", selectedTheme)
        },
        { selectedLocale: locale, selectedTheme: theme }
      )

      const response = await page.goto("/news", { waitUntil: "domcontentloaded" })
      const preferenceLabel = locale + "/" + theme
      expect(response?.status(), preferenceLabel + " route status").toBe(200)
      await page.waitForFunction(() => window.__APP_HYDRATED === true)
      await expect(page.locator("html"), preferenceLabel + " locale").toHaveAttribute(
        "lang",
        locale
      )
      await expect(page.locator("html"), preferenceLabel + " theme").toHaveAttribute(
        "data-color-scheme",
        theme
      )
      await page.evaluate(() => document.fonts.ready)

      const navbar = page.locator("nav.vt-navbar")
      await expect(navbar, preferenceLabel + " navbar").toBeVisible()
      const mapLink = navbar.locator("#navbar-link-map")
      const overflowTrigger = navbar.locator(
        '.navbar-desktop-overflow button[aria-haspopup="menu"]'
      )
      const messenger = navbar.locator("#global-messenger-btn")
      const notifications = navbar.locator("#global-notifications-btn")
      const account = navbar.locator("#navbar-account-btn")

      for (const width of [1440, 1349, 1350, 1920]) {
        const label = preferenceLabel + "/" + width
        await page.setViewportSize({ width, height: 900 })
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            )
        )
        if (width < 1350) {
          await expect(overflowTrigger, label + " tablet overflow").toBeVisible()
          await expect(mapLink, label + " map moves to overflow").toHaveCount(0)
        } else {
          await expect(mapLink, label + " map link").toBeVisible()
          await expect(overflowTrigger, label + " full navigation").toHaveCount(0)
        }
        await expect(messenger, label + " messenger action").toBeVisible()
        await expect(notifications, label + " notifications action").toBeVisible()
        await expect(account, label + " account menu action").toBeVisible()

        const reference = width < 1350 ? overflowTrigger : mapLink
        const referenceBox = await reference.boundingBox()
        const messengerBox = await messenger.boundingBox()
        const notificationsBox = await notifications.boundingBox()
        const accountBox = await account.boundingBox()
        const contentBox = await page.locator("nav.vt-navbar > div > div").boundingBox()
        if (!referenceBox || !messengerBox || !notificationsBox || !accountBox || !contentBox) {
          throw new Error(label + " navbar geometry was unavailable")
        }
        const contentMetrics = await page
          .locator("nav.vt-navbar > div > div")
          .evaluate((element) => ({
            clientWidth: element.clientWidth,
            scrollWidth: element.scrollWidth,
          }))
        // The record keeps its field names for the evidence parser: "settings" is
        // the account menu trigger (the last action) and "name" the action before it.
        reportNavbarGeometryDiagnostic({
          width,
          contentRight: contentBox.x + contentBox.width,
          settingsLeft: accountBox.x,
          settingsRight: accountBox.x + accountBox.width,
          nameLeft: notificationsBox.x,
          nameRight: notificationsBox.x + notificationsBox.width,
          messengerLeft: messengerBox.x,
          referenceRight: referenceBox.x + referenceBox.width,
          scrollWidth: contentMetrics.scrollWidth,
          clientWidth: contentMetrics.clientWidth,
        })
        expect(
          messengerBox.x - (referenceBox.x + referenceBox.width),
          label + " reserved nav-to-action gap"
        ).toBeGreaterThanOrEqual(12)
        expect(
          notificationsBox.x + notificationsBox.width,
          label + " notifications stay before the account menu"
        ).toBeLessThanOrEqual(accountBox.x + 1)
        expect(
          accountBox.x + accountBox.width,
          label + " account menu stays inside the action layout"
        ).toBeLessThanOrEqual(contentBox.x + contentBox.width + 1)
        expect(
          contentMetrics.scrollWidth,
          label + " navbar content does not overflow horizontally"
        ).toBeLessThanOrEqual(contentMetrics.clientWidth + 1)

        // The identity moved from the header into the account menu, so a long
        // name can no longer widen the action row; the menu shows it instead.
        await assertAccountMenuIdentity(page, label)

        if (width >= 1350) {
          // In-memory DOM text only; closing the menu unmounts the mutated header.
          await account.click()
          const menu = page.locator("#navbar-account-menu")
          const identity = page.locator("#navbar-account-menu-header p").first()
          await expect(menu, label + " account menu reopens").toBeVisible()
          await expect(identity, label + " account menu identity").toHaveText(/\S/u)
          try {
            await identity.evaluate((element) => {
              element.textContent =
                "Synthetic profile name longer than the account menu width ".repeat(3)
            })
            await page.evaluate(
              () =>
                new Promise<void>((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                )
            )
            const syntheticSurfaceBox = await menu.locator("xpath=..").boundingBox()
            const syntheticAccountBox = await account.boundingBox()
            const syntheticIdentity = await identity.evaluate((element) => ({
              clientWidth: element.clientWidth,
              scrollWidth: element.scrollWidth,
              overflow: getComputedStyle(element).textOverflow,
            }))
            const syntheticMetrics = await page
              .locator("nav.vt-navbar > div > div")
              .evaluate((element) => ({
                clientWidth: element.clientWidth,
                scrollWidth: element.scrollWidth,
              }))
            if (!syntheticSurfaceBox || !syntheticAccountBox) {
              throw new Error(label + " synthetic account identity geometry was unavailable")
            }
            expect(
              syntheticIdentity.overflow,
              label + " long synthetic name is truncated inside the menu"
            ).toBe("ellipsis")
            expect(
              syntheticSurfaceBox.x + syntheticSurfaceBox.width,
              label + " account menu stays inside the viewport with a long name"
            ).toBeLessThanOrEqual(width + 1)
            expect(
              syntheticMetrics.scrollWidth,
              label + " long synthetic name does not overflow the navbar"
            ).toBeLessThanOrEqual(syntheticMetrics.clientWidth + 1)
          } finally {
            await page.keyboard.press("Escape")
            await expect(menu, label + " account menu closes after the probe").toHaveCount(0)
          }
        }
      }
    }
  }
}

test.use({ trace: "off", screenshot: "off", video: "off" })

test("navbar compact-on-scroll keeps layout shift below 0.1", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Navbar CLS acceptance uses desktop Chromium")

  await page.setViewportSize({ width: 1440, height: 900 })
  await loginAs(page, "student")

  await page.addInitScript(() => {
    window.__navbarLayoutShiftValues = []
    const supported =
      typeof PerformanceObserver !== "undefined" &&
      (PerformanceObserver.supportedEntryTypes?.includes("layout-shift") ?? false)
    window.__navbarLayoutShiftObserverSupported = supported
    if (!supported) return

    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & { hadRecentInput?: boolean; value?: number }
        if (!shift.hadRecentInput) window.__navbarLayoutShiftValues?.push(shift.value ?? 0)
      }
    })
    observer.observe({ type: "layout-shift", buffered: true })
    window.__navbarLayoutShiftObserver = observer
  })

  await page.goto("/news")
  await expect(page.getByRole("main")).toBeVisible()
  // The server-rendered page is visible before hydration, and the router
  // restores the scroll offset after its first client render. Scrolling before
  // that point can be undone, so wait for the client tree like the spacing
  // matrix below.
  await page.waitForFunction(() => window.__APP_HYDRATED === true)

  const decodedNavbarImages = await page.evaluate(async () => {
    await document.fonts.ready
    const images = Array.from(document.querySelectorAll<HTMLImageElement>("nav.vt-navbar img"))
    await Promise.all(images.map((image) => image.decode()))
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    )
    return images.filter((image) => image.complete && image.naturalWidth > 0).length
  })
  expect(decodedNavbarImages).toBeGreaterThan(0)

  const navbar = page.locator("nav.vt-navbar")
  await expect(navbar).toBeVisible()
  const scrollRange = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight
  )
  expect(scrollRange).toBeGreaterThan(180)

  const supported = await page.evaluate(() => window.__navbarLayoutShiftObserverSupported ?? false)
  expect(supported, "Chromium must expose layout-shift PerformanceObserver entries").toBe(true)

  const initialRect = await navbar.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return { top: rect.top, height: rect.height }
  })
  // Each poll sample asks for the offset again, so a scroll that was undone
  // after the first request is requested once more. The poll keeps the
  // configured expect timeout and reports its last sample on failure.
  let lastScrollSample = { scrollY: Number.NaN, scrollRange: Number.NaN }
  try {
    await expect
      .poll(async () => {
        lastScrollSample = await page.evaluate(() => {
          window.scrollTo(0, 180)
          return {
            scrollY: window.scrollY,
            scrollRange: document.documentElement.scrollHeight - window.innerHeight,
          }
        })
        return lastScrollSample.scrollY
      })
      .toBe(180)
  } catch (error) {
    // A static `message` option cannot carry the sample and would also replace
    // the "expect(received)" header that the live diagnostics classify.
    if (error instanceof Error) {
      error.message +=
        "\n\nLast scroll sample: scrollY=" +
        lastScrollSample.scrollY +
        " scrollRange=" +
        lastScrollSample.scrollRange
    }
    throw error
  }
  await page.waitForFunction(() =>
    document.querySelector("nav.vt-navbar > div")?.classList.contains("relative")
  )
  const compactRect = await navbar.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return { top: rect.top, height: rect.height }
  })

  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForFunction(
    () => !document.querySelector("nav.vt-navbar > div")?.classList.contains("relative")
  )
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
  await page.evaluate(async () => {
    const pill = document.querySelector("nav.vt-navbar > div")
    await Promise.all(
      (pill?.getAnimations() ?? []).map((animation) => animation.finished.catch(() => undefined))
    )
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    )
  })

  const finalMetrics = await page.evaluate(() => {
    const observer = window.__navbarLayoutShiftObserver
    for (const entry of observer?.takeRecords() ?? []) {
      const shift = entry as PerformanceEntry & { hadRecentInput?: boolean; value?: number }
      if (!shift.hadRecentInput) window.__navbarLayoutShiftValues?.push(shift.value ?? 0)
    }
    observer?.disconnect()
    window.__navbarLayoutShiftObserver = undefined
    const rect = document.querySelector("nav.vt-navbar")?.getBoundingClientRect()
    return {
      cls: window.__navbarLayoutShiftValues?.reduce((total, value) => total + value, 0) ?? 0,
      top: rect?.top ?? Number.NaN,
      height: rect?.height ?? Number.NaN,
    }
  })

  expect(compactRect.top).toBeCloseTo(initialRect.top, 0)
  expect(compactRect.height).toBeCloseTo(initialRect.height, 0)
  expect(finalMetrics.top).toBeCloseTo(initialRect.top, 0)
  expect(finalMetrics.height).toBeCloseTo(initialRect.height, 0)
  expect(finalMetrics.cls).toBeLessThan(NAVBAR_CLS_LIMIT)
  await assertDesktopNavbarSpacingMatrix(page)
})

async function navbarShellRect(page: Page): Promise<{ top: number; height: number }> {
  return page.locator("nav.vt-navbar").evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return { top: rect.top, height: rect.height }
  })
}

test("mobile drawer traps keyboard focus, closes with Escape, and releases scroll lock", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await loginAs(page, "student")

  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 })
    await page.goto("/dashboard")
    await expect(page.getByRole("main")).toBeVisible()

    const menuTrigger = page.locator('button[aria-controls="mobile-drawer"]')
    await expect(menuTrigger).toBeVisible()
    const triggerSize = await menuTrigger.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return { width: rect.width, height: rect.height }
    })
    expect(triggerSize.width, `${width}px menu trigger width`).toBeGreaterThanOrEqual(44)
    expect(triggerSize.height, `${width}px menu trigger height`).toBeGreaterThanOrEqual(44)

    const previousBodyOverflow = await page.evaluate(() => document.body.style.overflow)
    await menuTrigger.click()

    const drawer = page.getByRole("dialog")
    await expect(drawer).toBeVisible()
    await expect(drawer).toHaveAttribute("aria-modal", "true")
    await expect(menuTrigger).toHaveAttribute("aria-expanded", "true")
    await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe("hidden")

    const closeButton = drawer.getByRole("button").first()
    await assertDrawerCloseReady(closeButton, width)
    const closeSize = await closeButton.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return { width: rect.width, height: rect.height }
    })
    expect(closeSize.width, `${width}px drawer close width`).toBeGreaterThanOrEqual(44)
    expect(closeSize.height, `${width}px drawer close height`).toBeGreaterThanOrEqual(44)

    const firstNavigationLink = drawer.locator("a.mobile-nav-link").first()
    const lastNavigationLink = drawer.locator("a.mobile-nav-link").last()
    await expect(firstNavigationLink).toBeVisible()
    const navigationLinkSize = await firstNavigationLink.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return { width: rect.width, height: rect.height }
    })
    expect(navigationLinkSize.width, `${width}px drawer link width`).toBeGreaterThanOrEqual(44)
    expect(navigationLinkSize.height, `${width}px drawer link height`).toBeGreaterThanOrEqual(44)

    await page.keyboard.press("Shift+Tab")
    await expect(lastNavigationLink).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(closeButton).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(drawer).toBeHidden()
    await expect(menuTrigger).toHaveAttribute("aria-expanded", "false")
    await expect(menuTrigger).toBeFocused()
    await expect
      .poll(() => page.evaluate(() => document.body.style.overflow))
      .toBe(previousBodyOverflow)
    await test.step(`drawer transform motion settles at ${width}px`, () =>
      assertLiveDrawerTransformMotion(page, width))
  }
})

test("mobile navbar shell geometry stays fixed through scrolling and route navigation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await loginAs(page, "student")
  await page.goto("/news")
  await expect(page.getByRole("main")).toBeVisible()
  // The router's first client render resets the scroll position; scroll only
  // after hydration so that reset cannot undo the scroll below.
  await page.waitForFunction(() => window.__APP_HYDRATED === true)

  const navbar = page.locator("nav.vt-navbar")
  await expect(navbar).toBeVisible()
  const initial = await navbarShellRect(page)
  expect(initial.top).toBeCloseTo(0, 0)
  expect(initial.height).toBeGreaterThanOrEqual(64)

  await page.evaluate(() => window.scrollTo(0, 180))
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(180)
  const compact = await navbarShellRect(page)
  expect(compact.top).toBeCloseTo(initial.top, 0)
  expect(compact.height).toBeCloseTo(initial.height, 0)

  await page.locator('nav a[data-tab-key="/events"]').click()
  await expect(page).toHaveURL(/\/events\/?$/u)
  await expect(page.getByRole("main")).toBeVisible()
  await expect(page.locator('nav a[data-tab-key="/events"]')).toHaveAttribute(
    "aria-current",
    "page"
  )
  const afterNavigation = await navbarShellRect(page)
  expect(afterNavigation.top).toBeCloseTo(initial.top, 0)
  expect(afterNavigation.height).toBeCloseTo(initial.height, 0)

  await page.evaluate(() => window.scrollTo(0, 180))
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(180)
  const afterNavigationScroll = await navbarShellRect(page)
  expect(afterNavigationScroll.top).toBeCloseTo(initial.top, 0)
  expect(afterNavigationScroll.height).toBeCloseTo(initial.height, 0)
})

test("tablet overflow navigation is keyboard operable and restores focus on Escape", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 900 })
  await loginAs(page, "student")
  await page.goto("/news")
  await expect(page.getByRole("main")).toBeVisible()

  const navbar = page.locator("nav.vt-navbar")
  await expect(navbar).toBeVisible()
  const drawerTrigger = page.locator('button[aria-controls="mobile-drawer"]')
  await expect(drawerTrigger).toBeVisible()
  await expect(drawerTrigger).toHaveAttribute("aria-expanded", "false")
  await expect(navbar.locator(".navbar-desktop-nav")).toHaveCount(0)
  const drawerTriggerSize = await drawerTrigger.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return { width: rect.width, height: rect.height }
  })
  expect(drawerTriggerSize.width).toBeGreaterThanOrEqual(44)
  expect(drawerTriggerSize.height).toBeGreaterThanOrEqual(44)

  const previousBodyOverflow = await page.evaluate(() => document.body.style.overflow)
  await drawerTrigger.click()
  const drawer = page.getByRole("dialog")
  await expect(drawer).toBeVisible()
  await expect(drawer).toHaveAttribute("aria-modal", "true")
  await expect(drawerTrigger).toHaveAttribute("aria-expanded", "true")
  await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe("hidden")
  await page.keyboard.press("Escape")
  await expect(drawer).toBeHidden()
  await expect(drawerTrigger).toHaveAttribute("aria-expanded", "false")
  await expect(drawerTrigger).toBeFocused()
  await expect
    .poll(() => page.evaluate(() => document.body.style.overflow))
    .toBe(previousBodyOverflow)

  await page.setViewportSize({ width: 1025, height: 900 })
  await expect(drawerTrigger).toHaveCount(0)
  await expect(navbar.locator(".navbar-desktop-nav")).toBeVisible()

  const overflowTrigger = navbar.locator('.navbar-desktop-overflow button[aria-haspopup="menu"]')
  await expect(overflowTrigger).toBeVisible()
  const triggerSize = await overflowTrigger.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return { width: rect.width, height: rect.height }
  })
  expect(triggerSize.width).toBeGreaterThanOrEqual(44)
  expect(triggerSize.height).toBeGreaterThanOrEqual(44)

  await overflowTrigger.focus()
  await page.keyboard.press("Enter")
  const overflowMenu = page.getByRole("menu")
  await expect(overflowMenu).toBeVisible()
  const firstMenuItem = overflowMenu.getByRole("menuitem").first()
  await expect(firstMenuItem).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(overflowMenu).toBeHidden()
  await expect(overflowTrigger).toBeFocused()
})

// («Устранить просадки FPS»). The traceability gap asks to "sample
// requestAnimationFrame deltas during a scripted scroll, and assert a bound on dropped
// frames (for example no frame gap above 100 ms)" at 1440 and 390, RU, light.
const NAVBAR_SCROLL_FRAME_GAP_LIMIT_MS = 100
// One step per frame keeps the scroll script-driven and frame-locked. 1200 px is enough
// to cross the 72 px compact threshold and come back through the 24 px exit threshold.
const NAVBAR_SCROLL_STEP_PX = 24
const NAVBAR_SCROLL_MAX_DISTANCE_PX = 1200
// Trailing frames at the top include the expanded-morph commit in the measured window.
const NAVBAR_SCROLL_SETTLE_FRAMES = 6
const NAVBAR_DEFERRED_OVERLAYS_READY_EVENT = "ue:deferred-global-overlays-ready"

type NavbarScrollProbeWindow = Window & { __ueDeferredGlobalOverlaysReady?: boolean }

test("navbar scripted scroll keeps every animation frame gap within 100 ms", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "mobile"
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 })
  await page.addInitScript((eventName: string) => {
    const probe = window as NavbarScrollProbeWindow
    probe.__ueDeferredGlobalOverlaysReady = false
    window.addEventListener(
      eventName,
      () => {
        probe.__ueDeferredGlobalOverlaysReady = true
      },
      { once: true }
    )
  }, NAVBAR_DEFERRED_OVERLAYS_READY_EVENT)
  await loginAs(page, "student")

  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")
  await page.context().addCookies([
    { name: "ue:language", value: "ru", url: liveBaseUrl },
    { name: "ue-mode", value: "light", url: liveBaseUrl },
  ])
  await page.emulateMedia({ colorScheme: "light" })
  await page.evaluate(() => {
    localStorage.setItem("ue:language", "ru")
    localStorage.setItem("ue-mode", "light")
  })

  await page.goto("/news")
  await expect(page.getByRole("main")).toBeVisible()
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
  // The deferred global overlays mount on a timer or on the first input. Waiting for their
  // readiness event keeps that lazy chunk out of the measured frames.
  await page.waitForFunction(
    () => (window as NavbarScrollProbeWindow).__ueDeferredGlobalOverlaysReady === true
  )
  await page.evaluate(async () => {
    await document.fonts.ready
    const images = Array.from(document.querySelectorAll<HTMLImageElement>("nav.vt-navbar img"))
    await Promise.all(images.map((image) => image.decode()))
  })
  await expect(page.locator("nav.vt-navbar")).toBeVisible()

  const scrollRange = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight
  )
  expect(scrollRange, "seeded News scrolls past the compact threshold").toBeGreaterThan(180)
  const distance = Math.min(scrollRange, NAVBAR_SCROLL_MAX_DISTANCE_PX)
  const frames = await recordNavbarScriptedScroll(page, distance)

  const stepsPerDirection = Math.ceil(distance / NAVBAR_SCROLL_STEP_PX)
  expect(frames.timestamps, "every scripted scroll frame is sampled").toHaveLength(
    2 * stepsPerDirection + NAVBAR_SCROLL_SETTLE_FRAMES
  )
  expect(frames.compactSeen, "the scripted scroll enters the compact navbar").toBe(true)
  expect(frames.finalScrollY, "the scripted scroll returns to the top").toBe(0)
  await page.waitForFunction(
    () => !document.querySelector("nav.vt-navbar > div")?.classList.contains("relative")
  )

  const frameGaps = frames.timestamps
    .slice(1)
    .map((timestamp, index) => timestamp - frames.timestamps[index]!)
  const largestFrameGap = Math.max(...frameGaps)
  expect(
    largestFrameGap,
    `largest requestAnimationFrame gap over ${frameGaps.length} scripted scroll frames`
  ).toBeLessThanOrEqual(NAVBAR_SCROLL_FRAME_GAP_LIMIT_MS)
})

// Keep helpers below the live declarations: their line numbers identify diagnostic evidence.
async function assertAccountMenuIdentity(page: Page, label: string): Promise<void> {
  const navbar = page.locator("nav.vt-navbar")
  const account = navbar.locator("#navbar-account-btn")

  // No username or settings gear remains in the header row.
  await expect(navbar.locator(".navbar-user-name"), label + " header username").toHaveCount(0)
  await expect(navbar.locator("#navbar-settings-btn"), label + " header settings").toHaveCount(0)
  await expect(account, label + " account menu").toHaveAttribute("aria-haspopup", "menu")
  await expect(account, label + " account menu name").toHaveAccessibleName(/\S/u)
  const target = await account.boundingBox()
  if (!target) throw new Error(label + " account menu geometry was unavailable")
  expect(target.width, label + " account menu target width").toBeGreaterThanOrEqual(44)
  expect(target.height, label + " account menu target height").toBeGreaterThanOrEqual(44)

  await account.click()
  const menu = page.locator("#navbar-account-menu")
  await expect(menu, label + " account menu opens").toBeVisible()
  await expect(menu, label + " account menu identity").toHaveAccessibleDescription(/\S/u)
  await expect(menu.getByRole("menuitem"), label + " account menu items").toHaveCount(3)
  await page.keyboard.press("Escape")
  await expect(menu, label + " account menu closes").toHaveCount(0)
  await expect(account, label + " focus returns to the account menu").toBeFocused()
}

interface NavbarScriptedScrollFrames {
  timestamps: number[]
  compactSeen: boolean
  finalScrollY: number
}

/**
 * Scroll the document down and back in the page's own animation frames: one step per
 * requestAnimationFrame callback, recording each callback timestamp and whether the
 * navbar pill has entered its compact state.
 */
async function recordNavbarScriptedScroll(
  page: Page,
  distance: number
): Promise<NavbarScriptedScrollFrames> {
  return page.evaluate(
    ({ scrollDistance, step, settleFrames }) =>
      new Promise<NavbarScriptedScrollFrames>((resolve) => {
        const isCompact = () =>
          document.querySelector("nav.vt-navbar > div")?.classList.contains("relative") === true
        const timestamps: number[] = []
        let position = 0
        let returning = false
        let compactSeen = false
        let remainingSettleFrames = settleFrames
        const frame = (timestamp: number) => {
          timestamps.push(timestamp)
          compactSeen ||= isCompact()
          if (!returning) {
            position = Math.min(scrollDistance, position + step)
            returning = position === scrollDistance
          } else if (position > 0) {
            position = Math.max(0, position - step)
          } else {
            remainingSettleFrames -= 1
            if (remainingSettleFrames === 0) {
              resolve({ timestamps, compactSeen, finalScrollY: window.scrollY })
              return
            }
          }
          window.scrollTo({ top: position, behavior: "instant" })
          requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      }),
    {
      scrollDistance: distance,
      step: NAVBAR_SCROLL_STEP_PX,
      settleFrames: NAVBAR_SCROLL_SETTLE_FRAMES,
    }
  )
}

/** Check the focused layout box, then measure the physical target when stable. */
async function assertDrawerCloseReady(closeButton: Locator, viewportWidth: number): Promise<void> {
  await expect(closeButton).toBeFocused()
  const layout = await closeButton.evaluate((element) => {
    const style = getComputedStyle(element)
    const size = (value: string) => Number.parseFloat(value)
    const contentBox = style.boxSizing === "content-box"
    return {
      width:
        size(style.width) +
        (contentBox
          ? size(style.paddingLeft) +
            size(style.paddingRight) +
            size(style.borderLeftWidth) +
            size(style.borderRightWidth)
          : 0),
      height:
        size(style.height) +
        (contentBox
          ? size(style.paddingTop) +
            size(style.paddingBottom) +
            size(style.borderTopWidth) +
            size(style.borderBottomWidth)
          : 0),
    }
  })
  expect(layout.width, `${viewportWidth}px drawer close layout width`).toBeGreaterThanOrEqual(44)
  expect(layout.height, `${viewportWidth}px drawer close layout height`).toBeGreaterThanOrEqual(44)
  // The drawer's translate spring can transiently produce a fractional DOMRect.
  await closeButton.click({ trial: true })
  await expect(closeButton).toBeFocused()
}

type LiveDrawerSample = { x: number; width: number }
type LiveDrawerProbe = {
  stop: () => { samples: LiveDrawerSample[]; overflow: boolean; invalid: boolean }
}
type LiveDrawerProbeWindow = Window & { __r56LiveDrawerProbe?: LiveDrawerProbe }

async function assertLiveDrawerTransformMotion(page: Page, viewportWidth: number): Promise<void> {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" })
  const trigger = page.locator('button[aria-controls="mobile-drawer"]')
  const drawer = page.locator('#mobile-drawer[role="dialog"]')
  await expect(trigger).toHaveAttribute("aria-expanded", "false")

  await page.evaluate(() => {
    const probeWindow = window as LiveDrawerProbeWindow
    if (probeWindow.__r56LiveDrawerProbe) throw new Error("drawer transform probe already exists")
    const samples: LiveDrawerSample[] = []
    let overflow = false
    let invalid = false
    let frame = 0
    const sample = () => {
      const element = document.querySelector<HTMLElement>('#mobile-drawer[role="dialog"]')
      if (element) {
        try {
          const value = getComputedStyle(element).transform
          const x = value === "none" ? 0 : new DOMMatrixReadOnly(value).m41
          const width = element.getBoundingClientRect().width
          if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0) invalid = true
          else if (samples.length < 600) samples.push({ x, width })
          else overflow = true
        } catch {
          invalid = true
        }
      }
      frame = requestAnimationFrame(sample)
    }
    frame = requestAnimationFrame(sample)
    probeWindow.__r56LiveDrawerProbe = {
      stop: () => {
        cancelAnimationFrame(frame)
        delete probeWindow.__r56LiveDrawerProbe
        return { samples, overflow, invalid }
      },
    }
  })

  let result: { samples: LiveDrawerSample[]; overflow: boolean; invalid: boolean }
  try {
    await trigger.click()
    await expect(drawer).toBeVisible()
    await expect
      .poll(() =>
        drawer.evaluate((element) => {
          const value = getComputedStyle(element).transform
          return Math.abs(value === "none" ? 0 : new DOMMatrixReadOnly(value).m41)
        })
      )
      .toBeLessThanOrEqual(0.5)
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
        )
    )
  } finally {
    result = await page.evaluate(() => {
      const probe = (window as LiveDrawerProbeWindow).__r56LiveDrawerProbe
      if (!probe) throw new Error("drawer transform probe is missing")
      return probe.stop()
    })
  }

  expect(result.overflow, `${viewportWidth}px drawer transform capture must not truncate`).toBe(
    false
  )
  expect(result.invalid, `${viewportWidth}px drawer transform samples must be valid`).toBe(false)
  expect(
    result.samples.length,
    `${viewportWidth}px drawer is sampled across browser frames`
  ).toBeGreaterThan(1)
  const intermediate = result.samples.filter(
    ({ x, width: drawerWidth }) => x > 1 && x < drawerWidth - 1
  )
  expect(
    intermediate.length,
    `${viewportWidth}px drawer animation produces intermediate translateX frames`
  ).toBeGreaterThan(0)
  expect(
    Math.abs(result.samples.at(-1)?.x ?? Number.POSITIVE_INFINITY),
    `${viewportWidth}px drawer settles at translateX(0)`
  ).toBeLessThanOrEqual(0.5)

  await page.keyboard.press("Escape")
  await expect(drawer).toBeHidden()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expect(trigger).toBeFocused()
}
