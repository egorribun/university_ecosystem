import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fireEvent, render, screen } from "@testing-library/react"
import postcss, { type AnyNode } from "postcss"
import { describe, expect, it, vi } from "vitest"

import compiledTailwindCss from "@/styles/tailwind.css?inline"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"
import { expectInlineBackground } from "@/tests/helpers/expectInlineBackground"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

import { getLessonAccentClass, LessonCard } from "../LessonCard"
import type { Lesson } from "../scheduleUtils"

const makeLesson = (overrides: Partial<Lesson> = {}): Lesson => ({
  id: "lesson-1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Linear Algebra",
  teacher: "Dr. Ivanova",
  room: "ГУК-305",
  lesson_type: "lecture-seminar",
  ...overrides,
})

// The schedule sheet is imported by the page, not the global Tailwind entry.
const scheduleCss = postcss.parse(
  readFileSync(resolve(process.cwd(), "src/styles/tokens/schedule.css"), "utf8")
)

/** Unconditional declarations of one selector (media/container/supports excluded). */
function scheduleDeclarations(selector: string) {
  const values = new Map<string, string>()
  scheduleCss.walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return
    for (let parent: AnyNode | undefined = rule.parent; parent; parent = parent.parent) {
      if (parent.type === "atrule" && parent.name !== "layer") return
    }
    rule.walkDecls((declaration) => {
      values.set(declaration.prop, declaration.value)
    })
  })
  return values
}

const tailwindCss = postcss.parse(compiledTailwindCss)

/** Compiled declarations of one utility class, with their selector and media context. */
function utilityDeclarations(className: string) {
  const classSelector = `.${CSS.escape(className)}`
  const found: { selector: string; media: string[]; prop: string; value: string }[] = []
  tailwindCss.walkDecls((declaration) => {
    const selectors: string[] = []
    const media: string[] = []
    for (let parent: AnyNode | undefined = declaration.parent; parent; parent = parent.parent) {
      if (parent.type === "rule") selectors.unshift(parent.selector)
      else if (parent.type === "atrule" && parent.name === "media") media.unshift(parent.params)
    }
    if (!selectors.some((selector) => selector.includes(classSelector))) return
    found.push({
      selector: selectors.join(" "),
      media,
      prop: declaration.prop,
      value: declaration.value.replace(/\s+/gu, ""),
    })
  })
  return found
}

const baseProps = {
  isConflict: false,
  onDelete: vi.fn(),
  getLessonTypeColor: vi.fn(() => "#6366f1"),
  getLessonTypeLabel: vi.fn((value?: string | null) => value ?? "Lesson"),
}

describe("LessonCard", () => {
  it("maps known, composite, and unknown lesson types to stable accents", () => {
    expect(getLessonAccentClass("lecture")).toBe("sched-accent-lecture")
    expect(getLessonAccentClass("PRACTICE")).toBe("sched-accent-practice")
    expect(getLessonAccentClass("lab-work")).toBe("sched-accent-lab")
    expect(getLessonAccentClass("project-seminar")).toBe("sched-accent-project")
    expect(getLessonAccentClass("seminar")).toBe("sched-accent-default")
    expect(getLessonAccentClass(null)).toBe("sched-accent-default")
    expect(getLessonAccentClass(undefined)).toBe("sched-accent-default")
  })

  it("renders the rich card and handles click, keyboard, and delete actions", () => {
    const onOpen = vi.fn()
    const onDelete = vi.fn()
    render(
      <LessonCard
        {...baseProps}
        lesson={makeLesson()}
        isConflict
        isCurrent
        currentProgress={42}
        index={3}
        onOpen={onOpen}
        onDelete={onDelete}
        canEdit
        hasNote
      />
    )

    const card = screen.getByRole("button", { name: /Linear Algebra/ })
    expect(card).not.toHaveAttribute("aria-label")
    expect(card).toHaveAttribute("aria-current", "time")
    expect(card).toHaveAttribute("title", "schedule:lesson.conflict")
    expect(screen.getByText("schedule:lesson.conflict")).toBeInTheDocument()
    expect(screen.getByTitle("schedule:notes.hasNote")).toBeInTheDocument()
    expect(screen.getByText("ГУК")).toBeInTheDocument()
    expect(screen.getByText("305")).toBeInTheDocument()

    fireEvent.click(card)
    fireEvent.keyDown(card, { key: "Enter" })
    fireEvent.keyDown(card, { key: " " })
    fireEvent.keyDown(card, { key: "Escape" })
    expect(onOpen).toHaveBeenCalledTimes(3)

    fireEvent.click(screen.getByRole("button", { name: "schedule:aria.deleteLesson" }))
    expect(onDelete).toHaveBeenCalledOnce()
    expect(baseProps.getLessonTypeColor).toHaveBeenCalledWith("lecture-seminar")
    expect(baseProps.getLessonTypeLabel).toHaveBeenCalledWith("lecture-seminar", undefined)

    expect(card).toHaveClass("sched-conflict", "gap-1.5", "p-3", "border-brand", "cursor-pointer")
    expect(card).toHaveStyle({ "--sched-stagger-i": "3", "--sched-progress": "42" })
  })

  it.each([
    ["ГУК-305", "ГУК", "var(--color-blue-700)"],
    ["Б-201", "Б", "var(--color-rose-600)"],
    ["В-112", "В", "var(--color-stone-600)"],
  ])(
    "paints the %s building badge with its AA badge shade, not the identity color",
    (room, building, badgeVar) => {
      render(<LessonCard {...baseProps} lesson={makeLesson({ room })} />)
      const badge = screen.getByText(building)
      expect(badge).toHaveClass("sched-building-badge")
      expectInlineBackground(badge, badgeVar)
    }
  )

  it.each([false, true])(
    "wraps the time badge below a long type label instead of clipping it (compact: %s)",
    (compact) => {
      render(
        <LessonCard
          {...baseProps}
          compact={compact}
          getLessonTypeLabel={() => "Проектная работа"}
          lesson={makeLesson({ lesson_type: "project" })}
        />
      )
      const typeBadge = screen.getByText("Проектная работа")
      const typeRow = typeBadge.parentElement!
      // The card clips overflow, so a nowrap row hid the time badge in narrow
      // columns (169px at 1440px, 140px on tablets).
      expect(typeRow).toHaveClass("flex", "flex-wrap", "min-w-0", "justify-between")
      expectBaseUtility(typeRow, "flex-wrap", "wrap")
      expectBaseUtility(typeRow, "justify-content", "space-between")
      expect(typeRow.lastElementChild).toHaveClass("sched-time-badge", "shrink-0")
      expect(typeBadge).toHaveClass("sched-type-badge", "shrink-0")
    }
  )

  it("passes the server's lesson-type name to the label resolver", () => {
    const getLessonTypeLabel = vi.fn(
      (value?: string | null, display?: string | null) => display ?? value ?? ""
    )
    render(
      <LessonCard
        {...baseProps}
        getLessonTypeLabel={getLessonTypeLabel}
        lesson={makeLesson({ lesson_type: "colloquium", lesson_type_display: "Коллоквиум" })}
      />
    )
    expect(getLessonTypeLabel).toHaveBeenCalledWith("colloquium", "Коллоквиум")
    expect(screen.getByText("Коллоквиум")).toHaveClass("sched-type-badge")
  })

  it("renders compact cards and uses the generic room/accent fallback", () => {
    const { container } = render(
      <LessonCard
        {...baseProps}
        lesson={makeLesson({
          id: "lesson-2",
          subject: "Independent Study",
          teacher: null,
          room: "101",
          lesson_type: "seminar",
        })}
        compact
      />
    )

    expect(screen.queryByRole("button", { name: /Independent Study/ })).not.toBeInTheDocument()
    expect(screen.getByText("Independent Study")).toBeInTheDocument()
    expect(screen.queryByText("schedule:notes.hasNote")).not.toBeInTheDocument()
    expect(container.firstElementChild).not.toHaveAttribute("aria-current")

    render(
      <LessonCard
        {...baseProps}
        lesson={makeLesson({ id: "lesson-3", room: "101", lesson_type: "lecture" })}
      />
    )
    expect(screen.getByText("101")).toBeInTheDocument()
  })

  it("keeps compact and non-interactive cards keyboard-safe", () => {
    const onDelete = vi.fn()
    const { rerender, container } = render(
      <LessonCard
        {...baseProps}
        lesson={makeLesson()}
        compact
        isCurrent={false}
        onDelete={onDelete}
      />
    )
    const compactCard = container.firstElementChild!
    expect(compactCard).toHaveClass("gap-1", "p-2.5")
    expect(compactCard).not.toHaveClass("cursor-pointer", "border-brand", "mt-5")
    expect(compactCard).not.toHaveAttribute("role")
    expect(compactCard).toHaveStyle({ "--sched-progress": "0" })
    expect(screen.queryByLabelText("schedule:aria.deleteLesson")).not.toBeInTheDocument()

    rerender(
      <LessonCard
        {...baseProps}
        lesson={makeLesson({ lesson_type: "lab" })}
        onOpen={vi.fn()}
        isConflict={false}
        compact={false}
        isCurrent={false}
        canEdit
      />
    )
    const fullCard = container.firstElementChild!
    expect(fullCard).toHaveClass("sched-accent-lab", "gap-1.5", "p-3", "cursor-pointer")
    expect(fullCard).not.toHaveClass("sched-conflict", "border-brand")
    expect(fullCard).toHaveAttribute("role", "button")
    expect(screen.getByLabelText("schedule:aria.deleteLesson")).toBeInTheDocument()
  })

  it("renders teacher, room, and note details only when supplied", () => {
    const { rerender } = render(
      <LessonCard {...baseProps} lesson={makeLesson()} compact={false} hasNote />
    )
    expect(screen.getByText("Dr. Ivanova")).toBeInTheDocument()
    expect(screen.getByText("ГУК")).toBeInTheDocument()
    expect(screen.getByText("305")).toBeInTheDocument()
    expect(screen.getByTitle("schedule:notes.hasNote")).toBeInTheDocument()

    rerender(
      <LessonCard
        {...baseProps}
        lesson={makeLesson({ teacher: null, room: "101" })}
        compact={false}
        hasNote={false}
      />
    )
    expect(screen.queryByText("Dr. Ivanova")).not.toBeInTheDocument()
    // Without a teacher the details row holds the room alone: no lone teacher icon.
    expect(screen.getByText("101").closest("div")!.children).toHaveLength(1)
    expect(screen.queryByTitle("schedule:notes.hasNote")).not.toBeInTheDocument()
  })

  it("falls back when lesson type and room are absent", () => {
    render(<LessonCard {...baseProps} lesson={makeLesson({ lesson_type: null, room: null })} />)

    expect(screen.getByText("Lesson")).toBeInTheDocument()
    expect(screen.queryByText("ГУК")).not.toBeInTheDocument()
  })

  it("matches composite lesson types to their accent", () => {
    const { container } = render(<LessonCard {...baseProps} lesson={makeLesson()} isConflict />)

    expect(container.firstElementChild).toHaveClass("sched-conflict")
    expect(container.firstElementChild?.getAttribute("aria-label")).toContain(
      "schedule:lesson.conflict"
    )
    const { container: normalContainer } = render(
      <LessonCard {...baseProps} lesson={makeLesson()} />
    )
    expect(normalContainer.firstElementChild).toHaveClass("sched-accent-lecture")
  })

  it.each([
    [false, "line-clamp-2", "2"],
    [true, "line-clamp-1", "1"],
  ])(
    "wraps the title only between words and ends an overflow with an ellipsis (compact: %s)",
    (compact, clampClass, clampLines) => {
      const subject = "Программирование на Python"
      const { container } = render(
        <LessonCard {...baseProps} compact={compact} lesson={makeLesson({ subject })} />
      )
      const title = screen.getByText(subject)
      expect(title.tagName).toBe("H3")
      expect(title).toHaveClass("sched-card-title", "min-w-0", "leading-snug", clampClass)

      // JSDOM has no line breaker; pin the CSS that the browser applies. The
      // clamp clips overflow and draws the ellipsis on its last line...
      expectBaseUtility(title, "-webkit-line-clamp", clampLines)
      expectBaseUtility(title, "overflow", "hidden")
      // ...lines break only between words: the stage-2 review found
      // "Математиче-ский" and "Программиро-вание" hyphenated mid-word...
      const titleCss = scheduleDeclarations(".sched-card-title")
      expect(titleCss.get("overflow-wrap")).toBe("normal")
      expect(titleCss.get("word-break")).toBe("normal")
      expect(titleCss.get("hyphens")).toBe("none")
      expect(titleCss.has("white-space")).toBe(false)
      // ...and a single word wider than the card ends with an ellipsis on its
      // own line instead of being clipped at the card edge.
      expect(titleCss.get("text-overflow")).toBe("ellipsis")

      // Russian timetable data is shown unchanged in the English UI.
      expect(title).toHaveAttribute("lang", "ru")
      // The full subject stays available on hover and in the card's name.
      expect(title).toHaveAttribute("title", subject)
      expect(container.firstElementChild?.getAttribute("aria-label")).toContain(subject)
    }
  )

  it("sets week-grid titles at a size that fits long subject words in a 169px column", () => {
    // At 1440px a grid column is 169px: 4px cell padding, a 1px card border
    // and 12px card padding per side leave a 135px line. The fluid card size
    // reaches 18px there, where "Программирование" is wider than the line.
    const scheduleTokens = scheduleDeclarations(".schedule-theme")
    expect(scheduleTokens.get("--fs-sched-card-title")).toBe("clamp(0.9375rem, 1.6vw, 1.125rem)")
    expect(scheduleTokens.get("--fs-sched-grid-title")).toBe("0.875rem")
    expect(scheduleDeclarations(".sched-grid-cell .sched-card-title").get("font-size")).toBe(
      "var(--fs-sched-grid-title)"
    )
    expect(scheduleDeclarations(".sched-card-title").get("font-size")).toBe(
      "var(--fs-sched-card-title)"
    )
  })

  it("scrolls into view clear of the sticky navbar and the phone bottom bar", () => {
    const navbarMargin = "not-focus-visible:scroll-mt-(--navbar-height)"
    const bottomBarMargin = "max-md:scroll-mb-[calc(var(--bottom-nav-h)+var(--safe-area-bottom))]"
    render(<LessonCard {...baseProps} lesson={makeLesson()} isCurrent onOpen={vi.fn()} />)
    expect(screen.getByRole("button", { name: /Linear Algebra/ })).toHaveClass(
      navbarMargin,
      bottomBarMargin
    )

    // The top margin is the navbar token, and only outside keyboard focus, so
    // the global :focus-visible scroll margin still governs focused cards.
    expect(utilityDeclarations(navbarMargin)).toEqual([
      {
        selector: expect.stringMatching(/:not\(\*?:focus-visible\)/u),
        media: [],
        prop: "scroll-margin-top",
        value: "var(--navbar-height)",
      },
    ])
    // MobileBottomNav is `md:hidden` and as tall as this same expression, so
    // the bottom margin applies exactly where that bar is shown.
    const [bottomBarHidden] = utilityDeclarations("md:hidden")
    expect(bottomBarHidden).toMatchObject({ prop: "display", value: "none" })
    expect(bottomBarHidden!.media).toHaveLength(1)
    expect(utilityDeclarations(bottomBarMargin)).toEqual([
      {
        selector: expect.any(String),
        media: [`not all and ${bottomBarHidden!.media[0]}`],
        prop: "scroll-margin-bottom",
        value: "calc(var(--bottom-nav-h)+var(--safe-area-bottom))",
      },
    ])
  })

  it("ends the type-badge entrance untransformed and skips it under reduced motion", () => {
    render(<LessonCard {...baseProps} lesson={makeLesson()} />)
    expect(screen.getByText("lecture-seminar")).toHaveClass("sched-type-badge")

    // Only a backwards fill: the badge is hidden through its stagger delay, but
    // the finished scale animation must not stay applied (a forwards fill drew
    // the label slightly blurred in Chromium).
    const animation = scheduleDeclarations(".sched-type-badge").get("animation")
    expect(animation).toMatch(/^sched-badge-enter\s.*\sbackwards$/u)
    expect(animation).not.toMatch(/\b(?:both|forwards)\b/u)

    const keyframes: Record<string, Map<string, string>> = {}
    scheduleCss.walkAtRules("keyframes", (rule) => {
      if (rule.params !== "sched-badge-enter") return
      rule.walkRules((step) => {
        const declarations = new Map<string, string>()
        step.walkDecls((declaration) => {
          declarations.set(declaration.prop, declaration.value)
        })
        keyframes[step.selector] = declarations
      })
    })
    expect(Object.keys(keyframes)).toEqual(["0%", "60%", "100%"])
    expect(Object.fromEntries(keyframes["100%"]!)).toEqual({ opacity: "1", transform: "scale(1)" })
    expect(Object.values(keyframes).some((step) => step.has("filter"))).toBe(false)

    const reducedMotion = new Map<string, string>()
    scheduleCss.walkAtRules("media", (media) => {
      if (media.params !== "(prefers-reduced-motion: reduce)") return
      media.walkRules((rule) => {
        if (!rule.selectors.includes(".sched-type-badge")) return
        rule.walkDecls((declaration) => {
          reducedMotion.set(declaration.prop, declaration.value)
        })
      })
    })
    expect(Object.fromEntries(reducedMotion)).toEqual({
      animation: "none",
      opacity: "1",
      transform: "none",
    })
  })

  it("keeps the inherited language for Latin subjects and omits an empty tooltip", () => {
    const { container, rerender } = render(<LessonCard {...baseProps} lesson={makeLesson()} />)
    const title = container.querySelector("h3")!
    expect(title).toHaveAttribute("title", "Linear Algebra")
    expect(title).not.toHaveAttribute("lang")

    rerender(<LessonCard {...baseProps} lesson={makeLesson({ subject: null })} />)
    expect(title).not.toHaveAttribute("title")
    expect(title).not.toHaveAttribute("lang")
  })

  it("renders a WCAG-compliant delete button that does not hijack keyboard activation", () => {
    const onOpen = vi.fn()
    const onDelete = vi.fn()
    render(
      <LessonCard
        {...baseProps}
        lesson={makeLesson()}
        onOpen={onOpen}
        onDelete={onDelete}
        canEdit
      />
    )

    const deleteBtn = screen.getByRole("button", { name: "schedule:aria.deleteLesson" })
    expect(deleteBtn).toHaveAttribute("type", "button")
    expect(deleteBtn).toHaveClass(
      "min-h-[44px]",
      "min-w-[44px]",
      "[@media(hover:none)]:opacity-100"
    )
    expect(deleteBtn).not.toHaveClass("transition-all")

    // Keyboard activation on the nested delete button must not bubble into card onOpen
    fireEvent.keyDown(deleteBtn, { key: "Enter" })
    fireEvent.keyDown(deleteBtn, { key: " " })
    expect(onOpen).not.toHaveBeenCalled()
  })

  it("stops delete button clicks from opening an interactive card", () => {
    const onOpen = vi.fn()
    const onDelete = vi.fn()
    render(
      <LessonCard
        lesson={makeLesson({ id: "lesson-del" })}
        isConflict={false}
        onOpen={onOpen}
        onDelete={onDelete}
        canEdit
        getLessonTypeColor={vi.fn(() => "#6366f1")}
        getLessonTypeLabel={vi.fn((value?: string | null) => value ?? "Lesson")}
      />
    )

    const card = screen.getByRole("button", { name: /Linear Algebra/ })
    const deleteBtn = screen.getByRole("button", { name: "schedule:aria.deleteLesson" })
    expect(card).toHaveAttribute("id", "lesson-card-lesson-del")
    expect(deleteBtn).toHaveAttribute("id", "delete-lesson-lesson-del")

    fireEvent.click(deleteBtn)
    expect(onDelete).toHaveBeenCalledOnce()
    expect(onOpen).not.toHaveBeenCalled()
  })

  it("sets tabIndex, active border, and default CSS variables from interaction and current state", () => {
    const getLessonTypeColor = vi.fn(() => "#6366f1")
    const getLessonTypeLabel = vi.fn((value?: string | null) => value ?? "Lesson")
    const { container, rerender } = render(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        isCurrent={false}
        currentProgress={42}
        onDelete={vi.fn()}
        getLessonTypeColor={getLessonTypeColor}
        getLessonTypeLabel={getLessonTypeLabel}
      />
    )

    const staticCard = container.firstElementChild!
    expect(staticCard).not.toHaveAttribute("tabindex")
    expect(staticCard).not.toHaveAttribute("role")
    expect(staticCard).not.toHaveAttribute("title")
    expect(staticCard).not.toHaveAttribute("aria-current")
    expect(staticCard).not.toHaveClass("border-brand", "hover:border-brand")
    expect(staticCard).toHaveStyle({ "--sched-stagger-i": "0", "--sched-progress": "0" })
    expect(screen.queryByText("schedule:lesson.conflict")).not.toBeInTheDocument()
    expect(screen.getByText("09:00–10:30")).toBeInTheDocument()

    rerender(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        isCurrent
        currentProgress={42}
        index={5}
        onOpen={vi.fn()}
        onDelete={vi.fn()}
        getLessonTypeColor={getLessonTypeColor}
        getLessonTypeLabel={getLessonTypeLabel}
      />
    )

    const activeCard = screen.getByRole("button", { name: /Linear Algebra/ })
    expect(activeCard).toHaveAttribute("tabindex", "0")
    expect(activeCard).toHaveAttribute("aria-current", "time")
    expect(activeCard).toHaveClass("border-brand", "hover:border-brand")
    expect(activeCard).toHaveStyle({ "--sched-stagger-i": "5", "--sched-progress": "42" })

    rerender(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        isCurrent={false}
        currentProgress={42}
        onOpen={vi.fn()}
        onDelete={vi.fn()}
        getLessonTypeColor={getLessonTypeColor}
        getLessonTypeLabel={getLessonTypeLabel}
      />
    )

    const inactiveInteractiveCard = screen.getByRole("button", { name: /Linear Algebra/ })
    expect(inactiveInteractiveCard).toHaveAttribute("tabindex", "0")
    expect(inactiveInteractiveCard).not.toHaveAttribute("aria-current")
    expect(inactiveInteractiveCard).not.toHaveClass("border-brand", "hover:border-brand")
    expect(inactiveInteractiveCard).toHaveStyle({
      "--sched-stagger-i": "0",
      "--sched-progress": "0",
    })
  })

  it.each([
    {
      subject: "Linear Algebra",
      room: "ГУК-305",
      isConflict: false,
      expected: "Linear Algebra, 09:00–10:30, ГУК-305",
    },
    {
      subject: "Linear Algebra",
      room: "ГУК-305",
      isConflict: true,
      expected: "Linear Algebra, 09:00–10:30, ГУК-305, schedule:lesson.conflict",
    },
    {
      subject: "Linear Algebra",
      room: null,
      isConflict: false,
      expected: "Linear Algebra, 09:00–10:30",
    },
    {
      subject: "Linear Algebra",
      room: null,
      isConflict: true,
      expected: "Linear Algebra, 09:00–10:30, schedule:lesson.conflict",
    },
    {
      subject: null,
      room: null,
      isConflict: false,
      expected: "09:00–10:30",
    },
    {
      subject: null,
      room: "101",
      isConflict: true,
      expected: "09:00–10:30, 101, schedule:lesson.conflict",
    },
  ])(
    "builds the exact aria-label for non-interactive cards ($expected)",
    ({ subject, room, isConflict, expected }) => {
      const { container } = render(
        <LessonCard
          lesson={makeLesson({ subject, room })}
          isConflict={isConflict}
          onDelete={vi.fn()}
          getLessonTypeColor={vi.fn(() => "#6366f1")}
          getLessonTypeLabel={vi.fn((value?: string | null) => value ?? "Lesson")}
        />
      )

      const card = container.firstElementChild!
      expect(card).toHaveAttribute("aria-label", expected)
      if (isConflict) {
        expect(card).toHaveAttribute("title", "schedule:lesson.conflict")
      } else {
        expect(card).not.toHaveAttribute("title")
      }
    }
  )

  it.each([
    ["lecture-online", "sched-accent-lecture"],
    ["online-lecture", "sched-accent-lecture"],
    ["practice-seminar", "sched-accent-practice"],
    ["workshop-practice", "sched-accent-practice"],
    ["lab-session", "sched-accent-lab"],
    ["physics-lab", "sched-accent-lab"],
    ["project-defense", "sched-accent-project"],
    ["final-project", "sched-accent-project"],
    ["LECTURE", "sched-accent-lecture"],
    ["LAB-WORK", "sched-accent-lab"],
    ["PROJECT-REVIEW", "sched-accent-project"],
    ["", "sched-accent-default"],
  ])("maps lesson type %j to accent class %s", (lessonType, expected) => {
    expect(getLessonAccentClass(lessonType)).toBe(expected)
  })

  it("ignores Enter and Space keydown events bubbled from non-delete child elements", () => {
    const onOpen = vi.fn()
    const { container, rerender } = render(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        onOpen={onOpen}
        onDelete={vi.fn()}
        getLessonTypeColor={vi.fn(() => "#6366f1")}
        getLessonTypeLabel={vi.fn((value?: string | null) => value ?? "Lesson")}
      />
    )

    const card = screen.getByRole("button", { name: /Linear Algebra/ })
    const title = screen.getByRole("heading", { level: 3, name: "Linear Algebra" })
    expect(fireEvent.keyDown(title, { key: "Enter" })).toBe(true)
    expect(fireEvent.keyDown(title, { key: " " })).toBe(true)
    expect(onOpen).not.toHaveBeenCalled()

    expect(fireEvent.keyDown(card, { key: "Enter" })).toBe(false)
    expect(fireEvent.keyDown(card, { key: " " })).toBe(false)
    expect(fireEvent.keyDown(card, { key: "Tab" })).toBe(true)
    expect(onOpen).toHaveBeenCalledTimes(2)

    rerender(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        onDelete={vi.fn()}
        getLessonTypeColor={vi.fn(() => "#6366f1")}
        getLessonTypeLabel={vi.fn((value?: string | null) => value ?? "Lesson")}
      />
    )
    const staticCard = container.firstElementChild!
    expect(fireEvent.keyDown(staticCard, { key: "Enter" })).toBe(true)
    expect(fireEvent.keyDown(staticCard, { key: " " })).toBe(true)
  })

  it("handles Cyrillic, non-Cyrillic, empty, and undefined subjects for lang and title", () => {
    const getLessonTypeColor = vi.fn(() => "#6366f1")
    const getLessonTypeLabel = vi.fn((value?: string | null) => value ?? "Lesson")
    const { container, rerender } = render(
      <LessonCard
        lesson={makeLesson({ subject: "Линейная алгебра" })}
        isConflict={false}
        onDelete={vi.fn()}
        getLessonTypeColor={getLessonTypeColor}
        getLessonTypeLabel={getLessonTypeLabel}
      />
    )

    const title = container.querySelector("h3")!
    expect(title).toHaveAttribute("lang", "ru")
    expect(title).toHaveAttribute("title", "Линейная алгебра")

    rerender(
      <LessonCard
        lesson={makeLesson({ subject: "Linear Algebra" })}
        isConflict={false}
        onDelete={vi.fn()}
        getLessonTypeColor={getLessonTypeColor}
        getLessonTypeLabel={getLessonTypeLabel}
      />
    )
    expect(title).not.toHaveAttribute("lang")
    expect(title).toHaveAttribute("title", "Linear Algebra")

    rerender(
      <LessonCard
        lesson={makeLesson({ subject: "" })}
        isConflict={false}
        onDelete={vi.fn()}
        getLessonTypeColor={getLessonTypeColor}
        getLessonTypeLabel={getLessonTypeLabel}
      />
    )
    expect(title).not.toHaveAttribute("lang")
    expect(title).toHaveAttribute("title", "")

    rerender(
      <LessonCard
        lesson={makeLesson({ subject: undefined })}
        isConflict={false}
        onDelete={vi.fn()}
        getLessonTypeColor={getLessonTypeColor}
        getLessonTypeLabel={getLessonTypeLabel}
      />
    )
    expect(title).not.toHaveAttribute("lang")
    expect(title).not.toHaveAttribute("title")
  })

  it("hides teacher, room, and note details in compact mode even when all are provided", () => {
    render(
      <LessonCard
        lesson={makeLesson({ teacher: "Dr. Ivanova", room: "ГУК-305" })}
        isConflict={false}
        compact
        hasNote
        onDelete={vi.fn()}
        getLessonTypeColor={vi.fn(() => "#6366f1")}
        getLessonTypeLabel={vi.fn((value?: string | null) => value ?? "Lesson")}
      />
    )

    expect(screen.queryByText("Dr. Ivanova")).not.toBeInTheDocument()
    expect(screen.queryByText("ГУК")).not.toBeInTheDocument()
    expect(screen.queryByTitle("schedule:notes.hasNote")).not.toBeInTheDocument()
  })
})
