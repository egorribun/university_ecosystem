import { useLayoutEffect, type ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Chat } from "@/api/chat"
import { GroupInfoPanel } from "@/components/messenger/GroupInfoPanel"
import { createI18nInstance } from "@/i18n/config"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => <img alt={alt} src={srcRaw} />,
}))

const OWNER_ID = "owner-1"
const MEMBER_ID = "member-2"

const buildGroupChat = (): Chat => ({
  id: "group-1",
  chat_type: "group",
  name: "Study Group",
  created_by: OWNER_ID,
  participants: [
    {
      id: OWNER_ID,
      full_name: "Olga Owner",
      avatar_url: null,
      email: "",
      is_active: true,
    },
    {
      id: MEMBER_ID,
      full_name: "Mike Member",
      avatar_url: null,
      email: "",
      is_active: false,
    },
  ],
  unread_count: 0,
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
})

const renderWithProviders = (ui: ReactNode) => {
  const queryClient = new QueryClient()
  const i18n = createI18nInstance("en")
  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
    </I18nextProvider>
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("GroupInfoPanel accessibility and state preservation", () => {
  it("describes the dialog with the member count", () => {
    renderWithProviders(
      <GroupInfoPanel
        open
        onClose={vi.fn()}
        chat={buildGroupChat()}
        currentUserId={OWNER_ID}
        presenceMap={{}}
        onRename={vi.fn()}
        onAddMember={vi.fn()}
        onRemoveMember={vi.fn()}
      />
    )

    const dialog = screen.getByRole("dialog", { name: "Study Group" })
    expect(dialog).toHaveAccessibleDescription("2 members")
  })

  it("preserves rename mode when activated during initial layout on open", () => {
    const chat = buildGroupChat()

    function OpenWithLayoutRename() {
      useLayoutEffect(() => {
        screen.getByRole("button", { name: "Rename group" }).click()
      }, [])

      return (
        <GroupInfoPanel
          open
          onClose={vi.fn()}
          chat={chat}
          currentUserId={OWNER_ID}
          presenceMap={{}}
          onRename={vi.fn()}
          onAddMember={vi.fn()}
          onRemoveMember={vi.fn()}
        />
      )
    }

    renderWithProviders(<OpenWithLayoutRename />)

    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Study Group")
  })
})
