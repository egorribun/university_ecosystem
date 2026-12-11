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
    // No files yet, so the picker is the first stop in the tab order.
    const { container } = render(
      <EventFileManager {...baseProps} event={{ ...baseEvent, files: [] }} />
    )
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
    const heading = screen.getByRole("heading", {
      level: 2,
      name: "events:detail.sections.files.title",
    })
    // A sibling of the About section: same level and type scale as its heading.
    expect(heading).toHaveAttribute("id", "event-files-heading")
    expect(heading).toHaveClass("text-fluid-h2", "font-semibold")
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
    // The section stays labelled by its heading when there is nothing to list.
    expect(
      screen.getByRole("heading", { level: 2, name: "events:detail.sections.files.title" })
    ).toHaveAttribute("id", "event-files-heading")
  })

  it("puts the upload controls after the heading and the list, never above the heading", () => {
    render(<EventFileManager {...baseProps} />)
    const heading = screen.getByRole("heading", { name: "events:detail.sections.files.title" })
    const lastFile = screen.getByText("Reading list.pdf")
    const picker = screen.getByRole("button", { name: "events:detail.sections.files.pickFile" })
    expect(
      heading.compareDocumentPosition(lastFile) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(lastFile.compareDocumentPosition(picker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("lets long file names wrap so the delete button stays in the row", () => {
    const longName =
      "Conference_programme_2026_final_version_with_all_corrections_and_appendices.pdf"
    render(
      <EventFileManager
        {...baseProps}
        event={{
          ...baseEvent,
          files: [{ id: "f3", event_id: "evt-1", file_url: "/media/p.pdf", description: longName }],
        }}
      />
    )
    const link = screen.getByText(longName)
    expect(link).toHaveClass("min-w-0", "flex-1", "break-words")
    expect(screen.getByLabelText("events:detail.sections.files.deleteAria")).toHaveClass("shrink-0")
  })

  it("falls back to # when a file URL uses a blocked scheme or protocol-relative host", () => {
    render(
      <EventFileManager
        {...baseProps}
        canEdit={false}
        event={{
          ...baseEvent,
          files: [
            { id: "f-ftp", event_id: "evt-1", file_url: "ftp://evil.com/x", description: "FTP" },
            {
              id: "f-proto",
              event_id: "evt-1",
              file_url: "//evil.com/y",
              description: "ProtoRel",
            },
          ],
        }}
      />
    )
    expect(screen.getByText("FTP").closest("a")).toHaveAttribute("href", "#")
    expect(screen.getByText("ProtoRel").closest("a")).toHaveAttribute("href", "#")
  })
})
