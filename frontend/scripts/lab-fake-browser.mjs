// A stand-in for the Playwright objects the lab recorders drive. It keeps state
// instead of canned answers: a click before hydration is lost, a step is slow only
// when throttled, a shift appears only during the scroll, the camera moves only on
// input. So a recorder that skips one of those steps fails its tests.

import { isAppHydratedInPage } from "./lab-browser.mjs"
import {
  drainInpInPage,
  installInpObserverInPage,
  resetInpInPage,
  waitTwoFramesInPage,
} from "./lab-inp-measure.mjs"
import {
  drainClsInPage,
  installClsObserverInPage,
  readNavbarContentInPage,
  readRectInPage,
  scriptedScrollInPage,
  scrollToInPage,
  settleNavbarInPage,
  startLongTasksInPage,
  stopLongTasksInPage,
  waitFramesInPage,
} from "./lab-navbar-map-measure.mjs"

export const FAKE_ORIGIN = "http://127.0.0.1:8080"
export const FAKE_CREDENTIALS = Object.freeze({
  email: "student@example.test",
  password: ["fixture", "input"].join("-"),
})
export const FAKE_TIMEOUTS = Object.freeze({
  navigationMs: 100,
  hydrationMs: 100,
  actionMs: 100,
  settleMs: 40,
})

export function createFakeLab(options = {}) {
  const log = []
  const cookies = new Map()
  let loggedIn = false
  let launches = 0

  const answer = (status) => ({ status: () => status })
  const request = {
    async get(url, init = {}) {
      log.push({ type: "get", url, init })
      if (url.endsWith("/api/v1/auth/csrf-cookie")) {
        cookies.set("csrf_token", "csrf").set("_csrf_anon_nonce", "nonce")
        return answer(200)
      }
      if (init.headers?.Authorization) return answer(loggedIn ? 200 : 401)
      return answer(options.usersMeStatus ?? (loggedIn ? 200 : 401))
    },
    async post(url, init = {}) {
      log.push({ type: "post", url, init })
      if (url.endsWith("/api/v1/auth/logout")) {
        loggedIn = false
        return answer(200)
      }
      if (options.loginError) throw options.loginError
      const status = options.loginStatus ?? 200
      if (status === 200) {
        loggedIn = true
        cookies.set("access_token_v2", "session")
      }
      return answer(status)
    },
  }

  function makePage() {
    const initScripts = new Set()
    const listeners = new Map()
    const state = {
      url: "about:blank",
      hydrated: false,
      throttled: false,
      entries: [],
      shifts: [],
      longTasks: null,
      expanded: false,
      interaction: 0,
    }
    const emit = (event, payload) => {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    }
    const setZoom = (delta) => {
      const url = new URL(state.url)
      url.searchParams.set("z", String(Number(url.searchParams.get("z")) + delta))
      state.url = url.href
      if (options.hangingTileAfterZoom) {
        emit("request", { url: () => "https://tiles.openfreemap.org/data/v3/2.pbf" })
      }
      state.longTasks?.push({ startTime: state.longTasks.length, duration: 60 })
    }

    const makeLocator = (selector) => {
      const hidden = () =>
        (options.hidden ?? []).includes(selector) ||
        (selector === "#navbar-account-btn" && !loggedIn)
      const locator = {
        first: () => locator,
        nth: () => locator,
        async waitFor() {
          if (hidden()) throw new Error(`${selector} is not visible`)
        },
        async click() {
          log.push({ type: "click", selector, hydrated: state.hydrated })
          if (selector === "zoom-in") {
            if (!options.deadZoomButton) setZoom(1)
            return
          }
          if (!state.hydrated || options.deadClicks) return
          state.expanded = true
          state.interaction += 1
          if (!options.silentSelectors?.includes(selector)) {
            state.entries.push({
              interactionId: state.interaction,
              name: "click",
              duration: state.throttled ? 950 : 40,
            })
          }
        },
        async type() {},
        async getAttribute() {
          return String(state.expanded)
        },
        async scrollIntoViewIfNeeded() {},
        async boundingBox() {
          return options.canvasBox === undefined
            ? { x: 0, y: 0, width: 800, height: 600 }
            : options.canvasBox
        },
        async evaluate(fn) {
          if (fn === readRectInPage) return { top: 0, height: 64 }
          throw new Error("unexpected element script")
        },
      }
      return locator
    }

    const scripts = new Map([
      [waitTwoFramesInPage, () => undefined],
      [waitFramesInPage, () => undefined],
      [settleNavbarInPage, () => undefined],
      [scrollToInPage, () => undefined],
      [
        resetInpInPage,
        () => {
          state.entries = []
        },
      ],
      [
        drainInpInPage,
        () => ({
          supported: initScripts.has(installInpObserverInPage) && !options.inpUnsupported,
          entries: state.entries,
          totalInteractionCount: state.entries.length,
        }),
      ],
      [
        readNavbarContentInPage,
        () => ({
          mainTextLength: options.mainTextLength ?? 120,
          mainHeight: 900,
          navbarHeight: 64,
          scrollRange: options.scrollRange ?? 600,
        }),
      ],
      [
        scriptedScrollInPage,
        () => {
          state.shifts.push({ value: 0.2, startTime: 9000, hadRecentInput: false })
          return { timestamps: [0, 16, 32], maxScrollY: options.maxScrollY ?? 600 }
        },
      ],
      [
        drainClsInPage,
        () => ({
          supported: initScripts.has(installClsObserverInPage) && !options.clsUnsupported,
          entries: [...state.shifts],
        }),
      ],
      [
        startLongTasksInPage,
        () => {
          if (options.longTaskUnsupported) return false
          state.longTasks = []
          return true
        },
      ],
      [
        stopLongTasksInPage,
        () => ({ supported: state.longTasks !== null, samples: state.longTasks ?? [] }),
      ],
    ])

    const page = {
      async addInitScript(script) {
        initScripts.add(script)
      },
      async setViewportSize() {},
      async route() {},
      on(event, listener) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener])
      },
      async goto(target) {
        const asked = new URL(target)
        log.push({ type: "goto", path: asked.pathname })
        if (options.gotoError) throw options.gotoError
        state.url = options.redirects?.[asked.pathname] ?? asked.href
        state.hydrated = false
        state.expanded = false
        state.longTasks = null
        // The page load leaves a slow entry and a small shift behind.
        state.entries = [{ interactionId: 999, name: "load", duration: 5000 }]
        state.shifts = [{ value: 0.01, startTime: 100, hadRecentInput: false }]
        if (asked.pathname === "/map") {
          for (const resource of options.mapResources ?? ["styles/dark", "data/v3/1.pbf"]) {
            const request = { url: () => `https://tiles.openfreemap.org/${resource}` }
            emit("request", request)
            emit("requestfinished", request)
          }
        }
        return answer(options.navStatus ?? 200)
      },
      url: () => state.url,
      async waitForFunction(fn) {
        if (fn !== isAppHydratedInPage || options.neverHydrates) throw new Error("timeout")
        state.hydrated = true
      },
      locator: makeLocator,
      getByRole: () => makeLocator("zoom-in"),
      async evaluate(fn, argument) {
        const script = scripts.get(fn)
        if (!script) throw new Error("unexpected page script")
        return script(argument)
      },
      mouse: {
        async move() {},
        async wheel(_x, deltaY) {
          if (!options.deadWheel) setZoom(deltaY < 0 ? 1 : -1)
        },
      },
      async close() {},
      cdp: {
        async send(method, params) {
          log.push({ type: "cdp", method, params })
          if (method === "Emulation.setCPUThrottlingRate") state.throttled = params.rate > 1
          if (method === "Input.dispatchTouchEvent" && params.type === "touchEnd") {
            if (!options.deadPinch) setZoom(1)
          }
        },
        async detach() {},
      },
    }
    return page
  }

  const context = {
    request,
    async cookies() {
      return [...cookies].map(([name, value]) => ({ name, value }))
    },
    async newPage() {
      return makePage()
    },
    async newCDPSession(page) {
      return page.cdp
    },
    async close() {},
  }

  return {
    log,
    launches: () => launches,
    isLoggedIn: () => loggedIn,
    launchBrowser: async () => {
      launches += 1
      return {
        version: () => "fake-chromium/1.0",
        async newContext(contextOptions) {
          log.push({ type: "context", options: contextOptions })
          return context
        },
        async close() {},
      }
    },
  }
}
