// Behavioral mutation tests for AppearanceSection.tsx.
import { Suspense } from "react"
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ThemeMode } from "@/components/settings"
import type { SupportedLanguage } from "@/contexts/LanguageContext"
import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"

const contextMocks = vi.hoisted(() => ({
  language: "en" as SupportedLanguage,
  setLanguage: vi.fn<(language: SupportedLanguage) => void>(),
  available: ["en", "ru"] as readonly SupportedLanguage[],
  theme: "system" as ThemeMode,
  setTheme: vi.fn<(theme: ThemeMode) => void>(),
  resolvedTheme: "dark" as "light" | "dark",
  saveAccountLanguage: vi.fn<(language: SupportedLanguage) => void>(),
}))

vi.mock("@/pages/settings/hooks/useAccountLanguage", () => ({
  useAccountLanguage: () => contextMocks.saveAccountLanguage,
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({
    language: contextMocks.language,
    setLanguage: contextMocks.setLanguage,
    available: contextMocks.available,
  }),
}))

vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => ({
    theme: contextMocks.theme,
    setTheme: contextMocks.setTheme,
    resolvedTheme: contextMocks.resolvedTheme,
  }),
}))

import { AppearanceSection } from "../AppearanceSection"

describe("AppearanceSection edge cases", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    contextMocks.language = "en"
    contextMocks.setLanguage = vi.fn()
    contextMocks.available = ["en", "ru"]
    contextMocks.theme = "system"
    contextMocks.setTheme = vi.fn()
    contextMocks.resolvedTheme = "dark"
  })

  afterEach(() => {
    cleanup()
  })

  it("loads settings and common namespaces lazily and renders translated headings, subtitles, and radio options", async () => {
    const user = userEvent.setup()
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <AppearanceSection setSnackbar={vi.fn()} />
        </Suspense>
      </I18nextProvider>
    )

    expect(
      await screen.findByRole("heading", { level: 2, name: enSettings.appearance.title })
    ).toBeInTheDocument()
    expect(screen.getByText(enSettings.appearance.subtitle)).toBeVisible()

    const languageToggle = screen.getByRole("button", {
      name: enSettings.appearance.language.title,
    })
    expect(languageToggle).toHaveAccessibleDescription(enSettings.appearance.language.subtitle)

    const themeToggle = screen.getByRole("button", {
      name: enSettings.appearance.theme.title,
    })
    expect(themeToggle).toHaveAccessibleDescription(enSettings.appearance.theme.subtitle)

    await user.click(languageToggle)

    const englishRadio = screen.getByRole("radio", {
      name: enSettings.appearance.language.options.en,
    })
    const russianRadio = screen.getByRole("radio", {
      name: enSettings.appearance.language.options.ru,
    })
    expect(englishRadio).toHaveAttribute("aria-label", enSettings.appearance.language.options.en)
    expect(russianRadio).toHaveAttribute("aria-label", enSettings.appearance.language.options.ru)
    expect(screen.getByText(enSettings.appearance.language.options.en)).toBeVisible()
    expect(screen.getByText(enSettings.appearance.language.options.ru)).toBeVisible()

    await user.click(themeToggle)

    const systemRadio = screen.getByRole("radio", {
      name: enSettings.appearance.theme.options.system,
    })
    expect(systemRadio).toBeChecked()
    expect(screen.getByText(enSettings.appearance.theme.options.system)).toBeVisible()
    expect(screen.getByText("Current system mode: dark")).toBeVisible()
    expect(failedNamespaces).toEqual([])
  })

  it.each(["light", "dark"] as const)(
    "omits the system mode hint when the active theme is %s",
    async (explicitTheme) => {
      const user = userEvent.setup()
      contextMocks.theme = explicitTheme
      contextMocks.resolvedTheme = "dark"
      const instance = createLazyI18n(
        {
          settings: enSettings,
          common: enCommon,
        },
        { ...SUSPENDING_LAZY_I18N }
      )

      render(
        <I18nextProvider i18n={instance}>
          <Suspense fallback={null}>
            <AppearanceSection setSnackbar={vi.fn()} />
          </Suspense>
        </I18nextProvider>
      )

      const themeToggle = await screen.findByRole("button", {
        name: enSettings.appearance.theme.title,
      })
      await user.click(themeToggle)

      expect(screen.queryByText(/Current system mode/i)).not.toBeInTheDocument()
    }
  )

  it("invokes updated setLanguage and setTheme handlers after context callbacks change", async () => {
    const user = userEvent.setup()
    const firstSetLanguage = vi.fn<(language: SupportedLanguage) => void>()
    const secondSetLanguage = vi.fn<(language: SupportedLanguage) => void>()
    const firstSetTheme = vi.fn<(theme: ThemeMode) => void>()
    const secondSetTheme = vi.fn<(theme: ThemeMode) => void>()

    contextMocks.language = "en"
    contextMocks.theme = "light"
    contextMocks.setLanguage = firstSetLanguage
    contextMocks.setTheme = firstSetTheme

    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N }
    )

    const { rerender } = render(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <AppearanceSection setSnackbar={vi.fn()} />
        </Suspense>
      </I18nextProvider>
    )

    await user.click(
      await screen.findByRole("button", { name: enSettings.appearance.language.title })
    )
    await user.click(screen.getByRole("button", { name: enSettings.appearance.theme.title }))

    contextMocks.setLanguage = secondSetLanguage
    contextMocks.setTheme = secondSetTheme
    rerender(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <AppearanceSection setSnackbar={vi.fn()} />
        </Suspense>
      </I18nextProvider>
    )

    await user.click(screen.getByRole("radio", { name: enSettings.appearance.language.options.ru }))
    await user.click(
      screen.getByRole("radio", { name: enSettings.appearance.theme.options.system })
    )

    expect(firstSetLanguage).not.toHaveBeenCalled()
    expect(secondSetLanguage).toHaveBeenCalledWith("ru")
    expect(contextMocks.saveAccountLanguage.mock.calls).toEqual([["ru"]])
    expect(firstSetTheme).not.toHaveBeenCalled()
    expect(secondSetTheme).toHaveBeenCalledWith("system")
  })
})
