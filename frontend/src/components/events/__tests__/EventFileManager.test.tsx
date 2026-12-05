import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import { EventFileManager } from "@/components/events/EventFileManager"
import type { Event } from "@/types/Event"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const baseEvent: Event = {
  id: "evt-1",
  title: "React 19 Patterns Workshop",
  title_en: "React 19 Patterns Workshop",
  starts_at: "2026-06-15T14:00:00Z",
  ends_at: "2026-06-15T16:00:00Z",
  created_by: "admin-1",
  created_at: "2026-05-01T10:00:00Z",
  is_active: true,
  image_url_optimized: null,
  files: [
    {
      id: "f1",
      event_id: "evt-1",
      file_url: "/media/lecture-slides.pdf",
      description: "Lecture slides.pdf",
    },
    {
      id: "f2",
      event_id: "evt-1",
      file_url: "/media/reading-list.pdf",
      description: "Reading list.pdf",
    },
  ],
}

const baseProps = {
  event: baseEvent,
  canEdit: true,
  onUpdate: vi.fn(() => Promise.resolve()),
  onError: vi.fn(),
  onSuccess: vi.fn(),
}

describe("EventFileManager", () => {
  it.each(["{Enter}", " "])("opens the file picker with the keyboard: %s", async (key) => {
    const user = userEvent.setup()
    const { container } = render(<EventFileManager {...baseProps} />)
    const picker = screen.getByRole("button", {
      name: "events:detail.sections.files.pickFile",
    })
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
    const openPicker = vi.spyOn(input, "click").mockImplementation(() => {})

    try {
      expect(picker).toHaveAttribute("type", "button")
      await user.tab()
      expect(picker).toHaveFocus()
      await user.keyboard(key)
      expect(openPicker).toHaveBeenCalledTimes(1)
      expect(
        screen.getByRole("button", { name: "events:detail.upload.submit.label" })
      ).toBeDisabled()
    } finally {
      openPicker.mockRestore()
    }
  })

  it("renders the file list and upload form when editable", () => {
    render(<EventFileManager {...baseProps} />)
    const heading = screen.getByRole("heading", { name: "events:detail.sections.files.title" })
    // The heading is set at the base size, not coloured with a size token.
    expect(heading).toHaveClass("text-(length:--fs-base)")
    expectBaseUtility(heading, "font-size", "var(--fs-base)")
    expect(screen.getByText("Lecture slides.pdf")).toBeInTheDocument()
    expect(screen.getByText("Reading list.pdf")).toBeInTheDocument()
    expect(screen.getByText("events:detail.sections.files.pickFile")).toBeInTheDocument()
    expect(screen.getAllByLabelText("events:detail.sections.files.deleteAria")).toHaveLength(2)
  })

  it("hides the upload form and delete buttons when not editable", () => {
    render(<EventFileManager {...baseProps} canEdit={false} />)
    expect(screen.queryByText("events:detail.sections.files.pickFile")).not.toBeInTheDocument()
    expect(
      screen.queryByLabelText("events:detail.sections.files.deleteAria")
    ).not.toBeInTheDocument()
    expect(screen.getByText("Lecture slides.pdf")).toBeInTheDocument()
  })

  it("renders the empty state when there are no files", () => {
    render(<EventFileManager {...baseProps} event={{ ...baseEvent, files: [] }} />)
    expect(screen.getByText("events:detail.sections.files.empty")).toBeInTheDocument()
    expect(screen.queryByText("events:detail.sections.files.title")).not.toBeInTheDocument()
  })
})
