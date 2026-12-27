import { act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { hydrateRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Chat } from "@/api/chat"
import { AppShellProvider } from "@/contexts/AppShellContext"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import type { UserPublicOut } from "@/api/generated"
import { ForwardModal } from "@/components/messenger/ForwardModal"
import { GroupInfoPanel } from "@/components/messenger/GroupInfoPanel"
import { NewChatModal } from "@/components/messenger/NewChatModal"
import { ProfileModal } from "@/components/messenger/ProfileModal"

const PROFILE_USER: UserPublicOut = {
  id: "peer-1",
  full_name: "Ada Lovelace",
  avatar_url: null,
  is_active: true,
}

const GROUP_CHAT = {
  id: "group-1",
  chat_type: "group",
  name: "Project Alpha",
  created_by: "owner-id",
  participants: [{ id: "owner-id", full_name: "Olga Owner", avatar_url: null, is_active: true }],
  unread_count: 0,
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
} as unknown as Chat

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

function Providers({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient()
  return (
    <AppShellProvider>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </AppShellProvider>
  )
}

// The server renders nothing for these overlays (MessengerModals.ssr.test.tsx), and all
// start closed. Hydrating that markup must not report a mismatch, and opening afterwards
// must portal the dialog to <body>. ProfileModal and GroupInfoPanel use the page's
// `.messenger-theme` tokens, so their portal wrapper carries that class.
describe("messenger overlay portals during hydration", () => {
  it.each([
    [
      "NewChatModal",
      (open: boolean) => (
        <Providers>
          <NewChatModal open={open} onClose={() => {}} onSelect={() => {}} />
        </Providers>
      ),
    ],
    [
      "ForwardModal",
      (open: boolean) => (
        <Providers>
          <ForwardModal open={open} onClose={() => {}} contacts={[]} onSelect={() => {}} />
        </Providers>
      ),
    ],
    [
      "ProfileModal",
      (open: boolean) => (
        <Providers>
          <ProfileModal user={open ? PROFILE_USER : null} onClose={() => {}} />
        </Providers>
      ),
      "messenger-theme",
    ],
    [
      "GroupInfoPanel",
      (open: boolean) => (
        <Providers>
          <GroupInfoPanel
            open={open}
            onClose={() => {}}
            chat={GROUP_CHAT}
            currentUserId="owner-id"
            presenceMap={{}}
            onRename={() => {}}
            onAddMember={() => {}}
            onRemoveMember={() => {}}
          />
        </Providers>
      ),
      "messenger-theme",
    ],
  ] as Array<[string, (open: boolean) => ReactNode, string?]>)(
    "%s hydrates the closed server markup and portals when opened",
    (_name, tree, themeClass) => {
      const onRecoverableError = vi.fn()
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
      container = document.createElement("div")
      container.innerHTML = ""
      document.body.appendChild(container)

      act(() => {
        root = hydrateRoot(container!, tree(false), { onRecoverableError })
      })
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(consoleError).not.toHaveBeenCalled()
      expect(document.querySelector("[role='dialog']")).toBeNull()

      act(() => root!.render(tree(true)))
      const dialog = document.querySelector("[role='dialog']")!
      const portalRoot = themeClass ? dialog.closest(`.${themeClass}`) : dialog.parentElement
      expect(portalRoot?.parentElement).toBe(document.body)
      expect(container.contains(dialog)).toBe(false)
    }
  )
})
