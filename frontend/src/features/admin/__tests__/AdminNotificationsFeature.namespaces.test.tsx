import { cleanup, render, screen } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import enAdmin from "@/i18n/locales/en/admin.json"
import enCommon from "@/i18n/locales/en/common.json"
import enNotifications from "@/i18n/locales/en/notifications.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

// The release card also requests the admin namespace, which would
// hide whether the feature itself asks for it.
vi.mock("../components/ReleaseAnnouncementCard", () => ({
  ReleaseAnnouncementCard: () => null,
}))

import { LanguageProvider } from "@/contexts/LanguageContext"
import { AdminNotificationsFeature } from "../AdminNotificationsFeature"

afterEach(() => {
  cleanup()
  window.localStorage.removeItem("ue:language")
})

describe("AdminNotificationsFeature namespaces", () => {
  it("asks for the admin and common namespaces itself", async () => {
    window.localStorage.setItem("ue:language", "en")
    const requestedNamespaces: string[] = []
    const i18n = createLazyI18n(
      { admin: enAdmin, common: enCommon, notifications: enNotifications },
      { requestedNamespaces }
    )

    render(
      <LanguageProvider>
        <I18nextProvider i18n={i18n}>
          <QueryClientProvider client={createTestQueryClient()}>
            <AdminNotificationsFeature />
          </QueryClientProvider>
        </I18nextProvider>
      </LanguageProvider>
    )

    expect(
      await screen.findByRole("heading", { level: 1, name: "Notifications" })
    ).toBeInTheDocument()
    expect(requestedNamespaces).toEqual(expect.arrayContaining(["admin", "common"]))
  })
})
