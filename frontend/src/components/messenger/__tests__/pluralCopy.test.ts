import { describe, expect, it } from "vitest"

import { createI18nInstance } from "@/i18n/config"

// Counted messenger and notification copy reads as real grammar in both
// languages, not as one string with "(ов)"-style endings for every count.
describe("messenger and notification counts", () => {
  const ru = createI18nInstance("ru")
  const en = createI18nInstance("en")

  it("declines the group member count", () => {
    expect(ru.t("messenger:group.members", { count: 1 })).toBe("1 участник")
    expect(ru.t("messenger:group.members", { count: 3 })).toBe("3 участника")
    expect(ru.t("messenger:group.members", { count: 5 })).toBe("5 участников")
    expect(ru.t("messenger:group.members", { count: 21 })).toBe("21 участник")
    expect(en.t("messenger:group.members", { count: 1 })).toBe("1 member")
    expect(en.t("messenger:group.members", { count: 4 })).toBe("4 members")
  })

  it("declines how many people are typing", () => {
    expect(ru.t("messenger:typingMultiple", { count: 2 })).toBe("2 человека печатают...")
    expect(ru.t("messenger:typingMultiple", { count: 5 })).toBe("5 человек печатают...")
    expect(en.t("messenger:typingMultiple", { count: 3 })).toBe("3 people are typing...")
  })

  it("declines the unread count on the bell and in its panel", () => {
    expect(ru.t("system:notificationsBell.newCount", { count: 1 })).toBe("1 новое")
    expect(ru.t("system:notificationsBell.newCount", { count: 4 })).toBe("4 новых")
    expect(ru.t("system:notificationsBell.openUnread", { count: 1 })).toBe(
      "Открыть уведомления: 1 непрочитанное"
    )
    expect(ru.t("system:notificationsBell.openUnread", { count: 12 })).toBe(
      "Открыть уведомления: 12 непрочитанных"
    )
    expect(en.t("system:notificationsBell.newCount", { count: 2 })).toBe("2 new")
    expect(en.t("system:notificationsBell.openUnread", { count: 2 })).toBe(
      "Open notifications: 2 unread"
    )
  })

  it("asks for at least two group members in grammatical Russian", () => {
    expect(ru.t("messenger:error.minMembers")).toBe("Выберите минимум двух человек")
  })

  it("explains a failed send in both languages", () => {
    expect(ru.t("messenger:error.sendFailed")).toBe(
      "Не удалось отправить сообщение. Попробуйте ещё раз."
    )
    expect(en.t("messenger:error.sendFailed")).toBe("Couldn't send the message. Try again.")
  })
})

describe("attachment size", () => {
  it("formats the size with the reader's decimal separator and unit", () => {
    const size = (language: "ru" | "en", bytes: number) =>
      createI18nInstance(language).t("messenger:attachmentSize", {
        size: bytes / 1024,
        formatParams: { size: { minimumFractionDigits: 1, maximumFractionDigits: 1 } },
      })
    expect(size("ru", 4096)).toBe("4,0 КБ")
    // Russian groups thousands with a no-break space.
    expect(size("ru", 1_572_864)).toBe("1\u00a0536,0 КБ")
    expect(size("en", 2048)).toBe("2.0 KB")
  })
})
