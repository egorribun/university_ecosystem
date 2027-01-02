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

const DEFAULT_EVENT_THRESHOLD_MS = 104

/**
 * `PerformanceObserver` over a timeline the test writes: an observer sees only
 * the type it observes, earlier entries only when buffered, and event entries
 * only from its duration threshold on.
 */
export function withFakeTimeline(supportedEntryTypes, run) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "PerformanceObserver")
  const history = []
  const observers = []
  const wants = ({ options }, entry) =>
    options?.type === entry.entryType &&
    (entry.entryType !== "event" ||
      entry.duration >= (options.durationThreshold ?? DEFAULT_EVENT_THRESHOLD_MS))
  class FakeObserver {
    static supportedEntryTypes = supportedEntryTypes
    constructor(callback) {
      this.callback = callback
      this.pending = []
      this.options = null
      observers.push(this)
    }
    observe(options) {
      if (!supportedEntryTypes.includes(options.type)) return
      this.options = options
      if (options.buffered) this.pending.push(...history.filter((entry) => wants(this, entry)))
    }
    takeRecords() {
      return this.pending.splice(0)
    }
    disconnect() {
      this.options = null
    }
  }
  const timeline = {
    emit(entry) {
      history.push(entry)
      for (const observer of observers) {
        if (wants(observer, entry)) observer.pending.push(entry)
      }
    },
    /** Run the callbacks, as the browser does between tasks. */
    deliver() {
      for (const observer of observers) {
        const records = observer.takeRecords()
        if (records.length > 0) observer.callback({ getEntries: () => records })
      }
    },
  }
  Object.defineProperty(globalThis, "PerformanceObserver", {
    configurable: true,
    value: FakeObserver,
  })
  try {
    run(timeline)
  } finally {
    Object.defineProperty(globalThis, "PerformanceObserver", original)
    delete globalThis.__labInp
    delete globalThis.__labCls
  }
}

/** The controls the INP plan clicks, as the app renders them right after a load. */
function makeControls(selectedTab, menusOpen) {
  const tabs = Array.from({ length: 7 }, (_, day) => ({
    "aria-selected": String(day === selectedTab),
  }))
  return [
    ['input[type="email"]', [{ value: "" }]],
    ['input[type="password"]', [{ value: "" }]],
    [".news-category-bar button", [{ "aria-current": "page" }, {}, {}]],
    ['[role="tab"]', tabs],
    ["#navbar-account-btn", [{ "aria-expanded": String(menusOpen) }]],
    ['aria-controls="mobile-drawer"', [{ "aria-expanded": String(menusOpen) }]],
  ]
}

function filterControls(selector, elements) {
  if (selector.includes(":not([aria-current])")) {
    return elements.filter((element) => !element["aria-current"])
  }
  if (selector.includes('[aria-selected="false"]')) {
    return elements.filter((element) => element["aria-selected"] === "false")
  }
  return elements
}

function applyClick(element, group) {
  if (element["aria-expanded"] !== undefined) element["aria-expanded"] = "true"
  if (element["aria-selected"] !== undefined) {
    for (const other of group) other["aria-selected"] = String(other === element)
  }
  if ("aria-current" in element || group.some((other) => other["aria-current"])) {
    for (const other of group) delete other["aria-current"]
    element["aria-current"] = "page"
  }
}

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
      controls: [],
      settled: false,
      touch: false,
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

    const controlsOf = (selector) => {
      const [, group] = state.controls.find(([part]) => selector.includes(part)) ?? []
      return group ?? null
    }
    const isDead = (selector) =>
      !state.hydrated || options.deadClicks || options.deadSelectors?.includes(selector)

    // A locator looks its element up on every call; a handle keeps the one it got.
    const makeLocator = (selector, index = 0, held = null) => {
      const element = () =>
        held ?? filterControls(selector, controlsOf(selector) ?? [])[index] ?? {}
      const hidden = () =>
        (options.hidden ?? []).includes(selector) ||
        (selector === "#navbar-account-btn" && !loggedIn) ||
        (selector.includes('data-testid="news-card"') && options.newsItems === 0)
      const locator = {
        first: () => makeLocator(selector, 0),
        nth: (position) => makeLocator(selector, position),
        async elementHandle() {
          return makeLocator(selector, index, element())
        },
        async waitFor() {
          if (hidden()) throw new Error(`${selector} is not visible`)
        },
        async click() {
          const target = element()
          log.push({
            type: "click",
            selector,
            hydrated: state.hydrated,
            before: { ...target },
          })
          if (selector === "zoom-in") {
            if (!options.deadZoomButton) setZoom(1)
            return
          }
          // The browser times a click whether or not the app answers it.
          state.interaction += 1
          if (!options.silentSelectors?.includes(selector)) {
            state.entries.push({
              interactionId: state.interaction,
              name: "click",
              duration: state.throttled ? 950 : 40,
            })
          }
          if (!isDead(selector)) applyClick(target, controlsOf(selector) ?? [target])
        },
        async type(text) {
          if (!isDead(selector)) element().value += text
        },
        async inputValue() {
          return element().value
        },
        async getAttribute(name) {
          return element()[name] ?? null
        },
        async scrollIntoViewIfNeeded() {},
        async boundingBox() {
          return options.canvasBox === undefined
            ? { x: 0, y: 0, width: 800, height: 600 }
            : options.canvasBox
        },
        async evaluate(fn) {
          // Until the navbar has settled, its box is that of an animation frame.
          if (fn === readRectInPage) return { top: 0, height: state.settled ? 64 : 40 }
          throw new Error("unexpected element script")
        },
      }
      return locator
    }

    const scripts = new Map([
      [waitTwoFramesInPage, () => undefined],
      [waitFramesInPage, () => undefined],
      [
        settleNavbarInPage,
        () => {
          state.settled = true
        },
      ],
      [
        scrollToInPage,
        () => {
          state.settled = false
        },
      ],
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
          newsItemCount: options.newsItems ?? 24,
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
      async setViewportSize(viewport) {
        state.width = viewport.width
      },
      async route() {},
      on(event, listener) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener])
      },
      async goto(target) {
        const asked = new URL(target)
        const observed = initScripts.has(startLongTasksInPage)
        log.push({ type: "goto", path: asked.pathname, width: state.width, observed })
        if (options.gotoError) throw options.gotoError
        state.url = options.redirects?.[asked.pathname] ?? asked.href
        state.hydrated = false
        state.controls = makeControls(options.selectedTab ?? 1, Boolean(options.menusOpen))
        state.settled = false
        // Only an observer that runs before the page sees the long tasks of its load.
        state.longTasks =
          observed && !options.longTaskUnsupported
            ? [
                { startTime: 120, duration: 75 },
                { startTime: 900, duration: state.width === 390 ? 240 : 210 },
              ]
            : null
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
        // A redirect the app makes itself, after it has taken over the page.
        const late = options.lateRedirects?.[new URL(state.url).pathname]
        if (late) state.url = late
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
          if (method === "Emulation.setTouchEmulationEnabled") state.touch = params.enabled
          if (method === "Input.dispatchTouchEvent" && params.type === "touchEnd" && state.touch) {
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
