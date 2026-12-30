import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"

const { mockGet, mockPatch, mockLogError, mockUseTranslation, mockTranslate } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPatch: vi.fn(),
  mockLogError: vi.fn(),
  mockTranslate: vi.fn((key: string) => key),
  mockUseTranslation: vi.fn(() => ({
    t: (key: string) => mockTranslate(key),
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  })),
}))

vi.mock("@/api/client", () => ({
  default: { get: mockGet, patch: mockPatch },
  resetEtagCache: vi.fn(),
}))
vi.mock("@/app/logger", () => ({
  logError: mockLogError,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: mockUseTranslation,
}))

import { EventAboutEditor } from "@/components/events/EventAboutEditor"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { editConflictError } from "@/tests/helpers/editConflictError"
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
  about: "Практический воркшоп по конкурентным возможностям React 19.",
  about_en: "A hands-on workshop on React 19 concurrent features.",
}

const baseProps = {
  event: baseEvent,
  language: "en" as const,
  canEdit: true,
  onUpdate: vi.fn(() => Promise.resolve()),
  onError: vi.fn(),
  onSuccess: vi.fn(),
}

describe("EventAboutEditor", () => {
  beforeEach(() => {
    mockPatch.mockReset()
    mockLogError.mockReset()
    mockUseTranslation.mockClear()
    mockTranslate.mockReset().mockImplementation((key: string) => key)
  })

  afterEach(() => {
    cleanup()
    localStorage.removeItem("ecosystem.session.generation.v1")
    acceptBrowserSessionGeneration()
    vi.useRealTimers()
  })

  it("renders the heading and the language-aware about text", () => {
    render(<EventAboutEditor {...baseProps} />)
    expect(
      screen.getByRole("heading", { name: "events:detail.sections.about.title" })
    ).toBeInTheDocument()
    expect(
      screen.getByText("A hands-on workshop on React 19 concurrent features.")
    ).toBeInTheDocument()
    expect(mockUseTranslation).toHaveBeenCalledWith(["events", "common"])
  })

  it("renders the Russian about text for the ru language", () => {
    render(<EventAboutEditor {...baseProps} language="ru" />)
    expect(
      screen.getByText("Практический воркшоп по конкурентным возможностям React 19.")
    ).toBeInTheDocument()
  })

  it("refreshes the localized baseline when the language changes", async () => {
    const user = userEvent.setup()
    const { rerender } = render(<EventAboutEditor {...baseProps} />)

    expect(
      screen.getByText("A hands-on workshop on React 19 concurrent features.")
    ).toBeInTheDocument()

    rerender(<EventAboutEditor {...baseProps} language="ru" />)
    expect(
      screen.getByText("Практический воркшоп по конкурентным возможностям React 19.")
    ).toBeInTheDocument()

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    expect(screen.getByRole("textbox")).toHaveValue(
      "Практический воркшоп по конкурентным возможностям React 19."
    )
  })

  it("renders the empty placeholder when there is no about text", () => {
    render(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, about: "", about_en: "" }}
        language="ru"
      />
    )
    expect(screen.getByText("events:detail.sections.about.empty")).toBeInTheDocument()
    expect(screen.getByText("events:detail.sections.about.empty")).toHaveClass(
      "text-(--text-secondary)"
    )
  })

  it("uses the primary text style for a populated about section", () => {
    const { rerender } = render(<EventAboutEditor {...baseProps} />)

    expect(screen.getByText("A hands-on workshop on React 19 concurrent features.")).toHaveClass(
      "whitespace-pre-line",
      "text-lg",
      "leading-relaxed",
      "text-text-primary"
    )

    rerender(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, about: "", about_en: "" }}
        language="ru"
      />
    )
    expect(screen.getByText("events:detail.sections.about.empty")).toHaveAttribute(
      "class",
      expect.stringContaining("text-(--text-secondary)")
    )
  })

  it.each([
    ["en", { ...baseEvent, about_en: null }],
    ["ru", { ...baseEvent, about: null }],
  ] as const)("treats a null %s about value as empty", (language, event) => {
    render(<EventAboutEditor {...baseProps} event={event} language={language} />)

    expect(screen.getByText("events:detail.sections.about.empty")).toBeInTheDocument()
  })

  it("shows the event summary instead of the empty state when there is no long text", () => {
    const summary = "Профессор расскажет о генеративных моделях в педагогике."
    render(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, about: "", about_en: null, description: summary }}
        language="ru"
      />
    )

    expect(screen.getByText(summary)).toHaveClass("whitespace-pre-line", "text-text-primary")
    expect(screen.queryByText("events:detail.sections.about.empty")).not.toBeInTheDocument()
  })

  it("leads with a distinct summary and shows text repeated in both fields once", () => {
    const { rerender } = render(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, description: "  Short summary.  " }}
        language="en"
      />
    )
    const heading = screen.getByRole("heading", { name: "events:detail.sections.about.title" })
    const section = heading.parentElement!.parentElement!
    expect(Array.from(section.querySelectorAll("p"), (p) => p.textContent)).toEqual([
      "Short summary.",
      "A hands-on workshop on React 19 concurrent features.",
    ])

    rerender(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, description: `${baseEvent.about_en}\n` }}
        language="en"
      />
    )
    expect(Array.from(section.querySelectorAll("p"), (p) => p.textContent)).toEqual([
      "A hands-on workshop on React 19 concurrent features.",
    ])
  })

  it("keeps the empty state when the summary and long text are only whitespace", () => {
    render(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, about_en: " \n ", description: "   " }}
        language="en"
      />
    )

    expect(screen.getByText("events:detail.sections.about.empty")).toHaveClass(
      "text-(--text-secondary)"
    )
  })

  it("enters edit mode and reverts on cancel", async () => {
    const user = userEvent.setup()
    render(<EventAboutEditor {...baseProps} />)
    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    expect(textarea).toBeInTheDocument()
    expect(textarea).toHaveClass("w-full", "min-h-(--min-h-textarea)", "resize-y")
    expect(textarea).toHaveAttribute("placeholder", "events:detail.sections.about.fieldLabel_en")
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  })

  it("does not show the edit affordance when canEdit is false", () => {
    render(<EventAboutEditor {...baseProps} canEdit={false} />)
    expect(screen.queryByLabelText("events:detail.sections.about.editAria")).not.toBeInTheDocument()
  })

  it.each([
    [
      "en",
      "events:detail.sections.about.fieldLabel_en",
      "Event description (English)",
      "Updated English baseline",
    ],
    [
      "ru",
      "events:detail.sections.about.fieldLabel",
      "Описание мероприятия",
      "Обновлённое описание",
    ],
  ] as const)(
    "supports named %s editing, keyboard cancellation and reopening the latest baseline",
    async (language, fieldKey, fieldLabel, updatedBaseline) => {
      mockTranslate.mockImplementation((key: string) => (key === fieldKey ? fieldLabel : key))
      const user = userEvent.setup()
      const onUpdate = vi.fn(() => Promise.resolve())
      const { rerender } = render(
        <EventAboutEditor {...baseProps} language={language} onUpdate={onUpdate} />
      )
      const baseline = (language === "en" ? baseEvent.about_en : baseEvent.about) ?? ""

      await user.tab()
      expect(
        screen.getByRole("button", { name: "events:detail.sections.about.editAria" })
      ).toHaveFocus()
      await user.keyboard("{Enter}")
      const textarea = screen.getByRole("textbox", { name: fieldLabel })
      expect(textarea).toHaveValue(baseline)

      await user.tab()
      expect(textarea).toHaveFocus()
      await user.keyboard(" unsaved draft")
      expect(textarea).not.toHaveValue(baseline)
      await user.tab()
      expect(screen.getByRole("button", { name: "common:buttons.save" })).toHaveFocus()
      await user.tab()
      expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toHaveFocus()
      await user.keyboard("{Enter}")
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
      expect(screen.getByText(baseline)).toBeInTheDocument()
      expect(mockPatch).not.toHaveBeenCalled()
      expect(onUpdate).not.toHaveBeenCalled()

      rerender(
        <EventAboutEditor
          {...baseProps}
          language={language}
          event={{
            ...baseEvent,
            ...(language === "en" ? { about_en: updatedBaseline } : { about: updatedBaseline }),
          }}
          onUpdate={onUpdate}
        />
      )
      await user.tab()
      expect(
        screen.getByRole("button", { name: "events:detail.sections.about.editAria" })
      ).toHaveFocus()
      await user.keyboard(" ")
      expect(screen.getByRole("textbox", { name: fieldLabel })).toHaveValue(updatedBaseline)
      expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
      expect(mockPatch).not.toHaveBeenCalled()
      expect(onUpdate).not.toHaveBeenCalled()
    }
  )

  it("saves trimmed English text and refreshes the event", async () => {
    const user = userEvent.setup()
    const onUpdate = vi.fn(() => Promise.resolve())
    const onSuccess = vi.fn()
    mockPatch.mockResolvedValue({ status: 200 })
    render(<EventAboutEditor {...baseProps} onUpdate={onUpdate} onSuccess={onSuccess} />)

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "  Updated English text  ")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    expect(mockPatch).toHaveBeenCalledWith(
      "/events/evt-1",
      { about_en: "Updated English text" },
      { headers: {} }
    )
    expect(onSuccess).toHaveBeenCalledWith("events:detail.messages.aboutUpdated")
    expect(onUpdate).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  })

  it("keeps save disabled for an unchanged or whitespace-only draft and enables real changes", async () => {
    const user = userEvent.setup()
    mockPatch.mockResolvedValue({ status: 200 })
    render(<EventAboutEditor {...baseProps} />)

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    const save = screen.getByRole("button", { name: "common:buttons.save" })
    expect(save).toBeDisabled()

    await user.clear(textarea)
    await user.type(textarea, "   A hands-on workshop on React 19 concurrent features.   ")
    expect(save).toBeDisabled()

    await user.clear(textarea)
    await user.type(textarea, "Updated workshop details")
    expect(save).toBeEnabled()
  })

  it("compares trimmed drafts with trimmed baselines", async () => {
    const user = userEvent.setup()
    mockPatch.mockResolvedValue({ status: 200 })
    render(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, about_en: "  Stable workshop details  " }}
      />
    )

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
  })

  it("exposes the pending state and restores heading focus after a successful save", async () => {
    const user = userEvent.setup()
    let resolvePatch: ((value: { status: number }) => void) | undefined
    mockPatch.mockReturnValue(
      new Promise<{ status: number }>((resolve) => {
        resolvePatch = resolve
      })
    )
    const onUpdate = vi.fn(() => Promise.resolve())
    render(<EventAboutEditor {...baseProps} onUpdate={onUpdate} />)

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "Updated workshop details")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    expect(
      screen.getByRole("button", { name: "events:detail.sections.about.savePending" })
    ).toBeDisabled()
    expect(textarea).toBeDisabled()
    expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toBeDisabled()

    resolvePatch?.({ status: 200 })
    await screen.findByRole("heading", { name: "events:detail.sections.about.title" })
    await vi.waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "events:detail.sections.about.title" })
      ).toHaveFocus()
    )
    expect(onUpdate).toHaveBeenCalledOnce()
  })

  it("does not take focus back from another control after the save refresh", async () => {
    const user = userEvent.setup()
    mockPatch.mockResolvedValue({ status: 200 })
    let finishRefresh: (() => void) | undefined
    const refresh = new Promise<void>((resolve) => {
      finishRefresh = resolve
    })
    const onUpdate = vi.fn(() => refresh)
    render(
      <>
        <EventAboutEditor {...baseProps} onUpdate={onUpdate} />
        <button type="button">Other action</button>
      </>
    )

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Updated workshop details" } })
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(onUpdate).toHaveBeenCalledOnce()

    const other = screen.getByRole("button", { name: "Other action" })
    await user.click(other)
    expect(other).toHaveFocus()
    await act(async () => {
      finishRefresh?.()
      await refresh
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(other).toHaveFocus()
  })

  it("skips focus restoration when the editor unmounts before the timer runs", async () => {
    vi.useFakeTimers()
    try {
      const onSuccess = vi.fn()
      mockPatch.mockResolvedValue({ status: 200 })
      const { unmount } = render(<EventAboutEditor {...baseProps} onSuccess={onSuccess} />)

      await act(async () => {
        fireEvent.click(screen.getByLabelText("events:detail.sections.about.editAria"))
      })
      const textarea = screen.getByRole("textbox")
      await act(async () => {
        fireEvent.change(textarea, { target: { value: "Updated workshop details" } })
        fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))

        // Resolve the async save/update chain while keeping the focus timer pending.
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(onSuccess).toHaveBeenCalledWith("events:detail.messages.aboutUpdated")

      unmount()
      vi.runAllTimers()
    } finally {
      vi.useRealTimers()
    }
  })

  it("clears the pending state after a successful save", async () => {
    const user = userEvent.setup()
    mockPatch.mockResolvedValue({ status: 200 })
    render(<EventAboutEditor {...baseProps} />)

    const heading = screen.getByRole("heading", { name: "events:detail.sections.about.title" })
    expect(heading).toHaveAttribute("tabindex", "-1")

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "Updated workshop details")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument())
    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const reopenedTextarea = screen.getByRole("textbox")
    await user.clear(reopenedTextarea)
    await user.type(reopenedTextarea, "Another workshop update")
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeEnabled()
  })

  it("reports refresh failures without leaving the editor stuck in the pending state", async () => {
    const user = userEvent.setup()
    const failure = new Error("refresh failed")
    mockPatch.mockResolvedValue({ status: 200 })
    const onUpdate = vi.fn(() => Promise.reject(failure))
    const onError = vi.fn()
    render(<EventAboutEditor {...baseProps} onUpdate={onUpdate} onError={onError} />)

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "Updated workshop details")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith("events:detail.messages.aboutUpdateFailed")
    )
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  })

  it("uses the Russian payload and reports save failures", async () => {
    const user = userEvent.setup()
    const onError = vi.fn()
    const failure = new Error("request failed")
    mockPatch.mockRejectedValueOnce(failure)
    render(<EventAboutEditor {...baseProps} language="ru" onError={onError} />)

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    expect(textarea).toHaveAttribute("placeholder", "events:detail.sections.about.fieldLabel")
    await user.clear(textarea)
    await user.type(textarea, " Новое описание ")
    await user.click(screen.getByRole("button", { name: "common:buttons.save" }))

    expect(mockPatch).toHaveBeenCalledWith(
      "/events/evt-1",
      { about: "Новое описание" },
      { headers: {} }
    )
    await waitFor(() => {
      expect(mockLogError).toHaveBeenCalledWith("[EventAboutEditor] Save failed:", failure)
      expect(onError).toHaveBeenCalledWith("events:detail.messages.aboutUpdateFailed")
    })
    expect(screen.getByRole("textbox")).toBeInTheDocument()
  })

  it("closes the editor draft when editing is revoked and does not reopen it", async () => {
    const user = userEvent.setup()
    const { rerender } = render(<EventAboutEditor {...baseProps} canEdit />)

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "Admin unsaved draft")
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeEnabled()

    rerender(<EventAboutEditor {...baseProps} canEdit={false} />)
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "common:buttons.save" })).not.toBeInTheDocument()
    expect(screen.queryByLabelText("events:detail.sections.about.editAria")).not.toBeInTheDocument()
    expect(
      screen.getByText("A hands-on workshop on React 19 concurrent features.")
    ).toBeInTheDocument()

    rerender(<EventAboutEditor {...baseProps} canEdit />)
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "common:buttons.save" })).not.toBeInTheDocument()
    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    expect(screen.getByRole("textbox")).toHaveValue(
      "A hands-on workshop on React 19 concurrent features."
    )
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeDisabled()
  })

  it("ignores a late save refresh resolution after the session epoch changes", async () => {
    vi.useFakeTimers()
    try {
      mockPatch.mockResolvedValueOnce({ status: 200 })
      let resolveUpdate!: () => void
      const refresh = new Promise<void>((resolve) => {
        resolveUpdate = resolve
      })
      const onUpdate = vi.fn(() => refresh)
      const onError = vi.fn()
      render(<EventAboutEditor {...baseProps} onUpdate={onUpdate} onError={onError} />)

      fireEvent.click(screen.getByLabelText("events:detail.sections.about.editAria"))
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Updated workshop details" },
      })
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(onUpdate).toHaveBeenCalledOnce()

      await act(async () => {
        invalidateSessionEpoch()
        await Promise.resolve()
      })
      await act(async () => {
        resolveUpdate()
        await refresh
        await Promise.resolve()
      })
      act(() => {
        vi.runAllTimers()
      })

      expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
      expect(
        screen.getByRole("heading", { name: "events:detail.sections.about.title" })
      ).not.toHaveFocus()
      expect(onError).not.toHaveBeenCalled()
      expect(mockLogError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not focus the heading when the session epoch changes before the timer runs", async () => {
    vi.useFakeTimers()
    try {
      mockPatch.mockResolvedValueOnce({ status: 200 })
      let resolveUpdate!: () => void
      const refresh = new Promise<void>((resolve) => {
        resolveUpdate = resolve
      })
      const onUpdate = vi.fn(() => refresh)
      render(<EventAboutEditor {...baseProps} onUpdate={onUpdate} />)

      fireEvent.click(screen.getByLabelText("events:detail.sections.about.editAria"))
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Updated workshop details" },
      })
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(onUpdate).toHaveBeenCalledOnce()

      await act(async () => {
        resolveUpdate()
        await refresh
        await Promise.resolve()
      })
      expect(vi.getTimerCount()).toBe(1)

      await act(async () => {
        invalidateSessionEpoch()
        await Promise.resolve()
      })
      act(() => {
        vi.runAllTimers()
      })

      expect(
        screen.getByRole("heading", { name: "events:detail.sections.about.title" })
      ).not.toHaveFocus()
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores a late save refresh rejection after the session epoch changes", async () => {
    mockPatch.mockResolvedValueOnce({ status: 200 })
    let rejectUpdate!: (reason: unknown) => void
    const refresh = new Promise<void>((_resolve, reject) => {
      rejectUpdate = reject
    })
    const onUpdate = vi.fn(() => refresh)
    const onError = vi.fn()
    render(<EventAboutEditor {...baseProps} onUpdate={onUpdate} onError={onError} />)

    fireEvent.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Updated workshop details" },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onUpdate).toHaveBeenCalledOnce()

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      rejectUpdate(new Error("late refresh failure"))
      await refresh.catch(() => undefined)
      await Promise.resolve()
    })

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
    expect(onError).not.toHaveBeenCalled()
    expect(mockLogError).not.toHaveBeenCalled()
  })

  it("ignores a late save response after the session epoch changes", async () => {
    let resolvePatch!: (value: { status: number }) => void
    const patchPromise = new Promise<{ status: number }>((resolve) => {
      resolvePatch = resolve
    })
    mockPatch.mockReturnValueOnce(patchPromise)
    const onUpdate = vi.fn(() => Promise.resolve())
    const onSuccess = vi.fn()
    const onError = vi.fn()
    render(
      <EventAboutEditor
        {...baseProps}
        onUpdate={onUpdate}
        onSuccess={onSuccess}
        onError={onError}
      />
    )

    fireEvent.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Updated workshop details" },
    })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(mockPatch).toHaveBeenCalledOnce()

    act(() => {
      invalidateSessionEpoch()
    })
    await act(async () => {
      resolvePatch({ status: 200 })
      await patchPromise
      await Promise.resolve()
    })

    expect(onSuccess).not.toHaveBeenCalled()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(mockLogError).not.toHaveBeenCalled()
  })
})

describe("EventAboutEditor - somebody else saved first", () => {
  const mine = "My own description"
  const theirs = "Their description"
  const save = () => screen.getByRole("button", { name: "common:buttons.save" })

  beforeEach(() => {
    mockPatch.mockReset().mockResolvedValue({ status: 200 })
    mockPatch.mockRejectedValueOnce(editConflictError())
    mockGet
      .mockReset()
      .mockResolvedValue({ data: { ...baseEvent, about_en: theirs, version: "v2" } })
    mockLogError.mockReset()
    mockTranslate.mockReset().mockImplementation((key: string) => key)
  })

  async function refuseSave() {
    const user = userEvent.setup()
    const onError = vi.fn()
    const onSuccess = vi.fn()
    render(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, version: "v1" }}
        onError={onError}
        onSuccess={onSuccess}
      />
    )
    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, mine)
    await user.click(save())
    await screen.findByRole("button", { name: "editConflict.show" })
    return { user, textarea, onError, onSuccess }
  }

  it("keeps the typed text and waits for a choice", async () => {
    const { textarea, onError, onSuccess } = await refuseSave()

    expect(mockPatch).toHaveBeenCalledExactlyOnceWith(
      "/events/evt-1",
      { about_en: mine },
      { headers: { "If-Match": '"v1"' } }
    )
    expect(textarea).toHaveValue(mine)
    expect(save()).toBeDisabled()
    expect(onError).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it("saves the typed text over the version it has shown", async () => {
    const { user, onSuccess } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    expect(mockGet).toHaveBeenCalledExactlyOnceWith("/events/evt-1", { params: { lang: "en" } })
    expect(await screen.findByText(theirs)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(mockPatch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      { about_en: mine },
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("takes the new text when asked to and saves from its version", async () => {
    const { user, textarea } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.useLatest" }))

    expect(textarea).toHaveValue(theirs)
    expect(save()).toBeDisabled()
    await user.clear(textarea)
    await user.type(textarea, baseEvent.about_en!)
    expect(save()).toBeEnabled()
    await user.click(save())
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2))
    expect(mockPatch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      { about_en: baseEvent.about_en },
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("clears the conflict and allows retrying when saveAnyway fails with another error", async () => {
    const { user, onError } = await refuseSave()
    mockPatch.mockRejectedValueOnce(new Error("server error"))

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await user.click(await screen.findByRole("button", { name: "editConflict.saveAnyway" }))

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("events:detail.messages.aboutUpdateFailed")
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(save()).toBeEnabled()
    await user.click(save())
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(3))
    expect(mockPatch).toHaveBeenLastCalledWith(
      "/events/evt-1",
      { about_en: mine },
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("cancelling while the new version is loading drops a late rejection", async () => {
    const { user } = await refuseSave()
    mockLogError.mockClear()
    let rejectGet!: (reason: unknown) => void
    mockGet.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectGet = reject
      })
    )

    await user.click(screen.getByRole("button", { name: "editConflict.show" }))
    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    await act(async () => {
      rejectGet(new Error("aborted"))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockLogError).not.toHaveBeenCalled()
  })

  it("forgets the refusal when the editor is opened again", async () => {
    const { user } = await refuseSave()

    await user.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("textbox")).toHaveValue(baseEvent.about_en)
  })

  it("reopens with the version returned by a successful save after refresh fails, then adopts a newer parent version", async () => {
    const user = userEvent.setup()
    mockPatch
      .mockReset()
      .mockResolvedValueOnce({ status: 200, data: { version: "v2" } })
      .mockResolvedValueOnce({ status: 200, data: { version: "v2" } })
      .mockResolvedValueOnce({ status: 200, data: { version: "v4" } })
    const onUpdate = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("refresh failed"))
      .mockResolvedValue(undefined)
    const onError = vi.fn()
    const onSuccess = vi.fn()
    const { rerender } = render(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, version: "v1" }}
        onUpdate={onUpdate}
        onError={onError}
        onSuccess={onSuccess}
      />
    )

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const firstBox = screen.getByRole("textbox")
    await user.clear(firstBox)
    await user.type(firstBox, "First update")
    await user.click(save())

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("events:detail.messages.aboutUpdateFailed")
    )
    expect(mockPatch).toHaveBeenNthCalledWith(
      1,
      "/events/evt-1",
      { about_en: "First update" },
      { headers: { "If-Match": '"v1"' } }
    )

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const secondBox = screen.getByRole("textbox")
    await user.clear(secondBox)
    await user.type(secondBox, "Second update")
    await user.click(save())

    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2))
    expect(mockPatch).toHaveBeenNthCalledWith(
      2,
      "/events/evt-1",
      { about_en: "Second update" },
      { headers: { "If-Match": '"v2"' } }
    )
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument())

    rerender(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, version: "v3" }}
        onUpdate={onUpdate}
        onError={onError}
        onSuccess={onSuccess}
      />
    )
    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const thirdBox = screen.getByRole("textbox")
    await user.clear(thirdBox)
    await user.type(thirdBox, "Third update")
    await user.click(save())

    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(3))
    expect(mockPatch).toHaveBeenNthCalledWith(
      3,
      "/events/evt-1",
      { about_en: "Third update" },
      { headers: { "If-Match": '"v3"' } }
    )
  })

  it("reopens with the texts it saved while the page still holds the earlier version", async () => {
    const user = userEvent.setup()
    mockPatch
      .mockReset()
      .mockResolvedValueOnce({ status: 200, data: { version: "v2" } })
      .mockResolvedValueOnce({ status: 200, data: { version: "v3" } })
    const event = { ...baseEvent, version: "v1" }
    const edit = () => user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const replaceWith = async (text: string) => {
      await edit()
      await user.clear(screen.getByRole("textbox"))
      await user.type(screen.getByRole("textbox"), text)
      await user.click(save())
      await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument())
    }
    // The refresh resolves without a newer event, as a refetch that failed does.
    const { rerender } = render(<EventAboutEditor {...baseProps} event={event} />)

    await replaceWith("English update")
    rerender(<EventAboutEditor {...baseProps} event={event} language="ru" />)
    await replaceWith("Новый текст")
    rerender(<EventAboutEditor {...baseProps} event={event} />)
    await edit()

    expect(screen.getByRole("textbox")).toHaveValue("English update")
    expect(mockPatch).toHaveBeenNthCalledWith(
      2,
      "/events/evt-1",
      { about: "Новый текст" },
      { headers: { "If-Match": '"v2"' } }
    )
  })

  it("resets editing, saving, and conflict state when session validity changes via storage event", async () => {
    const user = userEvent.setup()
    let resolvePatch!: (value: { status: number; data: { version: string } }) => void
    mockPatch
      .mockReset()
      .mockRejectedValueOnce(editConflictError())
      .mockImplementationOnce(
        () =>
          new Promise<{ status: number; data: { version: string } }>((resolve) => {
            resolvePatch = resolve
          })
      )
    render(<EventAboutEditor {...baseProps} event={{ ...baseEvent, version: "v1" }} />)

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "Draft before conflict")
    await user.click(save())
    expect(await screen.findByRole("button", { name: "editConflict.show" })).toBeInTheDocument()

    await act(async () => {
      localStorage.setItem("ecosystem.session.generation.v1", "not-json")
      window.dispatchEvent(new StorageEvent("storage", { key: "ecosystem.session.generation.v1" }))
      await Promise.resolve()
    })

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "editConflict.show" })).not.toBeInTheDocument()

    await act(async () => {
      localStorage.removeItem("ecosystem.session.generation.v1")
      acceptBrowserSessionGeneration()
      await Promise.resolve()
    })

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const reopened = screen.getByRole("textbox")
    await user.clear(reopened)
    await user.type(reopened, "Draft before session flip")
    await user.click(save())
    expect(
      screen.getByRole("button", { name: "events:detail.sections.about.savePending" })
    ).toBeDisabled()

    await act(async () => {
      localStorage.setItem("ecosystem.session.generation.v1", "still-bad")
      window.dispatchEvent(new StorageEvent("storage", { key: "ecosystem.session.generation.v1" }))
      await Promise.resolve()
    })

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()

    await act(async () => {
      resolvePatch({ status: 200, data: { version: "v2" } })
      await Promise.resolve()
    })

    await act(async () => {
      localStorage.removeItem("ecosystem.session.generation.v1")
      acceptBrowserSessionGeneration()
      await Promise.resolve()
    })

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    expect(screen.getByRole("textbox")).toBeEnabled()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeInTheDocument()
  })

  it("ignores an in-flight save settlement after canEdit toggles off and back on", async () => {
    const user = userEvent.setup()
    let resolvePatch!: (value: { status: number; data: { version: string } }) => void
    mockPatch.mockReset().mockImplementationOnce(
      () =>
        new Promise<{ status: number; data: { version: string } }>((resolve) => {
          resolvePatch = resolve
        })
    )
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const onUpdate = vi.fn(() => Promise.resolve())
    const { rerender } = render(
      <EventAboutEditor
        {...baseProps}
        event={{ ...baseEvent, version: "v1" }}
        onSuccess={onSuccess}
        onError={onError}
        onUpdate={onUpdate}
      />
    )

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "Owner A update")
    await user.click(save())
    expect(mockPatch).toHaveBeenCalledTimes(1)

    rerender(
      <EventAboutEditor
        {...baseProps}
        canEdit={false}
        event={{ ...baseEvent, version: "v1" }}
        onSuccess={onSuccess}
        onError={onError}
        onUpdate={onUpdate}
      />
    )
    rerender(
      <EventAboutEditor
        {...baseProps}
        canEdit
        event={{ ...baseEvent, version: "v1" }}
        onSuccess={onSuccess}
        onError={onError}
        onUpdate={onUpdate}
      />
    )

    await act(async () => {
      resolvePatch({ status: 200, data: { version: "v2" } })
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(onSuccess).not.toHaveBeenCalled()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    expect(screen.getByRole("textbox")).toBeEnabled()
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeInTheDocument()
  })

  it("ignores an in-flight save rejection after canEdit toggles off and back on", async () => {
    const user = userEvent.setup()
    let rejectPatch!: (reason?: unknown) => void
    mockPatch.mockReset().mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPatch = reject
        })
    )
    const onError = vi.fn()
    const { rerender } = render(
      <EventAboutEditor {...baseProps} event={{ ...baseEvent, version: "v1" }} onError={onError} />
    )

    await user.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    const textarea = screen.getByRole("textbox")
    await user.clear(textarea)
    await user.type(textarea, "Owner A doomed update")
    await user.click(save())
    expect(mockPatch).toHaveBeenCalledTimes(1)

    rerender(
      <EventAboutEditor
        {...baseProps}
        canEdit={false}
        event={{ ...baseEvent, version: "v1" }}
        onError={onError}
      />
    )
    rerender(
      <EventAboutEditor
        {...baseProps}
        canEdit
        event={{ ...baseEvent, version: "v1" }}
        onError={onError}
      />
    )

    await act(async () => {
      rejectPatch(new Error("late failure"))
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(onError).not.toHaveBeenCalled()
    expect(mockLogError).not.toHaveBeenCalled()
  })

  it("cancels the deferred heading focus timeout on unmount", async () => {
    mockPatch.mockReset().mockResolvedValueOnce({ status: 200 })
    vi.useFakeTimers()
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")
    const onUpdate = vi.fn(() => Promise.resolve())
    const { unmount } = render(<EventAboutEditor {...baseProps} onUpdate={onUpdate} />)

    fireEvent.click(screen.getByLabelText("events:detail.sections.about.editAria"))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Focused update" } })
    await act(async () => {
      fireEvent.click(save())
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    const clearCallsBeforeUnmount = clearTimeoutSpy.mock.calls.length
    unmount()
    expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(clearCallsBeforeUnmount)
    act(() => {
      vi.runOnlyPendingTimers()
    })
  })
})
