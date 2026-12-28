import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { createI18nInstance } from "@/i18n/config"
import type { User } from "@/types/User"
import { ProfileDetails } from "../ProfileDetails"

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: "user-1",
    email: "student@example.test",
    is_active: true,
    ...overrides,
  }
}

function renderDetails(props: Parameters<typeof ProfileDetails>[0]) {
  const localI18n = createI18nInstance("en")
  const view = render(
    <I18nextProvider i18n={localI18n}>
      <ProfileDetails {...props} />
    </I18nextProvider>
  )
  return {
    ...view,
    rerenderWith(nextProps: Parameters<typeof ProfileDetails>[0]) {
      view.rerender(
        <I18nextProvider i18n={localI18n}>
          <ProfileDetails {...nextProps} />
        </I18nextProvider>
      )
    },
  }
}

describe("ProfileDetails", () => {
  it("renders labeled email, telegram, academic, and about rows for a student", () => {
    const onEmailClick = vi.fn()
    const onTelegramClick = vi.fn()
    const student = makeUser({
      role: "student",
      email: "student@example.test",
      profile_detail: {
        telegram: "@student",
        about: "Robotics club",
      },
      education_path: {
        course: "3",
        record_book_number: "21-0457",
        institute: "Engineering Institute",
        education_level: "Bachelor",
        track: "Robotics",
        program: "Autonomous Systems",
      },
    })

    renderDetails({
      user: student,
      onEmailClick,
      onTelegramClick,
    })

    expect(screen.getByText("Email").tagName).toBe("DT")
    expect(screen.getByText("Telegram").tagName).toBe("DT")
    expect(screen.getByText("Year of study").tagName).toBe("DT")
    expect(screen.getByText("Record book").tagName).toBe("DT")
    expect(screen.getByText("Institute").tagName).toBe("DT")
    expect(screen.getByText("Education level").tagName).toBe("DT")
    expect(screen.getByText("Specialization").tagName).toBe("DT")
    expect(screen.getByText("Education program").tagName).toBe("DT")
    expect(screen.getByText("About").tagName).toBe("DT")

    expect(screen.getByText("3")).toBeInTheDocument()
    expect(screen.getByText("21-0457")).toBeInTheDocument()
    expect(screen.getByText("Engineering Institute")).toBeInTheDocument()
    expect(screen.getByText("Bachelor")).toBeInTheDocument()
    expect(screen.getByText("Robotics")).toBeInTheDocument()
    expect(screen.getByText("Autonomous Systems")).toBeInTheDocument()
    expect(screen.getByText("Robotics club")).toBeInTheDocument()

    const emailButton = screen.getByRole("button", { name: "student@example.test" })
    expect(emailButton).toHaveAttribute("title", "Copy email")
    fireEvent.click(emailButton)
    expect(onEmailClick).toHaveBeenCalledOnce()

    const telegramButton = screen.getByRole("button", { name: "@student" })
    expect(telegramButton).toHaveAttribute("title", "Copy Telegram handle")
    fireEvent.click(telegramButton)
    expect(onTelegramClick).toHaveBeenCalledOnce()
  })

  it("renders fallbacks when email and about are missing and disables copy actions when requested", () => {
    const { rerenderWith } = renderDetails({ user: null })

    expect(screen.getByText("Email").tagName).toBe("DT")
    expect(screen.getByText("Email not specified")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(screen.queryByText("About")).not.toBeInTheDocument()

    rerenderWith({
      user: makeUser({
        role: "student",
        email: "student@example.test",
        profile_detail: { about: "" },
      }),
      copyDisabled: true,
    })

    expect(screen.getByText("Email").tagName).toBe("DT")
    expect(screen.getByRole("button", { name: "student@example.test" })).toBeDisabled()
    expect(screen.getByText("About").tagName).toBe("DT")
    expect(screen.getByText("Tell us about yourself")).toBeInTheDocument()
    expect(screen.queryByText("Telegram")).not.toBeInTheDocument()
  })

  it("renders role-specific department and position rows for teachers without student rows", () => {
    const teacher = makeUser({
      role: "teacher",
      email: "teacher@example.test",
      profile_detail: {
        department: "Computer Science",
        position: "Associate Professor",
        about: "Hidden for teachers",
      },
      education_path: {
        course: "3",
      },
    })

    renderDetails({ user: teacher })

    expect(screen.getByText("Email").tagName).toBe("DT")
    expect(screen.getByRole("button", { name: "teacher@example.test" })).toBeInTheDocument()
    expect(screen.getByText("Department").tagName).toBe("DT")
    expect(screen.getByText("Computer Science")).toBeInTheDocument()
    expect(screen.getByText("Position").tagName).toBe("DT")
    expect(screen.getByText("Associate Professor")).toBeInTheDocument()
    expect(screen.queryByText("Course")).not.toBeInTheDocument()
    expect(screen.queryByText("About")).not.toBeInTheDocument()
    expect(screen.queryByText("Hidden for teachers")).not.toBeInTheDocument()
  })
})
