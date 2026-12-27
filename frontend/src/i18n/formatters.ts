import { useMemo } from "react"
import { useLanguage } from "@/contexts/LanguageContext"
import { localeMeta, type SupportedLanguage } from "@/i18n/metadata"

const getLocaleCode = (language: SupportedLanguage) =>
  localeMeta[language]?.formatterLocale ?? "en-US"

export const formatNumber = (
  language: SupportedLanguage,
  value: number,
  options: Intl.NumberFormatOptions = {}
) => new Intl.NumberFormat(getLocaleCode(language), options).format(value)

export function useLocaleFormatters() {
  const { language } = useLanguage()

  return useMemo(
    () => ({
      formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
        formatNumber(language, value, options),
      localeCode: getLocaleCode(language),
    }),
    [language]
  )
}
