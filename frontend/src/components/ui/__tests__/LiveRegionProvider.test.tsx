import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, screen } from "@testing-library/react"

import { renderToString } from "react-dom/server"

import { LiveRegionProvider, useAnnouncer } from "@/components/ui/LiveRegionProvider"

const wrapper = ({ children }: { children: ReactNode }) => (
  <LiveRegionProvider>{children}</LiveRegionProvider>
)

describe("LiveRegionProvider / useAnnouncer", () => {
  afterEach(() => vi.useRealTimers())

  it("returns a no-op announcer when used outside the provider", () => {
    const { result } = renderHook(() => useAnnouncer())
    expect(() => result.current.announce("hello")).not.toThrow()
  })

  it("announces polite + assertive messages into the live regions", () => {
    const { result } = renderHook(() => useAnnouncer(), { wrapper })

    act(() => result.current.announce("polite news", "polite"))
    expect(screen.getByRole("status")).toHaveTextContent("polite news")

    act(() => result.current.announce("urgent news", "assertive"))
    expect(screen.getByRole("alert")).toHaveTextContent("urgent news")

    // Re-announcing politely clears the prior timeout + updates the message.
    act(() => result.current.announce("newer", "polite"))
    expect(screen.getByRole("status")).toHaveTextContent("newer")
  })

  it("clears the message after the 3s timeout", () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useAnnouncer(), { wrapper })

    act(() => result.current.announce("temp", "polite"))
    expect(screen.getByRole("status")).toHaveTextContent("temp")

    act(() => vi.advanceTimersByTime(3000))
    expect(screen.getByRole("status").textContent).toBe("")

    act(() => result.current.announce("urgent", "assertive"))
    expect(screen.getByRole("alert")).toHaveTextContent("urgent")
    act(() => vi.advanceTimersByTime(3000))
    expect(screen.getByRole("alert").textContent).toBe("")
  })

  it("announces politely when no politeness is given", () => {
    const { result } = renderHook(() => useAnnouncer(), { wrapper })

    act(() => result.current.announce("saved"))

    expect(screen.getByRole("status")).toHaveTextContent("saved")
    expect(screen.getByRole("alert").textContent).toBe("")
  })

  it("restarts the assertive timeout when a newer urgent message arrives", () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useAnnouncer(), { wrapper })

    act(() => result.current.announce("first alert", "assertive"))
    act(() => vi.advanceTimersByTime(2000))
    act(() => result.current.announce("second alert", "assertive"))
    act(() => vi.advanceTimersByTime(1500))

    expect(screen.getByRole("alert")).toHaveTextContent("second alert")
    act(() => vi.advanceTimersByTime(1500))
    expect(screen.getByRole("alert").textContent).toBe("")
  })

  it.each([
    { channel: "polite", role: "status" },
    { channel: "assertive", role: "alert" },
  ] as const)(
    "replaces the live region child node when announcing the same $channel message again",
    ({ channel, role }) => {
      vi.useFakeTimers()
      const { result } = renderHook(() => useAnnouncer(), { wrapper })

      act(() => result.current.announce("Copied", channel))
      const region = screen.getByRole(role)
      const firstNode = region.firstChild
      expect(firstNode).not.toBeNull()
      expect(region).toHaveTextContent("Copied")

      act(() => vi.advanceTimersByTime(500))
      act(() => result.current.announce("Copied", channel))
      const nextNode = screen.getByRole(role).firstChild
      expect(nextNode).not.toBeNull()
      expect(nextNode).not.toBe(firstNode)
      expect(screen.getByRole(role)).toHaveTextContent("Copied")
    }
  )

  it.each([
    { name: "polite only", channels: ["polite"] },
    { name: "assertive only", channels: ["assertive"] },
    { name: "both", channels: ["polite", "assertive"] },
  ] as const)("cancels pending announcement timers on unmount ($name)", ({ channels }) => {
    vi.useFakeTimers()
    const { result, unmount } = renderHook(() => useAnnouncer(), { wrapper })
    const initialTimers = vi.getTimerCount()

    act(() => {
      for (const channel of channels) result.current.announce("pending message", channel)
    })
    expect(vi.getTimerCount()).toBe(initialTimers + channels.length)

    unmount()

    expect(vi.getTimerCount()).toBe(initialTimers)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("renders no live regions in server markup, only the children", () => {
    const html = renderToString(
      <LiveRegionProvider>
        <p>server child</p>
      </LiveRegionProvider>
    )

    expect(html).toContain("server child")
    expect(html).not.toContain("aria-live")
  })
})
