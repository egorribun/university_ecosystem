/** @vitest-environment node */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { Chat } from "@/api/chat"
import { AppShellProvider } from "@/contexts/AppShellContext"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { ForwardModal } from "@/components/messenger/ForwardModal"
import { GroupInfoPanel } from "@/components/messenger/GroupInfoPanel"
import { NewChatModal } from "@/components/messenger/NewChatModal"
import { ProfileModal } from "@/components/messenger/ProfileModal"

// The overlays are portalled to <body>; without a document there is nowhere to portal.
describe("messenger overlay portals on the server", () => {
  it("render nothing, even when open", () => {
    const queryClient = new QueryClient()
    expect(
      renderToString(
        <AppShellProvider>
          <QueryClientProvider client={queryClient}>
            <NewChatModal open onClose={() => {}} onSelect={() => {}} />
          </QueryClientProvider>
        </AppShellProvider>
      )
    ).toBe("")
    expect(
      renderToString(<ForwardModal open onClose={() => {}} contacts={[]} onSelect={() => {}} />)
    ).toBe("")
    expect(
      renderToString(<ProfileModal user={null} loading error={null} onClose={() => {}} />)
    ).toBe("")
    expect(
      renderToString(
        <QueryClientProvider client={queryClient}>
          <GroupInfoPanel
            open
            onClose={() => {}}
            chat={{ id: "group-1", chat_type: "group", participants: [] } as unknown as Chat}
            presenceMap={{}}
            onRename={() => {}}
            onAddMember={() => {}}
            onRemoveMember={() => {}}
          />
        </QueryClientProvider>
      )
    ).toBe("")
  })
})
