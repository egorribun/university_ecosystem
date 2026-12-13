import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const translationNamespaces: unknown[] = []
vi.mock("react-i18next", () => ({
  useTranslation: (namespaces?: unknown) => {
    translationNamespaces.push(namespaces)
    return { t: (key: string) => key }
  },
}))

vi.mock("../DetailRow", () => ({
  DetailRow: ({ label, value }: { label: string; value?: React.ReactNode }) =>
    value == null || value === "" ? null : (
      <div data-testid="detail-row">
        {label}:{value}
      </div>
    ),
}))

import { ProfileDetails } from "../ProfileDetails"

describe("ProfileDetails role and contact branches", () => {
  it("renders placeholders for a missing user without copy controls", () => {
    const { container } = render(<ProfileDetails user={null} />)
    expect(translationNamespaces).toContainEqual(["profile"])
    expect(container.querySelector("dl")).toHaveClass("grid", "grid-cols-1", "sm:grid-cols-2")
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(screen.getByText("profile:placeholders.email")).toBeInTheDocument()
    // Without a role there are no role fields to show.
    expect(screen.queryByText("profile:placeholders.about")).not.toBeInTheDocument()
    expect(screen.getAllByTestId("detail-row")).toHaveLength(1)
  })

  it.each([["admin"], ["teacher"]])("shows %s no student-only rows or about prompt", (role) => {
    const user = {
      role,
      email: "someone@example.test",
      education_path: {
        course: "3",
        record_book_number: "21-0457",
        institute: "Institute",
        education_level: "Bachelor",
        track: "Software",
        program: "Computer Science",
      },
      profile_detail: { about: "Not editable for this role" },
    } as never
    render(<ProfileDetails user={user} />)

    // None of the student's rows (about included) belongs to this role.
    expect(screen.queryByText(/profile:labels\./)).not.toBeInTheDocument()
    expect(screen.queryByText("profile:placeholders.about")).not.toBeInTheDocument()
  })

  it("shows an admin only the contact rows", () => {
    const user = { role: "admin", email: "admin@example.test", profile_detail: {} } as never
    render(<ProfileDetails user={user} />)

    expect(screen.getByRole("button", { name: "admin@example.test" })).toBeInTheDocument()
    expect(screen.queryByText(/profile:labels\./)).not.toBeInTheDocument()
  })

  it("renders teacher department/position, contacts and copy actions", () => {
    const onEmailClick = vi.fn()
    const onTelegramClick = vi.fn()
    const user = {
      role: "teacher",
      email: "teacher@example.test",
      education_path: {
        institute: "Institute",
        education_level: "Higher",
        track: "Track",
        program: "Program",
      },
      profile_detail: {
        department: "Computer Science",
        position: "Professor",
        about: "About teacher",
        telegram: "@teacher",
      },
    } as never
    render(
      <ProfileDetails user={user} onEmailClick={onEmailClick} onTelegramClick={onTelegramClick} />
    )

    expect(screen.getByText("profile:labels.department:Computer Science")).toBeInTheDocument()
    expect(screen.getByText("profile:labels.position:Professor")).toBeInTheDocument()

    const email = screen.getByRole("button", { name: "teacher@example.test" })
    expect(email).toHaveAttribute("title", "profile:aria.copyEmail")
    fireEvent.click(email)
    expect(onEmailClick).toHaveBeenCalledOnce()

    const telegram = screen.getByRole("button", { name: "@teacher" })
    expect(telegram).toHaveAttribute("title", "profile:aria.copyTelegram")
    fireEvent.click(telegram)
    expect(onTelegramClick).toHaveBeenCalledOnce()
  })

  it("uses student academic values, disables copying and keeps the about placeholder", () => {
    const user = {
      role: "student",
      email: "student@example.test",
      education_path: {
        course: "3",
        record_book_number: "21-0457",
        institute: "Institute",
        education_level: "Bachelor",
        track: "Software",
        program: "Computer Science",
      },
      profile_detail: {},
    } as never
    render(<ProfileDetails user={user} copyDisabled />)

    expect(screen.getByText("profile:labels.course:3")).toBeInTheDocument()
    expect(screen.getByText("profile:labels.recordBook:21-0457")).toBeInTheDocument()
    expect(screen.getByText("profile:labels.institute:Institute")).toBeInTheDocument()
    expect(screen.getByText("profile:labels.educationLevel:Bachelor")).toBeInTheDocument()
    expect(screen.getByText("profile:labels.track:Software")).toBeInTheDocument()
    expect(screen.getByText("profile:labels.program:Computer Science")).toBeInTheDocument()
    expect(screen.getByText("profile:placeholders.about")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "student@example.test" })).toBeDisabled()
    expect(screen.queryByText(/profile:form\.telegram/)).not.toBeInTheDocument()
  })
})
