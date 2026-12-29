import { act, renderHook } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  chatBeingRead,
  isTabVisible,
  onChatReadRequested,
  publishReadingChat,
  reportMarkReadFailed,
  reportMarkReadSucceeded,
  requestReadOfSeenEntries,
  subscribeToReading,
  useReadingChatId,
  useTabVisible,
  useUncountedChatId,
} from "../chatReading"

/**
 * The one place that says when a chat is being read in this tab: the messenger
 * marks a chat read under this condition and the bell hides the chat's unread
 * entries under it, so neither keeps a copy.
 */

const setVisibility = (value: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value })
}

beforeEach(() => {
  setVisibility("visible")
})

afterEach(() => {
  act(() => publishReadingChat(null))
  setVisibility("visible")
})

describe("the condition that decides a chat is being read", () => {
  it("needs a selected chat whose unread source has settled", () => {
    expect(chatBeingRead({ selectedChatId: "chat-1", unreadSourceSettled: true }, true)).toBe(
      "chat-1"
    )
    expect(chatBeingRead({ selectedChatId: null, unreadSourceSettled: true }, true)).toBeNull()
    expect(chatBeingRead({ selectedChatId: "chat-1", unreadSourceSettled: false }, true)).toBeNull()
  })

  it("also needs the tab to be visible", () => {
    const scope = { selectedChatId: "chat-1", unreadSourceSettled: true }
    expect(chatBeingRead(scope, true)).toBe("chat-1")
    expect(chatBeingRead(scope, false)).toBeNull()
    expect(chatBeingRead({ ...scope, selectedChatId: null }, true)).toBeNull()
  })

  it("reads the live visibility of the tab when none is given", () => {
    const scope = { selectedChatId: "chat-1", unreadSourceSettled: true }
    expect(chatBeingRead(scope)).toBe("chat-1")
    setVisibility("hidden")
    expect(isTabVisible()).toBe(false)
    expect(chatBeingRead(scope)).toBeNull()
  })

  it("follows the tab's visibility and reports a hidden tab on the server", () => {
    const { result } = renderHook(() => useTabVisible())
    expect(result.current).toBe(true)

    act(() => {
      setVisibility("hidden")
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(result.current).toBe(false)

    function Probe() {
      return <span>{String(useTabVisible())}</span>
    }
    expect(renderToString(<Probe />)).toContain("false")
  })
})

describe("the tab visibility subscription", () => {
  it("stops following the tab once its reader is gone", () => {
    let reads = 0
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => {
        reads += 1
        return "visible"
      },
    })
    // Other listeners of the page read the visibility too: that is the baseline.
    document.dispatchEvent(new Event("visibilitychange"))
    const baseline = reads

    const reader = renderHook(() => useTabVisible())
    reader.unmount()
    reads = 0
    document.dispatchEvent(new Event("visibilitychange"))

    expect(reads).toBe(baseline)
  })
})

describe("the chat being read", () => {
  it("is published, read by every subscriber and cleared with null", () => {
    const reading = renderHook(() => useReadingChatId())
    const uncounted = renderHook(() => useUncountedChatId())
    expect(reading.result.current).toBeNull()
    expect(uncounted.result.current).toBeNull()

    act(() => publishReadingChat("chat-1"))
    expect(reading.result.current).toBe("chat-1")
    expect(uncounted.result.current).toBe("chat-1")

    act(() => publishReadingChat(null))
    expect(reading.result.current).toBeNull()
    expect(uncounted.result.current).toBeNull()
  })

  it("renders as not reading on the server", () => {
    function Probe() {
      return <span>{`${String(useReadingChatId())}/${String(useUncountedChatId())}`}</span>
    }
    act(() => publishReadingChat("chat-1"))
    expect(renderToString(<Probe />)).toContain("null/null")
  })

  it("notifies nobody when the same chat is published again", () => {
    const listener = vi.fn()
    const { result } = renderHook(() => {
      const chatId = useReadingChatId()
      listener(chatId)
      return chatId
    })
    act(() => publishReadingChat("chat-1"))
    const renders = listener.mock.calls.length

    act(() => publishReadingChat("chat-1"))

    expect(listener).toHaveBeenCalledTimes(renders)
    expect(result.current).toBe("chat-1")
  })

  it("keeps a failed mark-read and the entries already asked about when the same chat is published again", () => {
    const uncounted = renderHook(() => useUncountedChatId())
    const listener = vi.fn()
    const stop = onChatReadRequested(listener)
    act(() => publishReadingChat("chat-1"))
    requestReadOfSeenEntries("chat-1", ["a"])
    act(() => reportMarkReadFailed("chat-1"))
    expect(uncounted.result.current).toBeNull()

    act(() => publishReadingChat("chat-1"))

    // Still failed: only leaving the chat forgets the failure.
    expect(uncounted.result.current).toBeNull()
    // Still remembered: the entry is not asked about a second time.
    requestReadOfSeenEntries("chat-1", ["a"])
    expect(listener).toHaveBeenCalledTimes(1)
    stop()
  })

  it("shows the entries as unread again when its mark-read fails, until one succeeds", () => {
    const reading = renderHook(() => useReadingChatId())
    const uncounted = renderHook(() => useUncountedChatId())
    act(() => publishReadingChat("chat-1"))

    act(() => reportMarkReadFailed("chat-1"))
    expect(reading.result.current).toBe("chat-1")
    expect(uncounted.result.current).toBeNull()

    // A second failure changes nothing.
    act(() => reportMarkReadFailed("chat-1"))
    expect(uncounted.result.current).toBeNull()

    act(() => reportMarkReadSucceeded("chat-1"))
    expect(uncounted.result.current).toBe("chat-1")
  })

  it("ignores results for a chat that is not being read and successes without a failure", () => {
    const uncounted = renderHook(() => useUncountedChatId())
    act(() => publishReadingChat("chat-1"))

    act(() => reportMarkReadFailed("chat-2"))
    expect(uncounted.result.current).toBe("chat-1")

    act(() => reportMarkReadSucceeded("chat-2"))
    act(() => reportMarkReadSucceeded("chat-1"))
    expect(uncounted.result.current).toBe("chat-1")

    act(() => reportMarkReadFailed("chat-1"))
    act(() => reportMarkReadSucceeded("chat-2"))
    expect(uncounted.result.current).toBeNull()
  })

  it("forgets a failure when the reader leaves and comes back", () => {
    const uncounted = renderHook(() => useUncountedChatId())
    act(() => publishReadingChat("chat-1"))
    act(() => reportMarkReadFailed("chat-1"))
    expect(uncounted.result.current).toBeNull()

    act(() => publishReadingChat(null))
    act(() => publishReadingChat("chat-1"))

    expect(uncounted.result.current).toBe("chat-1")
  })

  it("stops notifying an unmounted subscriber", () => {
    const listener = vi.fn()
    const { unmount } = renderHook(() => {
      listener(useReadingChatId())
    })
    unmount()
    const calls = listener.mock.calls.length

    act(() => publishReadingChat("chat-1"))

    expect(listener).toHaveBeenCalledTimes(calls)
  })
})

describe("subscribing to the chat being read", () => {
  it("notifies a listener of every change until it unsubscribes", () => {
    const listener = vi.fn()
    const unsubscribe = subscribeToReading(listener)

    publishReadingChat("chat-1")
    reportMarkReadFailed("chat-1")
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribe()
    publishReadingChat("chat-2")
    reportMarkReadFailed("chat-2")
    publishReadingChat(null)

    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("keeps notifying the listeners that did not unsubscribe", () => {
    const leaving = vi.fn()
    const staying = vi.fn()
    const leave = subscribeToReading(leaving)
    const stay = subscribeToReading(staying)

    leave()
    publishReadingChat("chat-1")

    expect(leaving).not.toHaveBeenCalled()
    expect(staying).toHaveBeenCalledTimes(1)
    stay()
  })
})

describe("entries the bell saw for the chat being read", () => {
  it("asks for a mark-read once for each entry it has not asked about yet", () => {
    const listener = vi.fn()
    const stop = onChatReadRequested(listener)
    publishReadingChat("chat-1")

    requestReadOfSeenEntries("chat-1", ["a"])
    requestReadOfSeenEntries("chat-1", ["a"])
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith("chat-1")

    requestReadOfSeenEntries("chat-1", ["a", "b"])
    expect(listener).toHaveBeenCalledTimes(2)

    // Nothing unread any more: nothing to ask, and the entries are forgotten.
    requestReadOfSeenEntries("chat-1", [])
    expect(listener).toHaveBeenCalledTimes(2)
    requestReadOfSeenEntries("chat-1", ["a"])
    expect(listener).toHaveBeenCalledTimes(3)
    stop()
  })

  it("does not ask for a chat that is not being read", () => {
    const listener = vi.fn()
    const stop = onChatReadRequested(listener)
    requestReadOfSeenEntries("chat-1", ["a"])
    publishReadingChat("chat-1")

    requestReadOfSeenEntries("chat-2", ["a"])

    expect(listener).not.toHaveBeenCalled()
    stop()
  })

  it("forgets what it asked about when the chat being read changes", () => {
    const listener = vi.fn()
    const stop = onChatReadRequested(listener)
    publishReadingChat("chat-1")
    requestReadOfSeenEntries("chat-1", ["a"])

    publishReadingChat(null)
    publishReadingChat("chat-1")
    requestReadOfSeenEntries("chat-1", ["a"])

    expect(listener).toHaveBeenCalledTimes(2)
    stop()
  })

  it("stops asking once the listener is removed", () => {
    const listener = vi.fn()
    onChatReadRequested(listener)()
    publishReadingChat("chat-1")

    requestReadOfSeenEntries("chat-1", ["a"])

    expect(listener).not.toHaveBeenCalled()
  })
})
