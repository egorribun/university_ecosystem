import { getNavigationConfig } from "@/config/navigation"
import type { SearchEntry } from "./searchItems"

/** The pages and settings of the application; admin pages only for an admin. */
export function getSectionEntries(
  t: (key: string) => string,
  role: string | undefined
): SearchEntry[] {
  const settings = t("navigation:menu.settings")
  const page = (url: string, title: string): SearchEntry => ({
    key: `section:${url}`,
    kind: "section",
    title,
    summary: "",
    url,
  })
  const setting = (
    id: string,
    tab: string,
    title: string,
    summary: string,
    keywords = ""
  ): SearchEntry => ({
    key: `section:settings:${id}`,
    kind: "section",
    title,
    summary,
    url: `/settings?tab=${tab}`,
    keywords,
  })
  const general = `${settings} · ${t("settings:tabs.general")}`
  const security = `${settings} · ${t("settings:tabs.security")}`
  const notifications = `${settings} · ${t("settings:tabs.notifications")}`

  return [
    ...getNavigationConfig(t, role).map((item) => page(item.to, item.label)),
    page("/messenger", t("messenger:title")),
    page("/settings", settings),
    setting("account", "account", t("settings:tabs.account"), settings),
    setting("general", "general", t("settings:tabs.general"), settings),
    setting(
      "security",
      "security",
      t("settings:tabs.security"),
      settings,
      t("settings:security.title")
    ),
    setting("notifications", "notifications", t("settings:tabs.notifications"), settings),
    setting(
      "sessions",
      "sessions",
      t("settings:tabs.sessions"),
      settings,
      t("settings:sessions.title")
    ),
    setting(
      "theme",
      "general",
      t("settings:appearance.theme.title"),
      general,
      t("settings:appearance.theme.subtitle")
    ),
    setting(
      "language",
      "general",
      t("settings:appearance.language.title"),
      general,
      t("settings:appearance.language.subtitle")
    ),
    setting("email", "security", t("settings:security.email.title"), security),
    setting("password", "security", t("settings:security.password.title"), security),
    setting("recovery", "security", t("settings:security.recovery.title"), security),
    setting("push", "notifications", t("settings:notifications.push.title"), notifications),
    setting(
      "quiet-hours",
      "notifications",
      t("settings:notifications.toggles.dnd.label"),
      notifications
    ),
  ]
}
