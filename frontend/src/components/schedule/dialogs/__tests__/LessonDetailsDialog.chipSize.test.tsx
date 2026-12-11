import type { ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const { mockUseSchedulePage } = vi.hoisted(() => ({ mockUseSchedulePage: vi.fn() }))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@/contexts/SchedulePageContext", () => ({ useSchedulePage: mockUseSchedulePage }))
vi.mock("@/components/settings", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogActions: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}))

import { LessonDetailsDialog } from "../LessonDetailsDialog"

describe("LessonDetailsDialog chip size", () => {
  it("keeps the lesson facts at the body size under their 14px labels", () => {
    mockUseSchedulePage.mockReturnValue({
      activeDialog: "details",
      closeDialog: vi.fn(),
      openDialog: vi.fn(),
      selectedLesson: {
        id: "lesson-1",
        subject: "Algorithms",
        lesson_type: "lecture",
        weekday: "monday",
        start_time: "09:00",
        end_time: "10:30",
        room: "A-101",
        teacher: "Ada Lovelace",
      },
    })
    render(
      <LessonDetailsDialog
        getLessonTypeColor={() => "#123456"}
        getLessonTypeLabel={(type) => type ?? "Unknown"}
      />
    )

    for (const value of ["lecture", "09:00–10:30", "A-101", "Ada Lovelace"]) {
      const chip = screen.getByText(value).parentElement!
      expect(chip).toHaveClass("rounded-full", "text-base")
      expect(chip).not.toHaveClass("text-(length:--fs-badge-sm)")
      expectBaseUtility(chip, "font-size", "var(--text-base)")
    }
    // Badges keep one line; the free-length room and teacher wrap instead of
    // overflowing a narrow dialog.
    expect(screen.getByText("lecture").parentElement).toHaveClass("whitespace-nowrap")
    for (const value of ["A-101", "Ada Lovelace"]) {
      const chip = screen.getByText(value).parentElement!
      expect(chip).toHaveClass("whitespace-normal")
      expect(chip).not.toHaveClass("whitespace-nowrap")
      expectBaseUtility(chip, "white-space", "normal")
    }
  })
})
