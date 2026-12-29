import type { ReactNode } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { deferred } from "@/tests/helpers/testHarness"

const event = {
  id: "event-1",
  title: "Open lecture",
  is_active: true,
  starts_at: "2026-08-01T10:00:00.000Z",
}

const mocks = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
  onRefreshPromise: null as Promise<void> | null,
}))

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ id: "event-1" }),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ history: { canGoBack: () => false, back: vi.fn() } }),
}))
vi.mock("@tanstack/react-query", () => ({
  useIsRestoring: () => false,
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/api/hooks/events", () => ({
  useEventDetailQuery: () => ({ data: event, isLoading: false, isPending: false, error: null }),
  useEventNavigation: () => ({ prevId: null, nextId: null, prevTitle: null, nextTitle: null }),
}))
vi.mock("@/api/client", () => ({ default: { delete: vi.fn() } }))
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))
vi.mock("@/hooks/useSwipe", () => ({ useSwipe: () => ({}) }))
vi.mock("@/hooks/useRelatedEvents", () => ({ useRelatedEvents: () => [] }))
vi.mock("@/hooks/useEventRegistration", () => ({
  useEventRegistration: () => ({
    participantCount: 0,
    isRegistered: false,
    isLoading: false,
    register: vi.fn(),
    unregister: vi.fn(),
  }),
}))
vi.mock("@/utils/eventsTransition", () => ({ setEventsHeroId: vi.fn() }))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/components/ui/Snackbar", () => ({ default: () => null }))
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }))
vi.mock("@/components/ui/Button", () => ({
  Button: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}))
vi.mock("@/components/events/EventDetailHeader", () => ({ EventDetailHeader: () => null }))
vi.mock("@/components/events/EventDetailHero", () => ({ EventDetailHero: () => null }))
vi.mock("@/components/events/EventDetailNavigation", () => ({ EventDetailNavigation: () => null }))
vi.mock("@/components/events/RelatedEvents", () => ({ RelatedEvents: () => null }))
vi.mock("@/components/events/EventDetailSkeleton", () => ({ EventDetailSkeleton: () => null }))
vi.mock("@/components/events/EventDetailEditDialog", () => ({ EventDetailEditDialog: () => null }))
vi.mock("@/components/events/EventDetailBody", () => ({
  EventDetailBody: ({ onRefresh }: { onRefresh: () => Promise<void> }) => (
    <button
      type="button"
      onClick={() => {
        mocks.onRefreshPromise = onRefresh()
      }}
    >
      refresh body
    </button>
  ),
}))

import EventDetail from "../EventDetail"

describe("EventDetail contracts", () => {
  beforeEach(() => {
    mocks.invalidateQueries.mockReset()
    mocks.onRefreshPromise = null
  })

  it("waits for both detail and list invalidations before refresh resolves", async () => {
    const detailGate = deferred<void>()
    const listGate = deferred<void>()
    mocks.invalidateQueries.mockImplementation(({ queryKey }: { queryKey: string[] }) => {
      if (queryKey[1] === "detail") return detailGate.promise
      if (queryKey[1] === "list") return listGate.promise
      return Promise.resolve()
    })

    render(<EventDetail />)
    fireEvent.click(screen.getByRole("button", { name: "refresh body" }))

    let settled = false
    const pending = mocks.onRefreshPromise?.then(() => {
      settled = true
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(settled).toBe(false)

    await act(async () => {
      detailGate.resolve()
      await detailGate.promise
      await Promise.resolve()
    })
    expect(settled).toBe(false)

    await act(async () => {
      listGate.resolve()
      await listGate.promise
      await pending
    })
    expect(settled).toBe(true)
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["events", "detail", "event-1"],
    })
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["events", "list"],
    })
  })
})
