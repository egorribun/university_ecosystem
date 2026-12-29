import { act, cleanup, render, renderHook, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { NewsItem } from "@/api/news"
import { RelatedNews } from "@/components/news/RelatedNews"
import { CampusTimezoneProvider, useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"

/**
 * Absolute dates use the campus zone, or the browser zone while the campus
 * zone is unknown. The server cannot know the browser zone, so the server and
 * the hydrating render show no date in that case and the browser zone takes
 * over right after hydration: no hydration mismatch either way.
 */

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to: _to,
    params: _params,
    ...props
  }: {
    children?: ReactNode
    to?: unknown
    params?: unknown
  }) => (
    <a href="/news" {...props}>
      {children}
    </a>
  ),
}))
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ language: "ru" }) }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "ru", changeLanguage: () => Promise.resolve() },
  }),
}))

const SEEDED_AT = "2026-12-01T23:46:00.000Z"
const BROWSER_ZONE = "Europe/Helsinki"

const item = {
  id: "news-1",
  title: "Новости кампуса",
  title_en: "Campus news",
  content: "Текст",
  image_url: null,
  created_at: SEEDED_AT,
} as unknown as NewsItem

const tree = (campusZone: string | null) => (
  <CampusTimezoneProvider timeZone={campusZone}>
    <RelatedNews items={[item]} />
  </CampusTimezoneProvider>
)

function DisplayZoneProbe() {
  return <output>{useCampusDisplayTimezone() ?? "pending"}</output>
}

let hydratedRoot: Root | undefined
let container: HTMLDivElement | undefined

function renderOnServer(campusZone: string | null): string {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")!
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: undefined })
    return renderToString(tree(campusZone))
  } finally {
    Object.defineProperty(globalThis, "window", windowDescriptor)
  }
}

async function hydrate(markup: string, campusZone: string | null): Promise<unknown[]> {
  container = document.createElement("div")
  container.innerHTML = markup
  document.body.append(container)
  const recoverableErrors: unknown[] = []
  await act(async () => {
    hydratedRoot = hydrateRoot(container!, tree(campusZone), {
      onRecoverableError: (error) => recoverableErrors.push(error),
    })
  })
  return recoverableErrors
}

const originalResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions

beforeEach(() => {
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
    this: Intl.DateTimeFormat
  ) {
    return { ...originalResolvedOptions.call(this), timeZone: BROWSER_ZONE }
  })
  // A null campus zone makes the provider re-request it; keep that request pending.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<never>(() => undefined))
  )
})

afterEach(async () => {
  if (hydratedRoot) {
    await act(async () => hydratedRoot?.unmount())
    hydratedRoot = undefined
  }
  container?.remove()
  container = undefined
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("campus display zone across SSR and hydration", () => {
  it("renders the same campus date on the server and in the hydrated browser", async () => {
    const markup = renderOnServer("UTC")
    expect(markup).toContain("1 декабря 2026 г. в 23:46")

    const recoverableErrors = await hydrate(markup, "UTC")

    expect(recoverableErrors).toEqual([])
    expect(container!.textContent).toContain("1 декабря 2026 г. в 23:46")
    expect(container!.textContent).not.toContain("01:46")
  })

  it("shows no date until hydration, then the browser zone, while the campus zone is unknown", async () => {
    const markup = renderOnServer(null)
    expect(markup).toContain("Новости кампуса")
    expect(markup).not.toContain("декабря")

    const recoverableErrors = await hydrate(markup, null)

    expect(recoverableErrors).toEqual([])
    expect(container!.textContent).toContain("2 декабря 2026 г. в 01:46")
  })

  it("prefers the campus zone and reports the browser zone only without one", () => {
    render(
      <>
        <CampusTimezoneProvider timeZone="Asia/Kathmandu">
          <DisplayZoneProbe />
        </CampusTimezoneProvider>
        <CampusTimezoneProvider timeZone={null}>
          <DisplayZoneProbe />
        </CampusTimezoneProvider>
      </>
    )

    expect(screen.getAllByRole("status").map((probe) => probe.textContent)).toEqual([
      "Asia/Kathmandu",
      BROWSER_ZONE,
    ])
  })

  it.each([
    ["an empty string", ""],
    ["undefined", undefined],
    ["Etc/Unknown", "Etc/Unknown"],
  ])("returns null when the browser reports %s as its timezone", (_label, browserZone) => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
      this: Intl.DateTimeFormat
    ) {
      return {
        ...originalResolvedOptions.call(this),
        timeZone: browserZone,
      } as Intl.ResolvedDateTimeFormatOptions
    })

    const { result } = renderHook(() => useCampusDisplayTimezone(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <CampusTimezoneProvider timeZone={null}>{children}</CampusTimezoneProvider>
      ),
    })

    expect(result.current).toBeNull()
  })
})
