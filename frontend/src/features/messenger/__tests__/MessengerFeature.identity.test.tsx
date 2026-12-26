import { act, fireEvent, render, screen } from "@testing-library/react"
import { useLayoutEffect, useState, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ENCRYPTED_CACHE_PLACEHOLDER_USER_ID, SSR_STUB_USER_ID } from "@/stores/authIdentity"

const auth = vi.hoisted(() => ({ user: null as { id: string } | null }))
/** What each commit of the feature showed, and to which user. */
const shown = vi.hoisted(() => [] as { userId: string | null; draft: string; open: boolean }[])

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: auth.user }) }))
vi.mock("@/contexts/MessengerContext", () => ({
  MessengerProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useMessenger: () => ({ isConnected: true }),
}))
vi.mock("@/hooks/useChatWebSocket", () => ({
  WebSocketProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))
vi.mock("@/hooks/features/useMessengerController", () => ({
  useMessengerController: () => {
    const [isNewChatModalOpen, setIsNewChatModalOpen] = useState(false)
    return {
      isNewChatModalOpen,
      setIsNewChatModalOpen,
      selectedChatId: "chat-1",
      contacts: [],
      messages: [],
      presenceMap: {},
      getOtherParticipant: () => null,
    }
  },
}))
// The composer and the dialog keep their state themselves, like the real ones.
vi.mock("@/components/messenger", () => ({
  ChatArea: () => {
    const [draft, setDraft] = useState("")
    return <input aria-label="Composer" value={draft} onChange={(e) => setDraft(e.target.value)} />
  },
  MessengerSidebar: ({
    setIsNewChatModalOpen,
  }: {
    setIsNewChatModalOpen: (open: boolean) => void
  }) => <button onClick={() => setIsNewChatModalOpen(true)}>open-new-chat</button>,
  NewChatModal: ({ open }: { open: boolean }) => (open ? <div role="dialog" /> : null),
  // Re-rendered with the content, so its effect sees every commit of it.
  ForwardModal: () => {
    useLayoutEffect(() => {
      shown.push({
        userId: auth.user?.id ?? null,
        draft: document.querySelector<HTMLInputElement>('[aria-label="Composer"]')?.value ?? "",
        open: document.querySelector('[role="dialog"]') !== null,
      })
    })
    return null
  },
  GroupInfoPanel: () => null,
}))
vi.mock("@/components/messenger/ProfileModal", () => ({ ProfileModal: () => null }))
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }))

import MessengerFeature from "../MessengerFeature"

const SESSION_MARKER = "ecosystem.session.generation.v1"

const signedInAs = (id: string | null) => {
  auth.user = id === null ? null : { id }
}

function renderAs(id: string | null) {
  signedInAs(id)
  const view = render(<MessengerFeature />)
  return (next: string | null) => {
    signedInAs(next)
    view.rerender(<MessengerFeature />)
  }
}

const typeAndOpen = () => {
  fireEvent.change(screen.getByRole("textbox", { name: "Composer" }), {
    target: { value: "private words" },
  })
  fireEvent.click(screen.getByRole("button", { name: "open-new-chat" }))
}

const expectEmpty = () => {
  expect(screen.getByRole("textbox", { name: "Composer" })).toHaveValue("")
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
}

const expectKept = () => {
  expect(screen.getByRole("textbox", { name: "Composer" })).toHaveValue("private words")
  expect(screen.getByRole("dialog")).toBeInTheDocument()
}

describe("MessengerFeature content and the account it belongs to", () => {
  afterEach(() => {
    shown.length = 0
    localStorage.removeItem(SESSION_MARKER)
  })

  it.each([SSR_STUB_USER_ID, ENCRYPTED_CACHE_PLACEHOLDER_USER_ID, null])(
    "keeps what was typed when the user %s turns into the first confirmed account",
    (placeholder) => {
      const become = renderAs(placeholder)
      typeAndOpen()

      become("account-a")
      expectKept()
      become("account-a")
      expectKept()
    }
  )

  it.each([
    ["another account", ["account-b"]],
    ["a sign-out and another account", [null, "account-b"]],
    ["a placeholder and another account", [SSR_STUB_USER_ID, "account-b"]],
  ])("shows nothing of one account after %s", (_case, steps) => {
    const become = renderAs("account-a")
    typeAndOpen()

    for (const step of steps) {
      become(step)
      expectEmpty()
    }

    const afterwards = shown.filter((commit) => commit.userId !== "account-a")
    expect(afterwards.length).toBeGreaterThan(0)
    expect(afterwards.filter((commit) => commit.draft !== "" || commit.open)).toEqual([])
  })

  it("starts empty when another session takes the browser before the confirmation", async () => {
    const become = renderAs(SSR_STUB_USER_ID)
    typeAndOpen()

    await act(async () => {
      localStorage.setItem(SESSION_MARKER, JSON.stringify({ nonce: "other-tab", hash: null }))
      window.dispatchEvent(new StorageEvent("storage", { key: SESSION_MARKER }))
    })
    expectEmpty()

    become("account-b")
    expectEmpty()
  })
})
