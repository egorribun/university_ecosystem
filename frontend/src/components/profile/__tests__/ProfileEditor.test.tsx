import { createRef } from "react"
import { render, screen, fireEvent } from "@testing-library/react"
import { describe, it, expect, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import { ProfileEditor } from "@/components/profile/ProfileEditor"
import type { User } from "@/types/User"

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    user: null as User | null,
    fullName: "Ada Lovelace",
    setFullName: vi.fn(),
    email: "ada@example.com",
    setEmail: vi.fn(),
    telegram: "@ada",
    setTelegram: vi.fn(),
    about: "about",
    setAbout: vi.fn(),
    recordBookNumber: "123",
    setRecordBookNumber: vi.fn(),
    status: "active",
    setStatus: vi.fn(),
    institute: "ITM",
    setInstitute: vi.fn(),
    course: "2",
    setCourse: vi.fn(),
    educationLevel: "bachelor",
    setEducationLevel: vi.fn(),
    track: "track",
    setTrack: vi.fn(),
    program: "program",
    setProgram: vi.fn(),
    achievements: "achievements",
    setAchievements: vi.fn(),
    department: "CS",
    setDepartment: vi.fn(),
    position: "prof",
    setPosition: vi.fn(),
    saving: false,
    onSave: vi.fn(),
    onCancel: vi.fn(),
    ...overrides,
  }
}

const teacher = { role: "teacher" } as unknown as User
const student = { role: "student" } as unknown as User

describe("ProfileEditor", () => {
  it("exposes the name input as the editor focus target", () => {
    const nameInput = createRef<HTMLInputElement>()
    render(<ProfileEditor {...makeProps()} fullNameInputRef={nameInput} />)

    nameInput.current?.focus()
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveFocus()
  })

  it("renders base fields and action buttons with no user role", () => {
    render(<ProfileEditor {...makeProps()} />)
    expect(screen.getByText("profile:form.name")).toBeInTheDocument()
    expect(screen.getByText("profile:form.email")).toBeInTheDocument()
    expect(screen.getByText("profile:form.telegram")).toBeInTheDocument()
    expect(screen.getByText("profile:form.save")).toBeInTheDocument()
    expect(screen.getByText("profile:form.cancel")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "profile:form.email" })).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "profile:form.telegram" })).toBeInTheDocument()
    // role-specific fields hidden when no user
    expect(screen.queryByText("profile:form.department")).not.toBeInTheDocument()
    expect(screen.queryByText("profile:form.about")).not.toBeInTheDocument()
    // 3 base textboxes (name, email, telegram)
    expect(screen.getAllByRole("textbox")).toHaveLength(3)
  })

  it("keeps email read-only and fires the editable base-field setters", () => {
    const props = makeProps()
    render(<ProfileEditor {...props} />)
    const boxes = screen.getAllByRole("textbox")
    fireEvent.change(boxes[0]!, { target: { value: "Grace" } })
    fireEvent.change(boxes[1]!, { target: { value: "grace@example.com" } })
    fireEvent.change(boxes[2]!, { target: { value: "@grace" } })
    expect(props.setFullName).toHaveBeenCalledWith("Grace")
    expect(boxes[1]).toHaveValue("ada@example.com")
    expect(boxes[1]).toHaveAttribute("readonly")
    expect(boxes[1]).toHaveAccessibleDescription("profile:form.emailHint")
    expect(props.setEmail).not.toHaveBeenCalled()
    expect(props.setTelegram).toHaveBeenCalledWith("@grace")
    fireEvent.click(screen.getByText("profile:form.save"))
    fireEvent.click(screen.getByText("profile:form.cancel"))
    expect(props.onSave).toHaveBeenCalledOnce()
    expect(props.onCancel).toHaveBeenCalledOnce()
  })

  it("renders teacher fields and wires their setters", () => {
    const props = makeProps({ user: teacher })
    render(<ProfileEditor {...props} />)
    expect(screen.getByText("profile:form.department")).toBeInTheDocument()
    expect(screen.getByText("profile:form.position")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "profile:form.department" })).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "profile:form.position" })).toBeInTheDocument()
    const boxes = screen.getAllByRole("textbox")
    boxes.forEach((box, i) => fireEvent.change(box, { target: { value: `v${i}` } }))
    expect(props.setDepartment).toHaveBeenCalled()
    expect(props.setPosition).toHaveBeenCalled()
  })

  it("renders the full student field set and wires every setter", () => {
    const props = makeProps({ user: student })
    render(<ProfileEditor {...props} />)
    for (const key of [
      "profile:form.about",
      "profile:form.recordBookNumber",
      "profile:form.status",
      "profile:form.institute",
      "profile:form.course",
      "profile:form.educationLevel",
      "profile:form.track",
      "profile:form.program",
    ]) {
      expect(screen.getByText(key)).toBeInTheDocument()
      expect(screen.getByRole("textbox", { name: key })).toBeInTheDocument()
    }
    // Achievements are a labelled group of per-record fields, not one
    // textarea of the stored `name | issuer | date` text.
    const achievements = screen.getByRole("group", { name: "profile:form.achievements" })
    expect(achievements.querySelector("textarea")).toBeNull()
    expect(screen.getByRole("textbox", { name: "profile:form.achievementName" })).toHaveValue(
      "achievements"
    )
    const boxes = screen.getAllByRole("textbox")
    boxes.forEach((box, i) => fireEvent.change(box, { target: { value: `s${i}` } }))
    expect(props.setAbout).toHaveBeenCalled()
    expect(props.setProgram).toHaveBeenCalled()
    expect(props.setAchievements).toHaveBeenCalled()
  })

  it("draws editable fields above the quieter read-only email", () => {
    render(<ProfileEditor {...makeProps({ user: student })} />)
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveClass(
      "border-border-strong",
      "bg-(--input-bg)"
    )
    expect(screen.getByRole("textbox", { name: "profile:form.email" })).toHaveClass(
      "read-only:bg-transparent",
      "read-only:border-border-subtle",
      "read-only:text-text-secondary"
    )
    expect(screen.getByRole("textbox", { name: "profile:form.email" }).className).not.toMatch(
      /read-only:bg-surface-hover/u
    )
  })

  it("lets only the wide fields span both columns of the form grid", () => {
    render(<ProfileEditor {...makeProps({ user: student })} />)
    const fieldOf = (name: string) => screen.getByRole("textbox", { name }).parentElement

    for (const name of ["profile:form.name", "profile:form.about", "profile:form.program"]) {
      expect(fieldOf(name)).toHaveClass("sm:col-span-2")
    }
    for (const name of [
      "profile:form.email",
      "profile:form.telegram",
      "profile:form.recordBookNumber",
      "profile:form.course",
    ]) {
      expect(fieldOf(name)).not.toHaveClass("sm:col-span-2")
    }
  })

  it("shows the saving label and disables save while saving", () => {
    render(<ProfileEditor {...makeProps({ saving: true })} />)
    const save = screen.getByText("profile:form.saving")
    expect(save).toBeInTheDocument()
    expect(save).toBeDisabled()
  })

  it("disables save without showing the saving label while identity is pending", () => {
    const onSave = vi.fn()
    render(<ProfileEditor {...makeProps({ saveDisabled: true, onSave })} />)
    const save = screen.getByRole("button", { name: "profile:form.save" })
    expect(save).toBeDisabled()
    expect(screen.getByRole("button", { name: "profile:form.cancel" })).toBeEnabled()
    fireEvent.click(save)
    expect(onSave).not.toHaveBeenCalled()
  })

  it.each([
    ["profile:form.telegram", 128, undefined],
    ["profile:form.department", 256, teacher],
    ["profile:form.position", 256, teacher],
    ["profile:form.about", 4096, student],
    ["profile:form.recordBookNumber", 64, student],
    ["profile:form.status", 256, student],
    ["profile:form.institute", 512, student],
    ["profile:form.course", 64, student],
    ["profile:form.educationLevel", 128, student],
    ["profile:form.track", 256, student],
    ["profile:form.program", 512, student],
  ])("limits %s to the %i characters the server accepts", (label, limit, user) => {
    render(<ProfileEditor {...makeProps({ user: user ?? null })} />)

    expect(screen.getByRole("textbox", { name: label })).toHaveAttribute("maxlength", String(limit))
  })

  it.each(["", "   "])("blocks saving and says why for the blank name %j", (fullName) => {
    render(<ProfileEditor {...makeProps({ fullName })} />)

    expect(screen.getByText("auth:fieldErrors.nameInvalid")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveAttribute(
      "aria-invalid",
      "true"
    )
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveAccessibleDescription(
      "auth:fieldErrors.nameInvalid"
    )
    expect(screen.getByRole("button", { name: "profile:form.save" })).toBeDisabled()
  })

  it("lets a named account save", () => {
    render(<ProfileEditor {...makeProps()} />)

    expect(screen.queryByText("auth:fieldErrors.nameInvalid")).not.toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "profile:form.name" })).toHaveAttribute(
      "aria-invalid",
      "false"
    )
    expect(screen.getByRole("button", { name: "profile:form.save" })).toBeEnabled()
  })
})
