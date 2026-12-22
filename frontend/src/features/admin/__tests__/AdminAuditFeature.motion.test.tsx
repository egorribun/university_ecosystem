import type { ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AuditLog } from "@/types/Admin"
import { createMediaQueryList, mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

// Motion props reach the DOM as JSON so the test can see what each animation was told to do.
vi.mock("framer-motion", () => {
  const encode = (value: unknown) => JSON.stringify(value) ?? "undefined"
  return {
    AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
    m: {
      div: ({
        children,
        initial,
        exit,
        transition,
      }: {
        children?: ReactNode
        initial?: unknown
        exit?: unknown
        transition?: unknown
      }) => (
        <div
          data-motion=""
          data-initial={encode(initial)}
          data-exit={encode(exit)}
          data-transition={encode(transition)}
        >
          {children}
        </div>
      ),
    },
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en" },
  }),
}))

const log: AuditLog = {
  id: "motion-1",
  actor_user_id: "10",
  actor_name: "Audit actor",
  subject_user_id: "20",
  subject_name: "Audit subject",
  resource_type: "user",
  resource_id: "resource-1",
  action: "user.login",
  context: {},
  ip_address: "127.0.0.1",
  user_agent: "Test browser",
  created_at: "2026-07-31T12:00:00Z",
  is_valid: true,
  signature_scheme: "canonical_v2",
  authenticated_fields: ["id"],
  unauthenticated_fields: [],
}

vi.mock("@/api/hooks/adminAudit", () => ({
  useAdminAuditLogsQuery: () => ({ data: { items: [log], total: 1 }, isPending: false }),
}))

import { AdminAuditFeature } from "@/features/admin/AdminAuditFeature"

const motionBlocks = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-motion]")).map((element) => ({
    initial: element.dataset.initial,
    exit: element.dataset.exit,
    transition: element.dataset.transition,
  }))

const noPreferenceMatchMedia = () =>
  vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))

afterEach(() => {
  vi.restoreAllMocks()
})

describe("AdminAuditFeature motion", () => {
  it("animates the page heading and the opened details in by default, unlike reduced motion", async () => {
    noPreferenceMatchMedia()
    render(<AdminAuditFeature />)

    // The reduced-motion values are "initial: false", "exit: only fade" and "duration: 0":
    // with motion welcome the heading starts from a real offset state instead.
    const [heading] = motionBlocks()
    expect(heading!.initial).not.toBe("false")
    expect(Object.keys(JSON.parse(heading!.initial ?? "null"))).not.toHaveLength(0)

    await userEvent.click(screen.getByRole("button", { name: "audit.table.expandRow" }))

    const [, details] = motionBlocks()
    expect(details!.initial).not.toBe("false")
    expect(Object.keys(JSON.parse(details!.initial ?? "null"))).not.toHaveLength(0)
    expect(details!.exit).not.toBe('{"opacity":0}')
    expect(Object.keys(JSON.parse(details!.exit ?? "null"))).not.toHaveLength(0)
    expect(JSON.parse(details!.transition ?? "null").duration).toBeGreaterThan(0)
  })

  it("skips the entrance and finishes at once for people who prefer reduced motion", async () => {
    mockReducedMotionMatchMedia()
    render(<AdminAuditFeature />)

    expect(motionBlocks()).toEqual([
      { initial: "false", exit: "undefined", transition: '{"duration":0}' },
    ])

    await userEvent.click(screen.getByRole("button", { name: "audit.table.expandRow" }))

    expect(motionBlocks()[1]).toEqual({
      initial: "false",
      exit: '{"opacity":0}',
      transition: '{"duration":0}',
    })
  })
})
