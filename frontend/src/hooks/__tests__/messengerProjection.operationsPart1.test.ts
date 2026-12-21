import { act, render, renderHook } from "@testing-library/react"
import {
  CancelledError,
  QueryClient,
  QueryClientProvider,
  onlineManager,
} from "@tanstack/react-query"
import {
  buildChatsPage,
  buildMessagesPage,
  buildProjectionMessage,
  createDeferredGate,
  createProjectionQueryClient,
  createQueryClientWrapper,
  readCanonicalMessages,
} from "./messengerProjectionTestHelpers"
import { createElement, useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, ChatsListResponse, Message, MessagesListResponse } from "@/api/chat"
import {
  applyOwnReactionFrame,
  beginMessengerEditRefresh,
  beginMessengerOperation,
  classifyMessengerServerEdit,
  finishClearRefresh,
  finishMessengerEditRefresh,
  finishMessengerOperation,
  getClearRefresh,
  noteMessengerServerEdit,
  projectMessengerMessages,
  runMessengerOperation,
  useProjectedMessengerChats,
  useProjectedMessengerMessages,
} from "@/hooks/messengerProjection"
import {
  acceptBrowserSessionGeneration,
  hasStaleBrowserSessionBinding,
  invalidateSessionEpoch,
  isCurrentBrowserSession,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"

const generationKey = "ecosystem.session.generation.v1"
const accountId = "44444444-4444-4444-8444-444444444444"
const otherAccountId = "55555555-5555-4555-8555-555555555555"
const primaryChat: Chat = {
  id: "11111111-1111-4111-8111-111111111111",
  participants: [],
  unread_count: 10,
  created_at: "2026-10-22T12:00:00.000Z",
  updated_at: "2026-10-22T12:00:00.000Z",
}
const secondaryChat: Chat = {
  id: "99999999-9999-4999-8999-999999999999",
  participants: [],
  unread_count: 7,
  created_at: "2026-10-22T12:00:00.000Z",
  updated_at: "2026-10-22T12:00:00.000Z",
}

let previousGeneration: string | null
let clients: QueryClient[]

const makeClient = (): QueryClient => createProjectionQueryClient(clients)

const makeMessage = (overrides: Partial<Message> = {}): Message =>
  buildProjectionMessage(
    { id: "22222222-2222-4222-8222-222222222222", chatId: primaryChat.id, senderId: accountId },
    overrides
  )

const makeMessagesPage = buildMessagesPage
const makeChatsPage = buildChatsPage

function makeClientWithMessages(items: Message[] = [makeMessage()], chatId = primaryChat.id) {
  const client = makeClient()
  client.setQueryData(["messages", chatId], makeMessagesPage(items))
  return client
}

const canonicalMessages = (client: QueryClient, chatId = primaryChat.id) =>
  readCanonicalMessages(client, chatId)

const makeGate = createDeferredGate
const makeProviderWrapper = createQueryClientWrapper

function subscribeMessagesHook(
  client: QueryClient,
  data: MessagesListResponse | undefined = undefined,
  chatId: string | null = primaryChat.id
) {
  return renderHook(() => useProjectedMessengerMessages(data, accountId, chatId), {
    wrapper: makeProviderWrapper(client),
  })
}

function dispatchStorageEvent(init: StorageEventInit) {
  window.dispatchEvent(new StorageEvent("storage", init))
}

function enterAbsentFailedRotationLatch() {
  localStorage.removeItem(generationKey)
  acceptBrowserSessionGeneration()
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new Error("storage quota unavailable")
  })
  rotateBrowserSession()
  expect(hasStaleBrowserSessionBinding()).toBe(false)
  expect(isCurrentBrowserSession()).toBe(true)
}

async function acceptEdit(
  client: QueryClient,
  messageId: string,
  content: string,
  chatId = primaryChat.id,
  ownerAccountId: string | null = accountId
) {
  const token = beginMessengerOperation(client, ownerAccountId, chatId, {
    kind: "edit",
    messageId,
    content,
  })
  expect(token).toBeDefined()
  await runMessengerOperation(client, token, async () => undefined)
  expect(finishMessengerOperation(client, token, true)).toBe(true)
}

function commitClear(
  client: QueryClient,
  chatId = primaryChat.id,
  ownerAccountId: string | null = accountId,
  refreshChats: () => Promise<ChatsListResponse> = async () => makeChatsPage([])
) {
  const token = beginMessengerOperation(client, ownerAccountId, chatId, {
    kind: "clear",
    refreshChats,
  })
  expect(finishMessengerOperation(client, token, true)).toBe(true)
  return getClearRefresh(client, chatId)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-10-22T12:05:00.000Z"))
  clients = []
  onlineManager.setOnline(true)
  previousGeneration = localStorage.getItem(generationKey)
  localStorage.setItem(generationKey, JSON.stringify({ nonce: "part1-owner", hash: null }))
  acceptBrowserSessionGeneration()
})

afterEach(async () => {
  onlineManager.setOnline(true)
  vi.unstubAllGlobals()
  invalidateSessionEpoch()
  clients.forEach((client) => client.clear())
  await vi.advanceTimersByTimeAsync(0)
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rotateBrowserSession()
  if (previousGeneration === null) localStorage.removeItem(generationKey)
  else localStorage.setItem(generationKey, previousGeneration)
  acceptBrowserSessionGeneration()
})

describe("cross-tab storage subscription lifecycle and retirement", () => {
  it("detaches the single shared storage listener when the last subscriber unmounts without leaking across multiple mounts", () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])

    const first = subscribeMessagesHook(client)
    const second = subscribeMessagesHook(client)
    first.unmount()
    second.unmount()

    const token = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "after unmount",
    })
    dispatchStorageEvent({
      key: generationKey,
      storageArea: window.localStorage,
      newValue: "{}",
    })

    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, canonicalMessages(client))
        ?.items[0]?.content
    ).toBe("after unmount")
    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })

  it("keeps the storage listener active while a second subscriber remains mounted after the first unmounts", () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])

    const first = subscribeMessagesHook(client)
    const second = subscribeMessagesHook(client)
    first.unmount()

    act(() => {
      beginMessengerOperation(client, accountId, primaryChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "pending while second mounted",
      })
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.localStorage,
        newValue: "{}",
      })
    })

    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, canonicalMessages(client))
        ?.items[0]?.content
    ).toBe("canonical")
    second.unmount()
  })

  it("subscribes safely without attaching a window listener when window is unavailable", () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const page = makeMessagesPage([target])

    function HideWindowForSubscription() {
      useEffect(() => {
        vi.stubGlobal("window", undefined)
      }, [])
      return null
    }

    function ProjectionProbe() {
      const projected = useProjectedMessengerMessages(page, accountId, primaryChat.id)
      return createElement("output", null, projected?.items[0]?.content ?? "")
    }

    function RestoreWindowAfterSubscription() {
      useEffect(() => {
        vi.unstubAllGlobals()
      }, [])
      return null
    }

    let view: ReturnType<typeof render> | undefined
    try {
      view = render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(HideWindowForSubscription),
          createElement(ProjectionProbe),
          createElement(RestoreWindowAfterSubscription)
        )
      )
    } finally {
      vi.unstubAllGlobals()
    }

    expect(view.getByRole("status").textContent).toBe("canonical")

    let token: object | undefined
    act(() => {
      token = beginMessengerOperation(client, accountId, primaryChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "no storage listener attached",
      })
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.localStorage,
        newValue: "{}",
      })
    })
    expect(view.getByRole("status").textContent).toBe("no storage listener attached")
    act(() => {
      expect(finishMessengerOperation(client, token, false)).toBe(true)
    })
    view.unmount()
  })

  it("retires pending operations on storage clear (key: null) and localStorage generation changes while ignoring sessionStorage", () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const sub = subscribeMessagesHook(client)

    act(() => {
      beginMessengerOperation(client, accountId, primaryChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "pending edit",
      })
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.sessionStorage,
        newValue: "{}",
      })
    })
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, canonicalMessages(client))
        ?.items[0]?.content
    ).toBe("pending edit")

    act(() => {
      dispatchStorageEvent({ key: null })
    })
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, canonicalMessages(client))
        ?.items[0]?.content
    ).toBe("canonical")

    act(() => {
      beginMessengerOperation(client, accountId, primaryChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "second pending edit",
      })
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.localStorage,
        newValue: "{}",
      })
    })
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, canonicalMessages(client))
        ?.items[0]?.content
    ).toBe("canonical")
    sub.unmount()
  })

  it("retires the session of an active queued operation when a storage event arrives before its action executes", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const sub = subscribeMessagesHook(client)

    const action = vi.fn(async () => "should-not-run")
    let pending!: Promise<string>
    act(() => {
      const token = beginMessengerOperation(client, accountId, primaryChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "queued edit",
      })
      pending = runMessengerOperation(client, token, action)
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.localStorage,
        newValue: "{}",
      })
    })

    await expect(pending).rejects.toBeInstanceOf(CancelledError)
    expect(action).not.toHaveBeenCalled()
    sub.unmount()
  })

  it("retires the session of a committed clear refresh held in clearRefreshes when storage fires", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const sub = subscribeMessagesHook(client)
    const gate = makeGate()
    let clearPending: Promise<string> | undefined
    let blockerPending: Promise<void> | undefined

    try {
      const clearAction = vi.fn(async () => "should-not-run")
      act(() => {
        const blocker = beginMessengerOperation(client, accountId, primaryChat.id, {
          kind: "deleteMessage",
          messageId: target.id,
        })
        blockerPending = runMessengerOperation(client, blocker, () => gate.promise)
        expect(finishMessengerOperation(client, blocker, false)).toBe(true)

        const clearToken = beginMessengerOperation(client, accountId, primaryChat.id, {
          kind: "clear",
          refreshChats: async () => makeChatsPage([]),
        })
        clearPending = runMessengerOperation(client, clearToken, clearAction)
        expect(finishMessengerOperation(client, clearToken, true)).toBe(true)

        dispatchStorageEvent({
          key: generationKey,
          storageArea: window.localStorage,
          newValue: "{}",
        })
      })

      gate.resolve()
      await expect(clearPending).rejects.toBeInstanceOf(CancelledError)
      expect(clearAction).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await Promise.allSettled([
        ...(blockerPending ? [blockerPending] : []),
        ...(clearPending ? [clearPending] : []),
      ])
      sub.unmount()
    }
  })

  it("retires the session of a confirmed edit receipt when storage fires", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const sub = subscribeMessagesHook(client)
    const gate = makeGate()
    let blockerPending: Promise<void> | undefined
    let editPending: Promise<string> | undefined

    try {
      const editAction = vi.fn(async () => "should-not-run")
      act(() => {
        const blocker = beginMessengerOperation(client, accountId, primaryChat.id, {
          kind: "reaction",
          messageId: target.id,
          emoji: "👍",
          reacted: true,
        })
        blockerPending = runMessengerOperation(client, blocker, () => gate.promise)
        expect(finishMessengerOperation(client, blocker, false)).toBe(true)

        const editToken = beginMessengerOperation(client, accountId, primaryChat.id, {
          kind: "edit",
          messageId: target.id,
          content: "accepted",
        })
        editPending = runMessengerOperation(client, editToken, editAction)
        expect(finishMessengerOperation(client, editToken, true)).toBe(true)

        dispatchStorageEvent({
          key: generationKey,
          storageArea: window.localStorage,
          newValue: "{}",
        })
      })

      gate.resolve()
      await expect(editPending).rejects.toBeInstanceOf(CancelledError)
      expect(editAction).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await Promise.allSettled([
        ...(blockerPending ? [blockerPending] : []),
        ...(editPending ? [editPending] : []),
      ])
      sub.unmount()
    }
  })

  it("retires the session of a failed chat refresh recovery entry when storage fires", async () => {
    const client = makeClient()
    client.setQueryData(["chats"], makeChatsPage([primaryChat]))
    const sub = subscribeMessagesHook(client)
    const gate = makeGate()
    let blockerPending: Promise<void> | undefined
    let clearPending: Promise<string> | undefined

    try {
      const clearAction = vi.fn(async () => "should-not-run")
      act(() => {
        const blocker = beginMessengerOperation(client, accountId, primaryChat.id, {
          kind: "deleteChat",
        })
        blockerPending = runMessengerOperation(client, blocker, () => gate.promise)
        expect(finishMessengerOperation(client, blocker, false)).toBe(true)

        const clearToken = beginMessengerOperation(client, accountId, primaryChat.id, {
          kind: "clear",
          refreshChats: () => Promise.reject(new Error("refresh failed")),
        })
        clearPending = runMessengerOperation(client, clearToken, clearAction)
        expect(finishMessengerOperation(client, clearToken, true)).toBe(true)
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)

      act(() => {
        dispatchStorageEvent({
          key: generationKey,
          storageArea: window.localStorage,
          newValue: "{}",
        })
      })

      gate.resolve()
      await expect(clearPending).rejects.toBeInstanceOf(CancelledError)
      expect(clearAction).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await Promise.allSettled([
        ...(blockerPending ? [blockerPending] : []),
        ...(clearPending ? [clearPending] : []),
      ])
      sub.unmount()
    }
  })

  it("clears the operation queue on storage retirement so a new action does not wait behind a retired in-flight action", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const sub = subscribeMessagesHook(client)
    const gate = makeGate()
    let firstPending: Promise<void> | undefined
    let secondPending: Promise<string> | undefined

    try {
      act(() => {
        const firstToken = beginMessengerOperation(client, accountId, primaryChat.id, {
          kind: "reaction",
          messageId: target.id,
          emoji: "👍",
          reacted: true,
        })
        firstPending = runMessengerOperation(client, firstToken, () => gate.promise)
      })
      await vi.advanceTimersByTimeAsync(0)

      let secondResult: string | undefined
      const secondAction = vi.fn(async () => "ran-immediately")
      act(() => {
        dispatchStorageEvent({
          key: generationKey,
          storageArea: window.localStorage,
          newValue: "{}",
        })
        const secondToken = beginMessengerOperation(client, accountId, primaryChat.id, {
          kind: "reaction",
          messageId: target.id,
          emoji: "❤️",
          reacted: true,
        })
        secondPending = runMessengerOperation(client, secondToken, secondAction)
        void secondPending.then((value) => {
          secondResult = value
        })
      })
      await vi.advanceTimersByTimeAsync(0)

      expect(secondAction).toHaveBeenCalledOnce()
      expect(secondResult).toBe("ran-immediately")
    } finally {
      gate.resolve()
      await Promise.allSettled([
        ...(firstPending ? [firstPending] : []),
        ...(secondPending ? [secondPending] : []),
      ])
      sub.unmount()
    }
  })

  it("clears confirmed edits on storage retirement so projected timestamps revert to canonical values", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const sub = subscribeMessagesHook(client)

    await act(async () => {
      await acceptEdit(client, target.id, "accepted")
    })
    const canonical = canonicalMessages(client)
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, canonical)?.items[0]?.edited_at
    ).toBe("2026-10-22T12:05:00.000Z")
    expect(
      classifyMessengerServerEdit(client, primaryChat.id, target.id, "accepted")
    ).toMatchObject({ kind: "confirmed" })

    act(() => {
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.localStorage,
        newValue: "{}",
      })
    })

    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, canonical)?.items[0]?.edited_at
    ).toBe(target.edited_at)
    expect(classifyMessengerServerEdit(client, primaryChat.id, target.id, "accepted")).toEqual({
      kind: "normal",
    })
    sub.unmount()
  })

  it("clears clearRefreshes on storage retirement so later lookups do not re-check retired sessions", () => {
    enterAbsentFailedRotationLatch()
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const sub = subscribeMessagesHook(client)

    act(() => {
      expect(commitClear(client)).toBeDefined()
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.localStorage,
        newValue: "{}",
      })
    })

    localStorage.setItem(generationKey, "corrupt")
    expect(getClearRefresh(client, primaryChat.id)).toBeUndefined()
    localStorage.removeItem(generationKey)

    expect(hasStaleBrowserSessionBinding()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
    sub.unmount()
  })

  it("clears failedChatRefreshes on storage retirement so later chat updates do not re-check retired sessions", async () => {
    enterAbsentFailedRotationLatch()
    const client = makeClient()
    client.setQueryData(["chats"], makeChatsPage([primaryChat]))
    const sub = subscribeMessagesHook(client)

    act(() => {
      commitClear(client, primaryChat.id, accountId, () =>
        Promise.reject(new Error("refresh failed"))
      )
    })
    await vi.advanceTimersByTimeAsync(0)

    act(() => {
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.localStorage,
        newValue: "{}",
      })
    })

    localStorage.setItem(generationKey, "corrupt")
    client.setQueryData(["chats"], makeChatsPage([{ ...primaryChat, unread_count: 1 }]))
    localStorage.removeItem(generationKey)

    expect(hasStaleBrowserSessionBinding()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
    sub.unmount()
  })

  it("clears confirmed edits on storage retirement so later projections do not re-check retired sessions", async () => {
    enterAbsentFailedRotationLatch()
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const sub = subscribeMessagesHook(client)
    await act(async () => {
      await acceptEdit(client, target.id, "accepted")
    })
    const canonical = canonicalMessages(client)

    act(() => {
      dispatchStorageEvent({
        key: generationKey,
        storageArea: window.localStorage,
        newValue: "{}",
      })
    })

    localStorage.setItem(generationKey, "corrupt")
    projectMessengerMessages(client, accountId, primaryChat.id, canonical)
    localStorage.removeItem(generationKey)

    expect(hasStaleBrowserSessionBinding()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
    sub.unmount()
  })
})

describe("failed chat refresh recovery and cache-event cleanup", () => {
  it("drops a failed chat refresh recovery entry once its session ends so later writes do not re-probe it", async () => {
    enterAbsentFailedRotationLatch()
    const client = makeClient()
    client.setQueryData(["chats"], makeChatsPage([primaryChat]))

    commitClear(client, primaryChat.id, accountId, () =>
      Promise.reject(new Error("refresh failed"))
    )
    await vi.advanceTimersByTimeAsync(0)

    localStorage.setItem(generationKey, JSON.stringify({ nonce: "other-tab", hash: null }))
    client.setQueryData(["chats"], makeChatsPage([{ ...primaryChat, unread_count: 1 }]))

    localStorage.setItem(generationKey, "corrupt")
    client.setQueryData(["chats"], makeChatsPage([{ ...primaryChat, unread_count: 2 }]))
    localStorage.removeItem(generationKey)

    expect(hasStaleBrowserSessionBinding()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
  })

  it("preserves recovery fetch tracking across offline pause and resume", async () => {
    const client = makeClient()
    client.setQueryData(["chats"], makeChatsPage([primaryChat]))
    commitClear(client, primaryChat.id, accountId, () =>
      Promise.reject(new Error("refresh failed"))
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)

    onlineManager.setOnline(false)
    const pendingFetch = client.fetchQuery({
      queryKey: ["chats"],
      queryFn: async () => makeChatsPage([{ ...primaryChat, unread_count: 0 }]),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getQueryState(["chats"])?.fetchStatus).toBe("paused")

    onlineManager.setOnline(true)
    client.getQueryCache().onOnline()
    await pendingFetch

    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(false)
  })

  it("resets recovery fetch tracking after a fetch error so a subsequent direct cache write remains invalidated", async () => {
    const client = makeClient()
    client.setQueryData(["chats"], makeChatsPage([primaryChat]))
    commitClear(client, primaryChat.id, accountId, () =>
      Promise.reject(new Error("refresh failed"))
    )
    await vi.advanceTimersByTimeAsync(0)
    const chatsQuery = client.getQueryCache().find({ queryKey: ["chats"], exact: true })!

    await expect(
      client.fetchQuery({
        queryKey: ["chats"],
        queryFn: () => Promise.reject(new Error("network failed")),
      })
    ).rejects.toThrow("network failed")

    chatsQuery.setData(makeChatsPage([{ ...primaryChat, unread_count: 0 }]))
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)
  })

  it("does not retire clear refreshes or confirmed edits on manual writes or invalidations before a real fetch succeeds", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])

    await acceptEdit(client, target.id, "accepted")
    const canonical = canonicalMessages(client)
    const editSnapshot = beginMessengerEditRefresh(client, primaryChat.id)
    expect(
      finishMessengerEditRefresh(
        client,
        primaryChat.id,
        editSnapshot,
        canonical,
        canonical,
        canonical
      )
    ).toEqual(new Set([target.id]))

    client.setQueryData(["messages", primaryChat.id], canonical)
    await client.invalidateQueries({ queryKey: ["messages", primaryChat.id], refetchType: "none" })
    expect(
      classifyMessengerServerEdit(client, primaryChat.id, target.id, "accepted")
    ).toMatchObject({ kind: "confirmed" })

    const clearToken = commitClear(client)
    expect(finishClearRefresh(client, primaryChat.id, clearToken, makeMessagesPage([]))).toEqual({
      fetched: makeMessagesPage([]),
      cleared: true,
    })

    client.setQueryData(["messages", primaryChat.id], makeMessagesPage([]))
    await client.invalidateQueries({ queryKey: ["messages", primaryChat.id], refetchType: "none" })
    expect(getClearRefresh(client, primaryChat.id)).toBe(clearToken)
  })

  it("preserves pending operations in other chats when a clear refresh or confirmed edit retires on fetch success", async () => {
    const first = makeMessage()
    const otherMessage = makeMessage({
      id: "other-msg",
      chat_id: secondaryChat.id,
      content: "other canonical",
    })
    const client = makeClientWithMessages([first])
    client.setQueryData(["messages", secondaryChat.id], makeMessagesPage([otherMessage]))

    const otherPendingEdit = beginMessengerOperation(client, accountId, secondaryChat.id, {
      kind: "edit",
      messageId: otherMessage.id,
      content: "other pending",
    })

    await acceptEdit(client, first.id, "first accepted")
    const canonical = canonicalMessages(client)
    const snapshot = beginMessengerEditRefresh(client, primaryChat.id)
    expect(
      finishMessengerEditRefresh(client, primaryChat.id, snapshot, canonical, canonical, canonical)
    ).toEqual(new Set([first.id]))

    await client.fetchQuery({
      queryKey: ["messages", primaryChat.id],
      queryFn: async () => canonical,
    })
    expect(
      projectMessengerMessages(
        client,
        accountId,
        secondaryChat.id,
        canonicalMessages(client, secondaryChat.id)
      )?.items[0]?.content
    ).toBe("other pending")

    const clearToken = commitClear(client)
    expect(finishClearRefresh(client, primaryChat.id, clearToken, makeMessagesPage([]))).toEqual({
      fetched: makeMessagesPage([]),
      cleared: true,
    })
    await client.fetchQuery({
      queryKey: ["messages", primaryChat.id],
      queryFn: async () => makeMessagesPage([]),
    })

    expect(
      projectMessengerMessages(
        client,
        accountId,
        secondaryChat.id,
        canonicalMessages(client, secondaryChat.id)
      )?.items[0]?.content
    ).toBe("other pending")
    expect(finishMessengerOperation(client, otherPendingEdit, false)).toBe(true)
  })

  it("retires confirmed edits after an authoritative refresh", async () => {
    const target = makeMessage({ edited_at: "2026-10-22T12:00:01.000Z" })
    const client = makeClientWithMessages([target])
    await acceptEdit(client, target.id, "accepted")
    const canonical = canonicalMessages(client)

    const hook = subscribeMessagesHook(client, canonical, primaryChat.id)
    expect(hook.result.current?.items[0]?.edited_at).toBe("2026-10-22T12:05:00.000Z")

    await act(async () => {
      await client.fetchQuery({
        queryKey: ["messages", primaryChat.id],
        queryFn: async () => canonical,
      })
    })
    expect(hook.result.current?.items[0]?.edited_at).toBe("2026-10-22T12:05:00.000Z")

    const snapshot = beginMessengerEditRefresh(client, primaryChat.id)
    expect(
      finishMessengerEditRefresh(client, primaryChat.id, snapshot, canonical, canonical, canonical)
    ).toEqual(new Set([target.id]))

    await act(async () => {
      await client.fetchQuery({
        queryKey: ["messages", primaryChat.id],
        queryFn: async () => canonical,
      })
    })
    expect(hook.result.current?.items[0]?.edited_at).toBe("2026-10-22T12:00:01.000Z")
    expect(classifyMessengerServerEdit(client, primaryChat.id, target.id, "accepted")).toEqual({
      kind: "normal",
    })
    // Nothing is left to project, so the canonical data is served as it is.
    expect(projectMessengerMessages(client, accountId, primaryChat.id, canonical)).toBe(canonical)
    hook.unmount()
  })

  it("does not republish projections when a successful fetch retires nothing", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    await acceptEdit(client, target.id, "accepted")
    const canonical = canonicalMessages(client)
    const hook = subscribeMessagesHook(client, canonical, primaryChat.id)
    const before = hook.result.current
    expect(before?.items[0]?.edited_at).toBe("2026-10-22T12:05:00.000Z")

    await act(async () => {
      await client.fetchQuery({
        queryKey: ["messages", primaryChat.id],
        queryFn: async () => canonical,
      })
    })

    expect(hook.result.current).toBe(before)
    hook.unmount()
  })

  it("retains unrelated pending entries when unrelated or primary queries are removed", async () => {
    const target = makeMessage()
    const otherMessage = makeMessage({
      id: "other-msg",
      chat_id: secondaryChat.id,
      content: "other canonical",
    })
    const client = makeClientWithMessages([target])
    client.setQueryData(["messages", secondaryChat.id], makeMessagesPage([otherMessage]))
    client.setQueryData(["unrelated"], { ok: true })

    await acceptEdit(client, target.id, "accepted")
    const canonical = canonicalMessages(client)
    const editSnapshot = beginMessengerEditRefresh(client, primaryChat.id)
    expect(
      finishMessengerEditRefresh(
        client,
        primaryChat.id,
        editSnapshot,
        canonical,
        canonical,
        canonical
      )
    ).toEqual(new Set([target.id]))

    const clearToken = commitClear(client)
    expect(finishClearRefresh(client, primaryChat.id, clearToken, makeMessagesPage([]))).toEqual({
      fetched: makeMessagesPage([]),
      cleared: true,
    })

    const pendingOtherEdit = beginMessengerOperation(client, accountId, secondaryChat.id, {
      kind: "edit",
      messageId: otherMessage.id,
      content: "still pending",
    })

    client.removeQueries({ queryKey: ["unrelated"], exact: true })
    expect(
      projectMessengerMessages(
        client,
        accountId,
        secondaryChat.id,
        canonicalMessages(client, secondaryChat.id)
      )?.items[0]?.content
    ).toBe("still pending")

    client.removeQueries({ queryKey: ["messages", primaryChat.id], exact: true })
    expect(finishMessengerOperation(client, pendingOtherEdit, false)).toBe(true)
  })

  it("deletes a removed message query's operation queue so queued operations reject immediately instead of waiting on prior actions", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    client.setQueryData(["chats"], makeChatsPage([primaryChat]))
    const gate = makeGate()
    let firstPending: Promise<void> | undefined
    let secondPending: Promise<string> | undefined

    try {
      const editToken = beginMessengerOperation(client, accountId, primaryChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "in flight",
      })
      firstPending = runMessengerOperation(client, editToken, () => gate.promise)
      await vi.advanceTimersByTimeAsync(0)

      const clearToken = beginMessengerOperation(client, accountId, primaryChat.id, {
        kind: "clear",
        refreshChats: async () => makeChatsPage([]),
      })
      client.removeQueries({ queryKey: ["messages", primaryChat.id], exact: true })

      const clearAction = vi.fn(async () => "should-not-run")
      let settledError: unknown = null
      secondPending = runMessengerOperation(client, clearToken, clearAction)
      void secondPending.catch((error: unknown) => {
        settledError = error
      })
      await vi.advanceTimersByTimeAsync(0)

      expect(settledError).toBeInstanceOf(CancelledError)
      expect(clearAction).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await Promise.allSettled([
        ...(firstPending ? [firstPending] : []),
        ...(secondPending ? [secondPending] : []),
      ])
    }
  })
})

describe("query ownership boundaries and scoping", () => {
  it("matches only the exact chats list query key and ignores a chat detail query", () => {
    const client = makeClient()
    client.setQueryData(["chats", primaryChat.id], primaryChat)
    const refreshChats = vi.fn(async () => makeChatsPage([]))

    const token = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "clear",
      refreshChats,
    })

    expect(finishMessengerOperation(client, token, true)).toBe(false)
    expect(refreshChats).not.toHaveBeenCalled()
  })

  it("does not claim message or chat ownership when no matching query existed at operation start", () => {
    const target = makeMessage()
    const client = makeClient()

    const reactionToken = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, makeMessagesPage([target]))
        ?.items[0]?.reactions
    ).toEqual([])
    expect(finishMessengerOperation(client, reactionToken, true)).toBe(false)

    const deleteChatToken = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "deleteChat",
    })
    const chatsHook = renderHook(
      () => useProjectedMessengerChats(makeChatsPage([primaryChat]), accountId),
      { wrapper: makeProviderWrapper(client) }
    )
    expect(chatsHook.result.current?.items).toEqual([primaryChat])
    chatsHook.unmount()
    expect(finishMessengerOperation(client, deleteChatToken, true)).toBe(false)
  })

  it("retains chat-only clear and deleteChat operations across unrelated query removals", () => {
    const clearClient = makeClient()
    clearClient.setQueryData(["chats"], makeChatsPage([primaryChat]))
    clearClient.setQueryData(["unrelated"], { value: 1 })
    const clearToken = beginMessengerOperation(clearClient, accountId, primaryChat.id, {
      kind: "clear",
      refreshChats: async () => makeChatsPage([{ ...primaryChat, unread_count: 0 }]),
    })
    clearClient.removeQueries({ queryKey: ["unrelated"], exact: true })
    expect(finishMessengerOperation(clearClient, clearToken, true)).toBe(true)
    expect(clearClient.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.unread_count).toBe(0)

    const deleteClient = makeClient()
    deleteClient.setQueryData(["chats"], makeChatsPage([primaryChat, secondaryChat]))
    deleteClient.setQueryData(["unrelated"], { value: 1 })
    const deleteToken = beginMessengerOperation(deleteClient, accountId, primaryChat.id, {
      kind: "deleteChat",
    })
    deleteClient.removeQueries({ queryKey: ["unrelated"], exact: true })
    expect(finishMessengerOperation(deleteClient, deleteToken, true)).toBe(true)
    expect(
      deleteClient.getQueryData<ChatsListResponse>(["chats"])?.items.map((item) => item.id)
    ).toEqual([secondaryChat.id])
  })

  it("drops a chat-only clear operation when the chats query is removed so later edits do not stay blocked", () => {
    const client = makeClient()
    client.setQueryData(["chats"], makeChatsPage([primaryChat]))

    beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "clear",
      refreshChats: async () => makeChatsPage([]),
    })
    client.removeQueries({ queryKey: ["chats"], exact: true })

    const target = makeMessage()
    client.setQueryData(["messages", primaryChat.id], makeMessagesPage([target]))
    const editToken = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "unblocked edit",
    })

    expect(finishMessengerOperation(client, editToken, true)).toBe(true)
    expect(canonicalMessages(client).items[0]?.content).toBe("unblocked edit")
  })
})

describe("reactions, clear projections, chat projections, and isolation", () => {
  it("appends a new emoji reaction without mutating existing unrelated emoji reactions", () => {
    const target = makeMessage({
      reactions: [{ emoji: "❤️", count: 2, reacted_by_me: false }],
    })
    const client = makeClientWithMessages([target])

    const token = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })

    const projected = projectMessengerMessages(
      client,
      accountId,
      primaryChat.id,
      canonicalMessages(client)
    )
    expect(projected?.items[0]?.reactions).toEqual([
      { emoji: "❤️", count: 2, reacted_by_me: false },
      { emoji: "👍", count: 1, reacted_by_me: true },
    ])
    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })

  it("applies own reaction frames to the exact message and emoji for both added and removed actions", () => {
    const first = makeMessage({
      id: "first-msg",
      reactions: [{ emoji: "👍", count: 1, reacted_by_me: true }],
    })
    const second = makeMessage({
      id: "second-msg",
      reactions: [{ emoji: "❤️", count: 1, reacted_by_me: true }],
    })
    const initial = makeMessagesPage([first, second])

    const addedToSecond = applyOwnReactionFrame(initial, {
      message_id: second.id,
      emoji: "👍",
      action: "added",
    })
    expect(addedToSecond?.items[0]).toBe(first)
    expect(addedToSecond?.items[1]?.reactions).toEqual([
      { emoji: "❤️", count: 1, reacted_by_me: true },
      { emoji: "👍", count: 1, reacted_by_me: true },
    ])

    const withTwoThumbs = makeMessagesPage([
      makeMessage({
        id: "third-msg",
        reactions: [{ emoji: "👍", count: 2, reacted_by_me: true }],
      }),
    ])
    const decremented = applyOwnReactionFrame(withTwoThumbs, {
      message_id: "third-msg",
      emoji: "👍",
      action: "removed",
    })
    expect(decremented?.items[0]?.reactions).toEqual([
      { emoji: "👍", count: 1, reacted_by_me: false },
    ])

    const removedLast = applyOwnReactionFrame(initial, {
      message_id: first.id,
      emoji: "👍",
      action: "removed",
    })
    expect(removedLast?.items[0]?.reactions).toEqual([])
    expect(
      applyOwnReactionFrame(decremented, {
        message_id: "third-msg",
        emoji: "👍",
        action: "removed",
      })
    ).toBe(decremented)
  })

  it("adds an own reaction to a message without reactions and leaves unknown messages alone", () => {
    const bare = makeMessage({ id: "bare-msg", reactions: undefined })
    const data = makeMessagesPage([bare])

    expect(
      applyOwnReactionFrame(data, { message_id: bare.id, emoji: "👍", action: "added" })?.items[0]
        ?.reactions
    ).toEqual([{ emoji: "👍", count: 1, reacted_by_me: true }])
    expect(
      applyOwnReactionFrame(data, { message_id: "missing-msg", emoji: "👍", action: "added" })
    ).toBe(data)
    expect(
      applyOwnReactionFrame(data, { message_id: bare.id, emoji: "👍", action: "removed" })
    ).toBe(data)
  })

  it("resets pagination flags when projecting a cleared message list", () => {
    const target = makeMessage()
    const client = makeClient()
    const paginated = makeMessagesPage([target], { has_more: true, next_cursor: "cursor-1" })
    client.setQueryData(["messages", primaryChat.id], paginated)

    const token = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "clear",
      refreshChats: async () => makeChatsPage([]),
    })

    const projected = projectMessengerMessages(client, accountId, primaryChat.id, paginated)
    expect(projected).toEqual({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })

  it("projects and commits deleteChat for only the targeted chat", () => {
    const client = makeClient()
    const chats = makeChatsPage([primaryChat, secondaryChat])
    client.setQueryData(["chats"], chats)

    const token = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "deleteChat",
    })
    const hook = renderHook(() => useProjectedMessengerChats(chats, accountId), {
      wrapper: makeProviderWrapper(client),
    })
    expect(hook.result.current?.items).toEqual([secondaryChat])
    hook.unmount()

    expect(finishMessengerOperation(client, token, true)).toBe(true)
    expect(client.getQueryData<ChatsListResponse>(["chats"])?.items).toEqual([secondaryChat])
  })

  it("projects clear onto only the cleared chat, hiding cleared last_message while preserving a newer last_message", () => {
    const older = makeMessage({ id: "older-preview", created_at: "2026-10-22T12:00:00.000Z" })
    const newer = makeMessage({ id: "newer-preview", created_at: "2026-10-22T12:06:00.000Z" })
    const otherPreview = makeMessage({
      id: "other-preview",
      chat_id: secondaryChat.id,
      created_at: "2026-10-22T11:59:00.000Z",
    })
    const chatOne: Chat = { ...primaryChat, unread_count: 5, last_message: older }
    const chatTwo: Chat = { ...secondaryChat, unread_count: 7, last_message: otherPreview }
    const initialChats = makeChatsPage([chatOne, chatTwo])

    const client = makeClient()
    client.setQueryData(["chats"], initialChats)

    const token = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "clear",
      refreshChats: async () => makeChatsPage([{ ...chatOne, unread_count: 0 }, chatTwo]),
    })

    const clearedHook = renderHook(() => useProjectedMessengerChats(initialChats, accountId), {
      wrapper: makeProviderWrapper(client),
    })
    expect(clearedHook.result.current?.items[0]).toMatchObject({
      id: primaryChat.id,
      unread_count: 0,
      last_message: undefined,
    })
    expect(clearedHook.result.current?.items[1]).toBe(chatTwo)
    clearedHook.unmount()

    const withNewerPreview = makeChatsPage([{ ...chatOne, last_message: newer }, chatTwo])
    const newerHook = renderHook(() => useProjectedMessengerChats(withNewerPreview, accountId), {
      wrapper: makeProviderWrapper(client),
    })
    expect(newerHook.result.current?.items[0]).toMatchObject({
      id: primaryChat.id,
      unread_count: 0,
      last_message: newer,
    })
    expect(newerHook.result.current?.items[1]).toBe(chatTwo)
    newerHook.unmount()

    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })

  it("isolates clear masking, confirmed edit timestamps, and pending operations by account, chat, content, and edited_at", async () => {
    const target = makeMessage({
      id: "target-msg",
      content: "canonical",
      created_at: "2026-10-22T12:02:00.000Z",
      edited_at: "2026-10-22T12:00:01.000Z",
    })
    const otherChatOlder = makeMessage({
      id: "other-chat-older",
      chat_id: secondaryChat.id,
      content: "other chat content",
      created_at: "2026-10-22T11:50:00.000Z",
    })
    const client = makeClientWithMessages([target])
    client.setQueryData(["messages", secondaryChat.id], makeMessagesPage([otherChatOlder]))

    // Pending operation isolation by accountId
    const pendingEdit = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "account-a pending",
    })
    expect(
      projectMessengerMessages(client, otherAccountId, primaryChat.id, canonicalMessages(client))
        ?.items[0]?.content
    ).toBe("canonical")
    expect(finishMessengerOperation(client, pendingEdit, false)).toBe(true)

    // Pending operation isolation by chatId
    const pendingClear = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "clear",
      refreshChats: async () => makeChatsPage([]),
    })
    expect(
      projectMessengerMessages(
        client,
        accountId,
        secondaryChat.id,
        canonicalMessages(client, secondaryChat.id)
      )?.items
    ).toEqual([otherChatOlder])
    expect(finishMessengerOperation(client, pendingClear, false)).toBe(true)

    // Confirmed edit isolation by accountId, content, and serverEditedAt
    await acceptEdit(client, target.id, "accepted")
    const confirmed = canonicalMessages(client)
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, confirmed)?.items[0]?.edited_at
    ).toBe("2026-10-22T12:05:00.000Z")
    expect(
      projectMessengerMessages(client, otherAccountId, primaryChat.id, confirmed)?.items[0]
        ?.edited_at
    ).toBe("2026-10-22T12:00:01.000Z")

    const differentContent = makeMessagesPage([
      { ...confirmed.items[0]!, content: "peer content", edited_at: "2026-10-22T12:00:01.000Z" },
    ])
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, differentContent)?.items[0]
        ?.edited_at
    ).toBe("2026-10-22T12:00:01.000Z")

    const differentTimestamp = makeMessagesPage([
      { ...confirmed.items[0]!, content: "accepted", edited_at: "2026-10-22T12:03:00.000Z" },
    ])
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, differentTimestamp)?.items[0]
        ?.edited_at
    ).toBe("2026-10-22T12:03:00.000Z")

    // Clear refresh isolation by accountId
    commitClear(client, primaryChat.id, accountId)
    const stalePage = makeMessagesPage([target])
    expect(projectMessengerMessages(client, accountId, primaryChat.id, stalePage)?.items).toEqual(
      []
    )
    expect(
      projectMessengerMessages(client, otherAccountId, primaryChat.id, stalePage)?.items
    ).toEqual([target])
  })
})

describe("projection updates that change nothing", () => {
  it("does not republish projections when an edit of an unknown message is refused", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    await acceptEdit(client, target.id, "accepted")
    const hook = subscribeMessagesHook(client, canonicalMessages(client), primaryChat.id)
    const before = hook.result.current

    const token = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "edit",
      messageId: "missing-msg",
      content: "never applied",
    })

    expect(token).toBeUndefined()
    expect(hook.result.current).toBe(before)
    hook.unmount()
  })

  it("does not republish projections for a server edit that matches no pending edit", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    await acceptEdit(client, target.id, "accepted")
    const hook = subscribeMessagesHook(client, canonicalMessages(client), primaryChat.id)
    const before = hook.result.current

    noteMessengerServerEdit(client, primaryChat.id, "another-msg", {
      content: "peer edit",
      edited_at: "2026-10-22T12:01:00.000Z",
    })

    expect(hook.result.current).toBe(before)
    hook.unmount()
  })

  it("answers a clear refresh without a token as not cleared", () => {
    const client = makeClientWithMessages([makeMessage()])
    const fetched = makeMessagesPage([makeMessage()])
    commitClear(client)

    expect(finishClearRefresh(client, primaryChat.id, undefined, fetched)).toEqual({
      fetched,
      cleared: false,
    })
  })

  it("writes nothing to a deleted chat's messages cache before removing it", () => {
    const client = makeClientWithMessages([makeMessage()])
    client.setQueryData(["chats"], makeChatsPage([primaryChat]))
    const messageEvents: string[] = []
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === "messages") messageEvents.push(event.type)
    })

    const token = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "deleteChat",
    })
    expect(finishMessengerOperation(client, token, true)).toBe(true)
    unsubscribe()

    expect(messageEvents).toEqual(["removed"])
  })
})

describe("clearing a chat whose messages were not loaded yet", () => {
  it("hides every message up to the chat's last message once they load", () => {
    const at = (second: number) => `2026-10-22T12:00:0${String(second)}.000Z`
    const older = makeMessage({ id: "aaaa-1", created_at: at(1) })
    const middle = makeMessage({ id: "aaaa-2", created_at: at(2) })
    const last = makeMessage({ id: "aaaa-3", created_at: at(3) })
    const newer = makeMessage({ id: "aaaa-4", created_at: at(4) })
    const client = makeClient()
    client.setQueryData(["chats"], makeChatsPage([{ ...primaryChat, last_message: last }]))
    client.getQueryCache().build(client, { queryKey: ["messages", primaryChat.id] })

    expect(commitClear(client)).toBeDefined()

    const loaded = makeMessagesPage([older, middle, last, newer])
    expect(
      projectMessengerMessages(client, accountId, primaryChat.id, loaded)?.items.map(({ id }) => id)
    ).toEqual([newer.id])
  })
})

describe("committing an edit beside other pending work on the same message", () => {
  it("keeps a pending reaction on the edited message", async () => {
    const target = makeMessage()
    const client = makeClientWithMessages([target])
    const edit = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "accepted",
    })
    const reaction = beginMessengerOperation(client, accountId, primaryChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    await runMessengerOperation(client, edit, async () => undefined)

    expect(finishMessengerOperation(client, edit, true)).toBe(true)

    const projected = projectMessengerMessages(
      client,
      accountId,
      primaryChat.id,
      canonicalMessages(client)
    )
    expect(projected?.items[0]?.content).toBe("accepted")
    expect(projected?.items[0]?.reactions).toEqual([{ emoji: "👍", count: 1, reacted_by_me: true }])
    expect(finishMessengerOperation(client, reaction, false)).toBe(true)
  })
})
