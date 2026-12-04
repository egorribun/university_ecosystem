import {
  applyDocumentLanguage,
  applyNotFoundTranslations,
  getPreferredLanguage,
  getStrings,
} from "./static-shell-i18n.js"

const language = getPreferredLanguage()
applyDocumentLanguage(document, language)
applyNotFoundTranslations(document, language)

// The header carries the product name, as the app's navbar does.
const brand = document.querySelector("[data-not-found-brand]")
if (brand) brand.textContent = getStrings(language).meta.title
