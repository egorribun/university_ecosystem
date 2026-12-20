import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { ProfileEditor } from "@/components/profile/ProfileEditor"
import enProfile from "@/i18n/locales/en/profile.json"

describe("ProfileEditor translations and field descriptions", () => {
  it("loads the profile namespace and describes the Telegram field with its hint", () => {
    const i18n = createLazyI18n({ profile: enProfile }, { defaultNS: "common" })

    render(
      <I18nextProvider i18n={i18n}>
        <ProfileEditor
          user={null}
          fullName="Ada Lovelace"
          setFullName={vi.fn()}
          email="ada@example.test"
          setEmail={vi.fn()}
          telegram="@ada"
          setTelegram={vi.fn()}
          about=""
          setAbout={vi.fn()}
          recordBookNumber=""
          setRecordBookNumber={vi.fn()}
          status=""
          setStatus={vi.fn()}
          institute=""
          setInstitute={vi.fn()}
          course=""
          setCourse={vi.fn()}
          educationLevel=""
          setEducationLevel={vi.fn()}
          track=""
          setTrack={vi.fn()}
          program=""
          setProgram={vi.fn()}
          achievements=""
          setAchievements={vi.fn()}
          department=""
          setDepartment={vi.fn()}
          position=""
          setPosition={vi.fn()}
          saving={false}
          onSave={vi.fn()}
          onCancel={vi.fn()}
        />
      </I18nextProvider>
    )

    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Ada Lovelace")

    const emailInput = screen.getByRole("textbox", { name: "Email" })
    expect(emailInput).toHaveValue("ada@example.test")
    expect(emailInput).toHaveAttribute("readonly")

    const telegramInput = screen.getByRole("textbox", { name: "Telegram" })
    expect(telegramInput).toHaveValue("@ada")
    expect(telegramInput).toHaveAccessibleDescription("You can enter @username or a link")

    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled()
  })
})
