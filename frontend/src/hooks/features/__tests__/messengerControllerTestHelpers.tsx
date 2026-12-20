// Shared test helpers for useMessengerController behavioral suites.
import { I18nextProvider } from "react-i18next"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import enCommon from "@/i18n/locales/en/common.json"
import enMessenger from "@/i18n/locales/en/messenger.json"
import type { Chat, Message } from "@/api/chat"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { createTestI18n } from "@/tests/__tests__/lazyI18nTestHelper"

export const GENERATION_KEY = "ecosystem.session.generation.v1"

export const createEnglishMessengerI18n = () =>
  createTestI18n(
    {
      en: {
        common: enCommon,
        messenger: enMessenger,
      },
    },
    { ns: ["common", "messenger"] }
  )

export const createControllerHarness = (
  queryClient: QueryClient,
  options: { withEnglishI18n?: boolean } = {}
) => {
  const i18n = options.withEnglishI18n ? createEnglishMessengerI18n() : null
  const HookWrapper = ({ children }: { children: ReactNode }) => {
    const inner = (
      <CampusTimezoneProvider timeZone="UTC">
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </CampusTimezoneProvider>
    )
    return i18n ? <I18nextProvider i18n={i18n}>{inner}</I18nextProvider> : inner
  }
  return { queryClient, HookWrapper }
}

export const makeControllerChat = (id: string, overrides: Partial<Chat> = {}): Chat => ({
  id,
  chat_type: "dm",
  participants: [
    {
      id: "user-1",
      email: "user1@example.com",
      full_name: "User One",
      avatar_url: null,
      is_active: true,
    },
    {
      id: `peer-${id}`,
      email: `${id}@example.com`,
      full_name: `Peer ${id}`,
      avatar_url: null,
      is_active: true,
    },
  ],
  unread_count: 0,
  created_at: "2026-01-01T10:00:00Z",
  updated_at: "2026-01-01T10:00:00Z",
  ...overrides,
})

export const makeControllerMessage = (id: string, overrides: Partial<Message> = {}): Message => ({
  id,
  chat_id: "chat-1",
  sender_id: "user-1",
  content: `message ${id}`,
  created_at: "2026-01-01T10:00:00Z",
  read_status: false,
  attachments: [],
  ...overrides,
})

export const markSessionStaleFromOtherTab = () => {
  window.localStorage.setItem(
    GENERATION_KEY,
    JSON.stringify({ nonce: "other-tab-nonce", hash: "other-tab-hash" })
  )
  window.dispatchEvent(new StorageEvent("storage", { key: GENERATION_KEY }))
}

export const restoreCurrentBrowserSession = () => {
  window.localStorage.removeItem(GENERATION_KEY)
  acceptBrowserSessionGeneration()
  window.dispatchEvent(new StorageEvent("storage", { key: GENERATION_KEY }))
}
