import { act, render, screen } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  fetchCampusTimezone: vi.fn<() => Promise<string | null>>(),
}))

vi.mock("@/api/hooks/campusConfig", () => ({
  fetchCampusTimezone: mocks.fetchCampusTimezone,
}))

import {
  CampusTimezoneProvider,
  useCampusDisplayTimezone,
  useCampusTimezone,
} from "../CampusTimezoneContext"

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function TimezoneProbe() {
  const campusTimeZone = useCampusTimezone()
  const displayTimeZone = useCampusDisplayTimezone()
  return (
    <div>
      <output aria-label="campus-timezone">{campusTimeZone ?? "null"}</output>
      <output aria-label="display-timezone">{displayTimeZone ?? "null"}</output>
    </div>
  )
}

describe("CampusTimezoneContext", () => {
  beforeEach(() => {
    mocks.fetchCampusTimezone.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("provides the loader timezone directly without fetching on the client", () => {
    render(
      <CampusTimezoneProvider timeZone="Europe/Moscow">
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )

    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent(
      "Europe/Moscow"
    )
    expect(screen.getByRole("status", { name: "display-timezone" })).toHaveTextContent(
      "Europe/Moscow"
    )
    expect(mocks.fetchCampusTimezone).not.toHaveBeenCalled()
  })

  it("falls back to browser timezone on the client and null during SSR when campus timezone is unavailable", async () => {
    const pending = createDeferred<string | null>()
    mocks.fetchCampusTimezone.mockReturnValueOnce(pending.promise)

    const ssrMarkup = renderToString(
      <CampusTimezoneProvider timeZone={null}>
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )
    expect(ssrMarkup).toContain('aria-label="campus-timezone">null</output>')
    expect(ssrMarkup).toContain('aria-label="display-timezone">null</output>')

    const browserTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    render(
      <CampusTimezoneProvider timeZone={null}>
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )

    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent("null")
    expect(screen.getByRole("status", { name: "display-timezone" })).toHaveTextContent(
      browserTimeZone
    )

    await act(async () => {
      pending.resolve("Asia/Almaty")
    })

    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent("Asia/Almaty")
    expect(screen.getByRole("status", { name: "display-timezone" })).toHaveTextContent(
      "Asia/Almaty"
    )
  })

  it("ignores a stale rejected refresh so it cannot clear a newer resolved campus timezone", async () => {
    const firstFetch = createDeferred<string | null>()
    const secondFetch = createDeferred<string | null>()
    mocks.fetchCampusTimezone
      .mockReturnValueOnce(firstFetch.promise)
      .mockReturnValueOnce(secondFetch.promise)

    const { rerender } = render(
      <CampusTimezoneProvider timeZone={null}>
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )

    expect(mocks.fetchCampusTimezone).toHaveBeenCalledTimes(1)

    rerender(
      <CampusTimezoneProvider timeZone="Asia/Tokyo">
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )
    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent("Asia/Tokyo")

    rerender(
      <CampusTimezoneProvider timeZone={null}>
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )
    expect(mocks.fetchCampusTimezone).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent("null")

    await act(async () => {
      secondFetch.resolve("Europe/Moscow")
    })
    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent(
      "Europe/Moscow"
    )

    await act(async () => {
      firstFetch.reject(new Error("stale request failed"))
    })

    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent(
      "Europe/Moscow"
    )
  })

  it("clears a prior refreshed timezone when returning to null after a loader value and handles active rejections", async () => {
    const firstFetch = createDeferred<string | null>()
    const secondFetch = createDeferred<string | null>()
    mocks.fetchCampusTimezone
      .mockReturnValueOnce(firstFetch.promise)
      .mockReturnValueOnce(secondFetch.promise)

    const { rerender } = render(
      <CampusTimezoneProvider timeZone={null}>
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )

    await act(async () => {
      firstFetch.resolve("Europe/Moscow")
    })
    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent(
      "Europe/Moscow"
    )

    rerender(
      <CampusTimezoneProvider timeZone="America/New_York">
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )
    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent(
      "America/New_York"
    )

    rerender(
      <CampusTimezoneProvider timeZone={null}>
        <TimezoneProbe />
      </CampusTimezoneProvider>
    )
    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent("null")

    await act(async () => {
      secondFetch.reject(new Error("network unavailable"))
    })

    expect(screen.getByRole("status", { name: "campus-timezone" })).toHaveTextContent("null")
  })
})
