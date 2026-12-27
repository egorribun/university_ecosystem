;(function () {
  if (window.__UE_THEME_INIT_SCRIPT_RAN__) return
  window.__UE_THEME_INIT_SCRIPT_RAN__ = true
  // 1. Theme Initialization
  var s = null
  try {
    s = localStorage.getItem("ue-mode")
  } catch (e) {}
  var m = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
  var dark = s === "dark" || (s !== "light" && m)
  var html = document.documentElement
  // The SSR cookie can disagree with the browser's stored preference.
  html.classList.toggle("dark", Boolean(dark))

  // 2. Language Detection — MUST match SSR's extractLangFromRequest (ssrTheme.ts:resolveLang)
  // which reads the "ue:language" cookie and defaults to "ru". Read the cookie
  // first, and read localStorage only on the static SPA shell
  // (data-render-mode="static-spa"). SSR documents rely on the cookie here so
  // pre-paint matches SSR; LanguageContext.tsx reconciles storage after hydration.
  var lang = "ru"
  try {
    var cookieMatch = document.cookie.match(/(?:^|;\s*)ue:language=(ru|en)(?:;|$)/)
    if (cookieMatch) {
      lang = cookieMatch[1]
    } else if (html.getAttribute("data-render-mode") === "static-spa") {
      var storedLang = localStorage.getItem("ue:language")
      if (storedLang === "en" || storedLang === "ru") {
        lang = storedLang
      }
    }
  } catch (error) {}
  html.setAttribute("lang", lang)
  window.__UE_SELECTED_LANG__ = lang

  // 3. Static Shell Hooks. Only the static SPA shell carries the build-time
  // brand metadata that needs localizing here. An SSR document already has the
  // request's localized page metadata; rewriting it made React insert a second
  // og:/twitter: set beside the overwritten one during hydration.
  if (html.getAttribute("data-render-mode") !== "static-spa") return
  import("./static-shell-i18n.js")
    .then(function (mod) {
      mod.applyDocumentLanguage(document, lang)
      mod.applyMetaTranslations(document, lang)
    })
    .catch(function () {})
})()
