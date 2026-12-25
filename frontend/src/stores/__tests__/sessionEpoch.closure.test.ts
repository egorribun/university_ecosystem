import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  acceptBrowserSessionGeneration,
  adoptSignedOutBrowserSession,
  beginBrowserSessionTransition,
  captureSessionEpoch,
  establishBrowserSession,
  getBrowserSessionGeneration,
  getSessionIdentitySnapshot,
  hasFailedBrowserSessionRotation,
  hasStaleBrowserSessionBinding,
  invalidateSessionEpoch,
  isCurrentBrowserSession,
  matchesBrowserSession,
  rotateBrowserSession,
  subscribeSessionIdentity,
} from "../sessionEpoch"

const KEY = "ecosystem.session.generation.v1"

type Marker = { nonce: string; hash: string | null }

const resetBrowserSessionState = () => {
  localStorage.clear()
  rotateBrowserSession()
  localStorage.clear()
  acceptBrowserSessionGeneration()
}
beforeEach(resetBrowserSessionState)
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetBrowserSessionState()
})

const blocked = () => new DOMException("blocked", "SecurityError")
const blockWrites = () =>
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw blocked()
  })
const blockReads = () =>
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw blocked()
  })
/** Storage that keeps a different marker than the one it was asked to store. */
const rewriteWrites = (rewrite: (written: Marker) => Marker) => {
  const storeAsGiven = Storage.prototype.setItem
  return vi.spyOn(Storage.prototype, "setItem").mockImplementation((key: string, value: string) => {
    storeAsGiven.call(localStorage, key, JSON.stringify(rewrite(JSON.parse(value) as Marker)))
  })
}
const writeMarker = (marker: Marker) => localStorage.setItem(KEY, JSON.stringify(marker))
const storedNonce = () => (JSON.parse(localStorage.getItem(KEY) ?? "null") as Marker).nonce
const identityIsCurrent = () =>
  (JSON.parse(getSessionIdentitySnapshot()) as [number, string | null, boolean])[2]

describe("session identity subscriptions", () => {
  it("notifies a subscriber only about changes made after it subscribed", async () => {
    invalidateSessionEpoch()
    const listener = vi.fn()
    const unsubscribe = subscribeSessionIdentity(listener)
    try {
      await Promise.resolve()
      expect(listener).not.toHaveBeenCalled()

      invalidateSessionEpoch()
      invalidateSessionEpoch()
      await Promise.resolve()
      expect(listener).toHaveBeenCalledOnce()
    } finally {
      unsubscribe()
    }
  })

  it("leaves no storage listener on the window once the subscriber is gone", () => {
    const attached = new Set<EventListenerOrEventListenerObject>()
    const attach = window.addEventListener.bind(window)
    const detach = window.removeEventListener.bind(window)
    vi.spyOn(window, "addEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
      ) => {
        if (type === "storage") attached.add(listener)
        attach(type, listener, options)
      }
    )
    vi.spyOn(window, "removeEventListener").mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions
      ) => {
        if (type === "storage") attached.delete(listener)
        detach(type, listener, options)
      }
    )

    const unsubscribe = subscribeSessionIdentity(vi.fn())
    expect(attached.size).toBe(1)

    unsubscribe()
    expect(attached.size).toBe(0)
  })
})

describe("generation metadata that cannot be trusted", () => {
  it.each(["not-json", '{"nonce":"","hash":null}', '{"nonce":"valid","hash":42}'])(
    "is never the current session: %s",
    (value) => {
      localStorage.setItem(KEY, value)

      expect(isCurrentBrowserSession()).toBe(false)
      expect(identityIsCurrent()).toBe(false)
      expect(captureSessionEpoch()()).toBe(false)
    }
  )

  it.each(["not-json", '{"nonce":"","hash":null}'])(
    "does not latch a tab that never held a generation: %s",
    (value) => {
      localStorage.setItem(KEY, value)

      acceptBrowserSessionGeneration()

      expect(hasFailedBrowserSessionRotation()).toBe(false)
      expect(isCurrentBrowserSession()).toBe(false)
      rotateBrowserSession()
      expect(isCurrentBrowserSession()).toBe(true)
    }
  )

  it("latches a tab that held a generation when its marker turns unreadable", () => {
    writeMarker({ nonce: "held", hash: "profile-held" })
    acceptBrowserSessionGeneration()
    expect(isCurrentBrowserSession()).toBe(true)

    localStorage.setItem(KEY, "not-json")
    acceptBrowserSessionGeneration()

    expect(hasFailedBrowserSessionRotation()).toBe(true)
    writeMarker({ nonce: "held", hash: "profile-held" })
    expect(isCurrentBrowserSession()).toBe(false)
    expect(hasStaleBrowserSessionBinding()).toBe(true)
  })
})

describe("a rotation that fails while the marker cannot be read", () => {
  it("latches the tab even though the tab held no generation", () => {
    const reads = blockReads()
    try {
      rotateBrowserSession()
    } finally {
      reads.mockRestore()
    }

    expect(hasFailedBrowserSessionRotation()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)
    expect(hasStaleBrowserSessionBinding()).toBe(true)
    expect(captureSessionEpoch()()).toBe(false)

    rotateBrowserSession()
    expect(hasFailedBrowserSessionRotation()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
  })

  it("keeps a latch on an absent marker stale once the retry could not read it", () => {
    const writes = blockWrites()
    try {
      const logout = beginBrowserSessionTransition("logout")
      expect(logout.status).toBe("online-only")
      expect(hasFailedBrowserSessionRotation()).toBe(true)
      expect(isCurrentBrowserSession()).toBe(true)

      const reads = blockReads()
      try {
        rotateBrowserSession()
      } finally {
        reads.mockRestore()
      }

      expect(isCurrentBrowserSession()).toBe(false)
      expect(hasStaleBrowserSessionBinding()).toBe(true)
      expect(captureSessionEpoch()()).toBe(false)
    } finally {
      writes.mockRestore()
    }
  })
})

describe("a mismatch seen after a failed rotation", () => {
  it("cannot be undone by the marker returning to the old snapshot", () => {
    writeMarker({ nonce: "prior", hash: "profile-prior" })
    acceptBrowserSessionGeneration()
    const writes = blockWrites()
    try {
      rotateBrowserSession()
    } finally {
      writes.mockRestore()
    }
    expect(hasFailedBrowserSessionRotation()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)

    writeMarker({ nonce: "remote", hash: "profile-remote" })
    // Only the current-session check looks at the foreign marker.
    expect(isCurrentBrowserSession()).toBe(false)

    writeMarker({ nonce: "prior", hash: "profile-prior" })
    expect(hasStaleBrowserSessionBinding()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)
    expect(identityIsCurrent()).toBe(false)
  })

  it("counts a marker with the old profile but a new rotation as foreign", () => {
    writeMarker({ nonce: "prior", hash: "profile-prior" })
    acceptBrowserSessionGeneration()
    const writes = blockWrites()
    try {
      rotateBrowserSession()
    } finally {
      writes.mockRestore()
    }
    expect(hasStaleBrowserSessionBinding()).toBe(false)

    writeMarker({ nonce: "remote", hash: "profile-prior" })

    expect(hasStaleBrowserSessionBinding()).toBe(true)
  })

  it("is remembered when a latched tab accepts the foreign marker", () => {
    const writes = blockWrites()
    try {
      expect(beginBrowserSessionTransition("logout").status).toBe("online-only")
    } finally {
      writes.mockRestore()
    }
    writeMarker({ nonce: "remote", hash: "profile-remote" })

    acceptBrowserSessionGeneration()
    localStorage.clear()

    expect(hasStaleBrowserSessionBinding()).toBe(true)
  })

  it("cannot be undone for an absent marker either", () => {
    const writes = blockWrites()
    try {
      expect(beginBrowserSessionTransition("logout").status).toBe("online-only")
    } finally {
      writes.mockRestore()
    }
    expect(isCurrentBrowserSession()).toBe(true)

    writeMarker({ nonce: "remote", hash: "profile-remote" })
    expect(isCurrentBrowserSession()).toBe(false)

    localStorage.clear()
    expect(hasStaleBrowserSessionBinding()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)
  })
})

describe("matching a stored profile", () => {
  it("requires both the profile key and the generation", () => {
    const nonce = establishBrowserSession("profile-key", null)
    expect(nonce).not.toBeNull()

    expect(matchesBrowserSession("profile-key", nonce ?? "")).toBe(true)
    expect(matchesBrowserSession("profile-key", "another-generation")).toBe(false)
    expect(matchesBrowserSession("other-key", nonce ?? "")).toBe(false)
  })
})

describe("adopting a removed marker while latched", () => {
  it("announces nothing when the latch keeps the tab unbound", async () => {
    writeMarker({ nonce: "owned", hash: "profile-owned" })
    acceptBrowserSessionGeneration()
    const writes = blockWrites()
    try {
      rotateBrowserSession()
    } finally {
      writes.mockRestore()
    }
    localStorage.clear()
    expect(hasFailedBrowserSessionRotation()).toBe(true)

    const listener = vi.fn()
    const unsubscribe = subscribeSessionIdentity(listener)
    try {
      adoptSignedOutBrowserSession()
      await Promise.resolve()

      expect(listener).not.toHaveBeenCalled()
      expect(hasFailedBrowserSessionRotation()).toBe(true)
      expect(isCurrentBrowserSession()).toBe(false)
    } finally {
      unsubscribe()
    }
  })
})

describe("transition receipts", () => {
  it("stops covering a marker once a profile is attached to it", () => {
    const login = beginBrowserSessionTransition("login")
    expect(login.status).toBe("verified")
    expect(login.isCurrent()).toBe(true)

    const nonce = getBrowserSessionGeneration() ?? ""
    expect(establishBrowserSession("profile-next", nonce)).toBe(nonce)

    expect(login.isCurrent()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
  })

  it("is not reported as cleared once a later, denied transition has superseded it", () => {
    const login = beginBrowserSessionTransition("login")
    expect(login.status).toBe("verified")
    localStorage.clear()
    expect(login.isCleared()).toBe(true)

    // The tab is still bound to the removed marker, so this one is refused
    // without writing anything or starting a new epoch.
    expect(beginBrowserSessionTransition("login").status).toBe("denied")

    expect(login.isCleared()).toBe(false)
  })

  it("covers nothing when storage silently drops the write", () => {
    expect(beginBrowserSessionTransition("login").status).toBe("verified")
    const owned = storedNonce()
    const writes = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => undefined)
    let logout: ReturnType<typeof beginBrowserSessionTransition>
    try {
      logout = beginBrowserSessionTransition("logout")
    } finally {
      writes.mockRestore()
    }

    expect(logout.status).toBe("denied")
    // The marker is still the one the tab owned: only the denial refuses it.
    expect(storedNonce()).toBe(owned)
    expect(logout.isCurrent()).toBe(false)
  })

  it("stays retired after the tab adopts another tab's marker", () => {
    const login = beginBrowserSessionTransition("login")
    expect(login.isCurrent()).toBe(true)

    writeMarker({ nonce: "another-tab", hash: null })
    expect(login.isCurrent()).toBe(false)
    acceptBrowserSessionGeneration()

    expect(isCurrentBrowserSession()).toBe(true)
    expect(login.isCurrent()).toBe(false)
  })

  it("binds a healthy tab to the marker that a keep-latch rotation writes", () => {
    rotateBrowserSession({ keepFailedRotation: true })

    expect(hasFailedBrowserSessionRotation()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
    expect(getBrowserSessionGeneration()).toBe(storedNonce())
    expect(captureSessionEpoch()()).toBe(true)
  })
})

describe("storage that keeps something other than what was written", () => {
  it("denies a transition whose marker came back with a profile attached", () => {
    const writes = rewriteWrites((written) => ({ ...written, hash: "foreign-profile" }))
    let login: ReturnType<typeof beginBrowserSessionTransition>
    try {
      login = beginBrowserSessionTransition("login")
    } finally {
      writes.mockRestore()
    }

    expect(login.status).toBe("denied")
    expect(login.isCurrent()).toBe(false)
    expect(hasFailedBrowserSessionRotation()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)
  })

  it("does not count a rotation whose marker came back with a profile attached", () => {
    const writes = rewriteWrites((written) => ({ ...written, hash: "foreign-profile" }))
    try {
      rotateBrowserSession()
    } finally {
      writes.mockRestore()
    }

    expect(hasFailedBrowserSessionRotation()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)
    expect(captureSessionEpoch()()).toBe(false)
  })

  it("refuses to establish a profile whose generation came back different", () => {
    const writes = rewriteWrites((written) => ({ ...written, nonce: "swapped-by-another-tab" }))
    let established: string | null
    try {
      established = establishBrowserSession("profile-next", null)
    } finally {
      writes.mockRestore()
    }

    expect(established).toBeNull()
    expect(matchesBrowserSession("profile-next", "swapped-by-another-tab")).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)
  })
})
