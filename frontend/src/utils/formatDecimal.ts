import type { i18n as I18n } from "i18next"

// Some tests stand in for `useTranslation` with `t` alone, hence the optional instance.
const languageOf = (i18n: I18n | undefined) => i18n?.resolvedLanguage || i18n?.language || "en"

/**
 * `toFixed` in the interface language, so that Russian gets its decimal comma.
 * A value that rounds to zero carries no minus sign.
 */
export function formatDecimal(value: number, digits: number, i18n: I18n | undefined): string {
  const written = new Intl.NumberFormat(languageOf(i18n), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: false,
  }).format(value)
  // Intl keeps the sign of a negative value it has rounded away.
  return written.replace(/^-(?=[0.,]*$)/, "")
}

/** A measured value as written, with at most two decimals, in the interface language. */
export function formatMeasure(value: number, i18n: I18n | undefined): string {
  return new Intl.NumberFormat(languageOf(i18n), {
    maximumFractionDigits: 2,
    useGrouping: false,
  }).format(value)
}
