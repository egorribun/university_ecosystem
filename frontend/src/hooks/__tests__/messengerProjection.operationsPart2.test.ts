// Behavioral tests for messenger projection account isolation, reconciliation, and serialization.
import { act, renderHook } from "@testing-library/react"
import { CancelledError, type QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, Message } from "@/api/chat"
import {
  buildChatsPage,
  buildMessagesPage,
  buildProjectionMessage,
  createDeferredGate,
  createProjectionQueryClient,
  createQueryClientWrapper,
  readCanonicalMessages,
} from "./messengerProjectionTestHelpers"
import {
  beginMessengerEditRefresh,
  beginMessengerOperation,
  classifyMessengerServerEdit,
  finishMessengerEditRefresh,
  finishMessengerOperation,
  noteMessengerServerEdit,
  projectMessengerMessages,
  runMessengerOperation,
  useProjectedMessengerChats,
  useProjectedMessengerMessages,
} from "@/hooks/messengerProjection"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"

const generationKey = "ecosystem.session.generation.v1"
const accountA = "11111111-1111-4111-8111-111111111111"
const accountB = "22222222-2222-4222-8222-222222222222"

const baseChat: Chat = {
  id: "33333333-3333-4333-8333-333333333333",
  participants: [],
  unread_count: 10,
  created_at: "2026-10-22T12:00:00.000Z",
  updated_at: "2026-10-22T12:00:00.000Z",
}

const otherChat: Chat = {
  id: "44444444-4444-4444-8444-444444444444",
  participants: [],
  unread_count: 1,
  created_at: "2026-10-22T12:00:00.000Z",
  updated_at: "2026-10-22T12:00:00.000Z",
}

let previousGeneration: string | null
let clients: QueryClient[]

const makeMessage = (overrides: Partial<Message> = {}): Message =>
  buildProjectionMessage(
    { id: "55555555-5555-4555-8555-555555555555", chatId: baseChat.id, senderId: accountA },
    overrides
  )

const messagesPage = buildMessagesPage
const chatsPage = buildChatsPage

function createClient(items?: Message[], chatId = baseChat.id) {
  const client = createProjectionQueryClient(clients)
  if (items !== undefined) {
    client.setQueryData(["messages", chatId], messagesPage(items))
  }
  return client
}

const canonicalMessages = (client: QueryClient, chatId = baseChat.id) =>
  readCanonicalMessages(client, chatId)

const createWrapper = createQueryClientWrapper
const createGate = createDeferredGate

async function acceptEdit(
  client: QueryClient,
  messageId: string,
  content: string,
  chatId = baseChat.id
) {
  const token = beginMessengerOperation(client, accountA, chatId, {
    kind: "edit",
    messageId,
    content,
  })
  expect(token).toBeDefined()
  await runMessengerOperation(client, token, async () => undefined)
  expect(finishMessengerOperation(client, token, true)).toBe(true)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-10-22T12:00:00.000Z"))
  clients = []
  previousGeneration = localStorage.getItem(generationKey)
  localStorage.setItem(generationKey, JSON.stringify({ nonce: "part2-owner", hash: null }))
  acceptBrowserSessionGeneration()
})

afterEach(async () => {
  invalidateSessionEpoch()
  clients.forEach((client) => client.clear())
  await vi.advanceTimersByTimeAsync(0)
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (previousGeneration === null) localStorage.removeItem(generationKey)
  else localStorage.setItem(generationKey, previousGeneration)
  acceptBrowserSessionGeneration()
})

describe("account isolation in chat projection and operation admission", () => {
  it("isolates pending chat operations by account in useProjectedMessengerChats", () => {
    const client = createClient()
    const initialChats = chatsPage([baseChat, otherChat])
    client.setQueryData(["chats"], initialChats)
    const token = beginMessengerOperation(client, accountA, baseChat.id, { kind: "deleteChat" })
    expect(token).toBeDefined()

    const wrapper = createWrapper(client)
    const { result: ownerView, unmount: unmountOwner } = renderHook(
      () => useProjectedMessengerChats(initialChats, accountA),
      { wrapper }
    )
    const { result: otherAccountView, unmount: unmountOther } = renderHook(
      () => useProjectedMessengerChats(initialChats, accountB),
      { wrapper }
    )

    expect(ownerView.current?.items.map((item) => item.id)).toEqual([otherChat.id])
    expect(otherAccountView.current?.items.map((item) => item.id)).toEqual([
      baseChat.id,
      otherChat.id,
    ])

    unmountOwner()
    unmountOther()
    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })

  it("drops another account's pending operation when beginning a new operation", () => {
    const target = makeMessage()
    const client = createClient([target])
    const opA = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "account A draft",
    })
    expect(opA).toBeDefined()

    const opB = beginMessengerOperation(client, accountB, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    expect(opB).toBeDefined()

    expect(
      projectMessengerMessages(client, accountA, baseChat.id, canonicalMessages(client))?.items[0]
        ?.content
    ).toBe("canonical")
    expect(finishMessengerOperation(client, opA, true)).toBe(false)
    expect(canonicalMessages(client).items[0]?.content).toBe("canonical")
    expect(finishMessengerOperation(client, opB, false)).toBe(true)
  })

  it("prunes another account's active operation when a new edit target is missing", () => {
    const target = makeMessage()
    const client = createClient([target])
    const opA = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "account A draft",
    })
    expect(opA).toBeDefined()

    const missing = beginMessengerOperation(client, accountB, baseChat.id, {
      kind: "edit",
      messageId: "missing-message",
      content: "ignored",
    })

    expect(missing).toBeUndefined()
    expect(
      projectMessengerMessages(client, accountA, baseChat.id, canonicalMessages(client))?.items[0]
        ?.content
    ).toBe("canonical")
    expect(finishMessengerOperation(client, opA, false)).toBe(false)
  })

  it("keeps the memoized projection stable when a missing-target edit prunes nothing", () => {
    const target = makeMessage()
    const client = createClient([target])
    const opA = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "pending draft",
    })
    expect(opA).toBeDefined()

    const canonical = canonicalMessages(client)
    const { result, unmount } = renderHook(
      () => useProjectedMessengerMessages(canonical, accountA, baseChat.id),
      { wrapper: createWrapper(client) }
    )
    const initialProjection = result.current
    expect(initialProjection?.items[0]?.content).toBe("pending draft")

    act(() => {
      const missing = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "edit",
        messageId: "missing-message",
        content: "ignored",
      })
      expect(missing).toBeUndefined()
    })

    expect(result.current).toBe(initialProjection)
    unmount()
    expect(finishMessengerOperation(client, opA, false)).toBe(true)
  })
})

describe("clear cutoff and unread calculation", () => {
  it("reads unread count and last message from the matching chat entry", () => {
    const otherPreview = makeMessage({
      id: "other-preview",
      chat_id: otherChat.id,
      created_at: "2026-10-22T12:10:00.000Z",
    })
    const targetPreview = makeMessage({
      id: "target-preview",
      chat_id: baseChat.id,
      created_at: "2026-10-22T12:02:00.000Z",
    })
    const afterTarget = makeMessage({
      id: "after-target",
      chat_id: baseChat.id,
      created_at: "2026-10-22T12:05:00.000Z",
    })
    const client = createClient([])
    const list = chatsPage([
      { ...otherChat, unread_count: 1, last_message: otherPreview },
      { ...baseChat, unread_count: 10, last_message: targetPreview },
    ])
    client.setQueryData(["chats"], list)

    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => list,
    })
    expect(token).toBeDefined()

    const { result, unmount } = renderHook(() => useProjectedMessengerChats(list, accountA), {
      wrapper: createWrapper(client),
    })
    expect(result.current?.items.find((item) => item.id === baseChat.id)?.unread_count).toBe(0)
    expect(
      projectMessengerMessages(
        client,
        accountA,
        baseChat.id,
        messagesPage([targetPreview, afterTarget])
      )?.items.map((item) => item.id)
    ).toEqual([afterTarget.id])

    unmount()
    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })

  it("falls back to the chat detail cache when the chat list lacks the cleared chat", () => {
    const older = makeMessage({ id: "older", created_at: "2026-10-22T12:00:00.000Z" })
    const detailPreview = makeMessage({
      id: "detail-preview",
      created_at: "2026-10-22T12:02:00.000Z",
    })
    const newer = makeMessage({ id: "newer", created_at: "2026-10-22T12:05:00.000Z" })
    const client = createClient([])
    client.setQueryData<Chat>(["chats", baseChat.id], {
      ...baseChat,
      last_message: detailPreview,
    })

    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([]),
    })
    expect(token).toBeDefined()

    const projected = projectMessengerMessages(
      client,
      accountA,
      baseChat.id,
      messagesPage([older, detailPreview, newer])
    )
    expect(projected?.items.map((item) => item.id)).toEqual([newer.id])
    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })

  it.each(["ascending", "descending"] as const)(
    "chooses the newest message as the clear cutoff for %s page order",
    (order) => {
      const older = makeMessage({ id: "older", created_at: "2026-10-22T12:00:00.000Z" })
      const between = makeMessage({ id: "between", created_at: "2026-10-22T12:02:00.000Z" })
      const newer = makeMessage({ id: "newer", created_at: "2026-10-22T12:05:00.000Z" })
      const after = makeMessage({ id: "after", created_at: "2026-10-22T12:06:00.000Z" })
      const client = createClient(order === "ascending" ? [older, newer] : [newer, older])

      const token = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "clear",
        refreshChats: async () => chatsPage([]),
      })
      expect(token).toBeDefined()

      const projected = projectMessengerMessages(
        client,
        accountA,
        baseChat.id,
        messagesPage([between, after])
      )
      expect(projected?.items.map((item) => item.id)).toEqual([after.id])
      expect(finishMessengerOperation(client, token, false)).toBe(true)
    }
  )

  it("retains a valid cutoff when a later page entry has an invalid timestamp", () => {
    const valid = makeMessage({ id: "valid", created_at: "2026-10-22T12:05:00.000Z" })
    const unordered = makeMessage({ id: "unordered", created_at: "not-a-timestamp" })
    const unseenBefore = makeMessage({
      id: "unseen-before",
      created_at: "2026-10-22T12:00:00.000Z",
    })
    const after = makeMessage({ id: "after", created_at: "2026-10-22T12:06:00.000Z" })
    const client = createClient([valid, unordered])

    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([]),
    })
    expect(token).toBeDefined()

    const projected = projectMessengerMessages(
      client,
      accountA,
      baseChat.id,
      messagesPage([unseenBefore, after])
    )
    expect(projected?.items.map((item) => item.id)).toEqual([after.id])
    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })
})

describe("server edit reconciliation and superseding", () => {
  it("rebases an unstarted edit to a newer server revision so it can still commit", () => {
    const target = makeMessage()
    const client = createClient([target])
    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "my edit",
    })
    expect(token).toBeDefined()

    const peerFields = { content: "peer edit", edited_at: "2026-10-22T12:05:00.000Z" }
    client.setQueryData(["messages", baseChat.id], messagesPage([{ ...target, ...peerFields }]))
    noteMessengerServerEdit(client, baseChat.id, target.id, peerFields)

    expect(finishMessengerOperation(client, token, true)).toBe(true)
    expect(canonicalMessages(client).items[0]?.content).toBe("my edit")
  })

  it.each(["different chat", "different message"] as const)(
    "ignores server edit notes targeting a %s",
    (scope) => {
      const sharedId = "shared-message-id"
      const target = makeMessage({ id: sharedId, chat_id: baseChat.id, content: "canonical" })
      const sibling = makeMessage({ id: "sibling-id", chat_id: baseChat.id, content: "sibling" })
      const client = createClient([target, sibling], baseChat.id)
      client.setQueryData(
        ["messages", otherChat.id],
        messagesPage([makeMessage({ id: sharedId, chat_id: otherChat.id, content: "canonical" })])
      )

      const token = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "edit",
        messageId: sharedId,
        content: "my edit",
      })
      expect(token).toBeDefined()

      noteMessengerServerEdit(
        client,
        scope === "different chat" ? otherChat.id : baseChat.id,
        scope === "different chat" ? sharedId : sibling.id,
        { content: "unrelated server edit", edited_at: "2026-10-22T12:05:00.000Z" }
      )

      expect(finishMessengerOperation(client, token, true)).toBe(true)
      expect(canonicalMessages(client, baseChat.id).items[0]?.content).toBe("my edit")
    }
  )

  it("keeps the memoized projection stable when a server edit note matches no operation", () => {
    const target = makeMessage()
    const client = createClient([target])
    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "pending edit",
    })
    expect(token).toBeDefined()

    const canonical = canonicalMessages(client)
    const { result, unmount } = renderHook(
      () => useProjectedMessengerMessages(canonical, accountA, baseChat.id),
      { wrapper: createWrapper(client) }
    )
    const initialProjection = result.current

    act(() => {
      noteMessengerServerEdit(client, baseChat.id, "unrelated-message", {
        content: "server edit",
        edited_at: "2026-10-22T12:05:00.000Z",
      })
    })

    expect(result.current).toBe(initialProjection)
    unmount()
    expect(finishMessengerOperation(client, token, false)).toBe(true)
  })

  it.each(["mismatched content", "mismatched edited_at", "exact match"] as const)(
    "handles confirmedBefore rebasing for a started edit with %s",
    async (variant) => {
      const target = makeMessage({
        content: "v1",
        edited_at: "2026-10-22T12:00:01.000Z",
      })
      const client = createClient([target])
      const token = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "v2",
      })
      expect(token).toBeDefined()

      const gate = createGate()
      const pending = runMessengerOperation(client, token, () => gate.promise)
      try {
        await vi.advanceTimersByTimeAsync(0)
        const serverFields = {
          content: "v1-server",
          edited_at: "2026-10-22T12:05:00.000Z",
        }
        client.setQueryData(
          ["messages", baseChat.id],
          messagesPage([{ ...target, ...serverFields }])
        )
        const confirmedBefore =
          variant === "mismatched content"
            ? { content: "wrong-content", edited_at: target.edited_at }
            : variant === "mismatched edited_at"
              ? { content: target.content, edited_at: "2026-10-22T12:00:59.000Z" }
              : { content: target.content, edited_at: target.edited_at }

        noteMessengerServerEdit(client, baseChat.id, target.id, serverFields, confirmedBefore)

        gate.resolve()
        await pending
        expect(finishMessengerOperation(client, token, true)).toBe(true)
        expect(canonicalMessages(client).items[0]?.content).toBe(
          variant === "exact match" ? "v2" : "v1-server"
        )
      } finally {
        gate.resolve()
        await Promise.allSettled([pending])
      }
    }
  )

  it("supersedes a started edit only when server content matches and stays idempotent", async () => {
    const target = makeMessage({
      content: "v1",
      edited_at: "2026-10-22T12:00:01.000Z",
    })
    const client = createClient([target])
    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "desired text",
    })
    expect(token).toBeDefined()

    const gate = createGate()
    const pending = runMessengerOperation(client, token, () => gate.promise)
    try {
      await vi.advanceTimersByTimeAsync(0)

      const differentServer = {
        content: "different peer text",
        edited_at: "2026-10-22T12:04:00.000Z",
      }
      client.setQueryData(
        ["messages", baseChat.id],
        messagesPage([{ ...target, ...differentServer }])
      )
      noteMessengerServerEdit(client, baseChat.id, target.id, differentServer)

      expect(
        projectMessengerMessages(client, accountA, baseChat.id, canonicalMessages(client))?.items[0]
      ).toMatchObject({
        content: "desired text",
        edited_at: "2026-10-22T12:00:00.000Z",
      })

      const matchingServer = {
        content: "desired text",
        edited_at: "2026-10-22T12:09:00.000Z",
      }
      const matchingPage = messagesPage([{ ...target, ...matchingServer }])
      client.setQueryData(["messages", baseChat.id], matchingPage)
      noteMessengerServerEdit(client, baseChat.id, target.id, matchingServer)

      const { result, unmount } = renderHook(
        () => useProjectedMessengerMessages(matchingPage, accountA, baseChat.id),
        { wrapper: createWrapper(client) }
      )
      const supersededProjection = result.current
      expect(supersededProjection?.items[0]).toMatchObject({
        content: "desired text",
        edited_at: "2026-10-22T12:09:00.000Z",
      })

      act(() => {
        noteMessengerServerEdit(client, baseChat.id, target.id, matchingServer)
      })
      expect(result.current).toBe(supersededProjection)

      unmount()
      gate.resolve()
      await pending
      expect(finishMessengerOperation(client, token, true)).toBe(true)
    } finally {
      gate.resolve()
      await Promise.allSettled([pending])
    }
  })

  it("preserves unrelated pending operations when retiring a stale confirmed edit receipt", async () => {
    const first = makeMessage({ id: "first", content: "first canonical" })
    const second = makeMessage({ id: "second", content: "second canonical" })
    const client = createClient([first, second])
    await acceptEdit(client, first.id, "first accepted")

    const pendingSecond = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: second.id,
      content: "second pending",
    })
    expect(pendingSecond).toBeDefined()

    client.setQueryData(
      ["messages", baseChat.id],
      messagesPage([{ ...canonicalMessages(client).items[0]!, content: "peer overwrite" }, second])
    )
    expect(classifyMessengerServerEdit(client, baseChat.id, first.id, "first accepted")).toEqual({
      kind: "normal",
    })

    expect(
      projectMessengerMessages(client, accountA, baseChat.id, canonicalMessages(client))?.items[1]
        ?.content
    ).toBe("second pending")
    expect(finishMessengerOperation(client, pendingSecond, true)).toBe(true)
    expect(canonicalMessages(client).items[1]?.content).toBe("second pending")
  })
})

describe("authoritative edit refresh matching", () => {
  it("matches the confirmed message by id across request, live, and fetched snapshots", async () => {
    const other = makeMessage({ id: "other", content: "unrelated" })
    const target = makeMessage({ id: "target", content: "canonical" })
    const client = createClient([other, target])
    await acceptEdit(client, target.id, "accepted")

    const snapshot = beginMessengerEditRefresh(client, baseChat.id)
    const current = canonicalMessages(client)

    expect(
      finishMessengerEditRefresh(
        client,
        baseChat.id,
        snapshot,
        messagesPage([other]),
        current,
        current
      )
    ).toEqual(new Set())
    expect(
      finishMessengerEditRefresh(client, baseChat.id, snapshot, current, current, current)
    ).toEqual(new Set([target.id]))
  })

  it.each(["before content", "before edited_at", "live content", "live edited_at"] as const)(
    "skips marking a receipt authoritative when only %s diverges",
    async (mismatch) => {
      const target = makeMessage({ content: "canonical", edited_at: "2026-10-22T12:00:01.000Z" })
      const client = createClient([target])
      await acceptEdit(client, target.id, "accepted")

      const snapshot = beginMessengerEditRefresh(client, baseChat.id)
      const confirmedItem = canonicalMessages(client).items[0]!
      const baseAtStart = { ...confirmedItem }
      const baseLive = { ...confirmedItem }

      if (mismatch === "before content") {
        baseAtStart.content = "earlier content"
      } else if (mismatch === "before edited_at") {
        baseAtStart.edited_at = "2026-10-22T12:00:00.000Z"
      } else if (mismatch === "live content") {
        baseAtStart.content = "peer content"
        baseLive.content = "peer content"
      } else {
        baseAtStart.edited_at = "2026-10-22T12:08:00.000Z"
        baseLive.edited_at = "2026-10-22T12:08:00.000Z"
      }

      expect(
        finishMessengerEditRefresh(
          client,
          baseChat.id,
          snapshot,
          messagesPage([confirmedItem]),
          messagesPage([baseAtStart]),
          messagesPage([baseLive])
        )
      ).toEqual(new Set())
    }
  )
})

describe("operation execution, cancellation, and queue cleanup", () => {
  it("rejects retired operations with a silent CancelledError", async () => {
    const target = makeMessage()
    const client = createClient([target])
    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "discarded",
    })
    expect(finishMessengerOperation(client, token, false)).toBe(true)

    const error = await runMessengerOperation(client, token, async () => "never").catch(
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(CancelledError)
    if (!(error instanceof CancelledError)) throw new Error("Expected CancelledError")
    expect(error.silent).toBe(true)
  })

  it("cancels a chat-list-owned operation silently when the chats query is removed before start", async () => {
    const client = createClient()
    client.setQueryData(["chats"], chatsPage([baseChat]))
    const token = beginMessengerOperation(client, accountA, baseChat.id, { kind: "deleteChat" })
    expect(token).toBeDefined()

    const action = vi.fn(async () => "never")
    const pending = runMessengerOperation(client, token, action)
    client.removeQueries({ queryKey: ["chats"], exact: true })

    const error = await pending.catch((caught: unknown) => caught)
    expect(action).not.toHaveBeenCalled()
    expect(error).toBeInstanceOf(CancelledError)
    if (!(error instanceof CancelledError)) throw new Error("Expected CancelledError")
    expect(error.silent).toBe(true)
  })

  it("runs a message-owned edit even if the chats query is removed before start", async () => {
    const target = makeMessage()
    const client = createClient([target])
    client.setQueryData(["chats"], chatsPage([baseChat]))
    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "still owned",
    })
    expect(token).toBeDefined()

    const pending = runMessengerOperation(client, token, async () => "ran")
    client.removeQueries({ queryKey: ["chats"], exact: true })

    await expect(pending).resolves.toBe("ran")
    expect(finishMessengerOperation(client, token, true)).toBe(true)
    expect(canonicalMessages(client).items[0]?.content).toBe("still owned")
  })

  it("marks only the started edit operation as started and snapshots only its target", async () => {
    const first = makeMessage({ id: "first", content: "first canonical" })
    const second = makeMessage({ id: "second", content: "second canonical" })
    const client = createClient([first, second])

    const editFirst = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: first.id,
      content: "first edit",
    })
    const editSecond = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: second.id,
      content: "second edit",
    })
    expect(editFirst).toBeDefined()
    expect(editSecond).toBeDefined()

    const gate = createGate()
    const pendingFirst = runMessengerOperation(client, editFirst, () => gate.promise)
    try {
      await vi.advanceTimersByTimeAsync(0)

      const peerFirst = { content: "peer first", edited_at: "2026-10-22T12:05:00.000Z" }
      client.setQueryData(
        ["messages", baseChat.id],
        messagesPage([{ ...first, ...peerFirst }, second])
      )
      noteMessengerServerEdit(client, baseChat.id, first.id, peerFirst)

      expect(finishMessengerOperation(client, editSecond, true)).toBe(true)
      expect(canonicalMessages(client).items[1]?.content).toBe("second edit")

      gate.resolve()
      await pendingFirst
      expect(finishMessengerOperation(client, editFirst, true)).toBe(true)
      expect(canonicalMessages(client).items[0]?.content).toBe("peer first")
    } finally {
      gate.resolve()
      await Promise.allSettled([pendingFirst])
    }
  })

  it("does not block a maintenance operation behind another account's in-flight operation", async () => {
    const target = makeMessage()
    const client = createClient([target])
    const opA = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    const gateA = createGate()
    const actionA = vi.fn(() => gateA.promise)
    const pendingA = runMessengerOperation(client, opA, actionA)
    let pendingB: Promise<string> | undefined
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(actionA).toHaveBeenCalledOnce()

      const opB = beginMessengerOperation(client, accountB, baseChat.id, {
        kind: "clear",
        refreshChats: async () => chatsPage([]),
      })
      const actionB = vi.fn(async () => "cleared-b")
      pendingB = runMessengerOperation(client, opB, actionB)
      await vi.advanceTimersByTimeAsync(0)

      expect(actionB).toHaveBeenCalledOnce()
      await expect(pendingB).resolves.toBe("cleared-b")
      expect(finishMessengerOperation(client, opB, false)).toBe(true)
    } finally {
      gateA.resolve()
      await Promise.allSettled([pendingA, ...(pendingB ? [pendingB] : [])])
    }
  })

  it("launches an unblocked operation on the first microtask turn", async () => {
    const target = makeMessage()
    const client = createClient([target])
    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    const action = vi.fn(async () => "immediate")
    const pending = runMessengerOperation(client, token, action)
    const invalidate = Promise.resolve().then(() => {
      invalidateSessionEpoch()
    })

    await expect(pending).resolves.toBe("immediate")
    await invalidate
    expect(action).toHaveBeenCalledOnce()
  })

  it("clears finished queue keys so a follow-up operation launches on the first microtask turn", async () => {
    const target = makeMessage()
    const client = createClient([target])

    const first = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    await expect(runMessengerOperation(client, first, async () => "first")).resolves.toBe("first")
    expect(finishMessengerOperation(client, first, true)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    const second = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "🔥",
      reacted: true,
    })
    const secondAction = vi.fn(async () => "second")
    const pendingSecond = runMessengerOperation(client, second, secondAction)
    const invalidate = Promise.resolve().then(() => {
      invalidateSessionEpoch()
    })

    await expect(pendingSecond).resolves.toBe("second")
    await invalidate
    expect(secondAction).toHaveBeenCalledOnce()
  })

  it("keeps a newer queued operation serialized when its predecessor completes", async () => {
    const target = makeMessage()
    const client = createClient([target])
    const op1 = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    const op2 = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "🔥",
      reacted: true,
    })
    const gate1 = createGate()
    const gate2 = createGate()
    const action1 = vi.fn(() => gate1.promise)
    const action2 = vi.fn(() => gate2.promise)
    const pending1 = runMessengerOperation(client, op1, action1)
    const pending2 = runMessengerOperation(client, op2, action2)
    let pending3: Promise<string> | undefined
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(action1).toHaveBeenCalledOnce()
      expect(action2).not.toHaveBeenCalled()

      gate1.resolve()
      await pending1
      await vi.advanceTimersByTimeAsync(0)
      expect(action2).toHaveBeenCalledOnce()

      const op3 = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "reaction",
        messageId: target.id,
        emoji: "🎉",
        reacted: true,
      })
      const action3 = vi.fn(async () => "third")
      pending3 = runMessengerOperation(client, op3, action3)
      await vi.advanceTimersByTimeAsync(0)
      expect(action3).not.toHaveBeenCalled()

      gate2.resolve()
      await pending2
      await expect(pending3).resolves.toBe("third")
      expect(action3).toHaveBeenCalledOnce()
    } finally {
      gate1.resolve()
      gate2.resolve()
      await Promise.allSettled([pending1, pending2, ...(pending3 ? [pending3] : [])])
    }
  })

  it("preserves the shared queue while a sibling message operation is still in flight", async () => {
    const first = makeMessage({ id: "first" })
    const second = makeMessage({ id: "second" })
    const client = createClient([first, second])
    const op1 = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: first.id,
      emoji: "👍",
      reacted: true,
    })
    const op2 = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: second.id,
      emoji: "🔥",
      reacted: true,
    })
    const gate1 = createGate()
    const gate2 = createGate()
    const action1 = vi.fn(() => gate1.promise)
    const action2 = vi.fn(() => gate2.promise)
    const pending1 = runMessengerOperation(client, op1, action1)
    const pending2 = runMessengerOperation(client, op2, action2)
    let pending3: Promise<string> | undefined
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(action1).toHaveBeenCalledOnce()
      expect(action2).toHaveBeenCalledOnce()

      gate1.resolve()
      await pending1
      await vi.advanceTimersByTimeAsync(0)

      const op3 = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "reaction",
        messageId: second.id,
        emoji: "🎉",
        reacted: true,
      })
      const action3 = vi.fn(async () => "third")
      pending3 = runMessengerOperation(client, op3, action3)
      await vi.advanceTimersByTimeAsync(0)
      expect(action3).not.toHaveBeenCalled()

      gate2.resolve()
      await pending2
      await expect(pending3).resolves.toBe("third")
      expect(action3).toHaveBeenCalledOnce()
    } finally {
      gate1.resolve()
      gate2.resolve()
      await Promise.allSettled([pending1, pending2, ...(pending3 ? [pending3] : [])])
    }
  })

  it("does not evict a replacement queue created after a cross-tab storage reset", async () => {
    const target = makeMessage()
    const client = createClient([target])
    const canonical = canonicalMessages(client)
    const { unmount } = renderHook(
      () => useProjectedMessengerMessages(canonical, accountA, baseChat.id),
      { wrapper: createWrapper(client) }
    )

    let op1: object | undefined
    act(() => {
      op1 = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "reaction",
        messageId: target.id,
        emoji: "👍",
        reacted: true,
      })
    })
    const gate1 = createGate()
    const gate2 = createGate()
    const action1 = vi.fn(() => gate1.promise)
    const pending1 = runMessengerOperation(client, op1, action1)
    let pending2: Promise<void> | undefined
    let pending3: Promise<string> | undefined
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(action1).toHaveBeenCalledOnce()

      act(() => {
        localStorage.setItem(
          generationKey,
          JSON.stringify({ nonce: "rotated-elsewhere", hash: null })
        )
        window.dispatchEvent(new StorageEvent("storage", { key: generationKey, newValue: "{}" }))
      })
      unmount()
      acceptBrowserSessionGeneration()

      const op2 = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "reaction",
        messageId: target.id,
        emoji: "🔥",
        reacted: true,
      })
      const action2 = vi.fn(() => gate2.promise)
      pending2 = runMessengerOperation(client, op2, action2)
      await vi.advanceTimersByTimeAsync(0)
      expect(action2).toHaveBeenCalledOnce()

      gate1.resolve()
      await pending1
      await vi.advanceTimersByTimeAsync(0)

      const op3 = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "reaction",
        messageId: target.id,
        emoji: "🎉",
        reacted: true,
      })
      const action3 = vi.fn(async () => "third")
      pending3 = runMessengerOperation(client, op3, action3)
      await vi.advanceTimersByTimeAsync(0)
      expect(action3).not.toHaveBeenCalled()

      gate2.resolve()
      await pending2
      await expect(pending3).resolves.toBe("third")
      expect(action3).toHaveBeenCalledOnce()
    } finally {
      gate1.resolve()
      gate2.resolve()
      await Promise.allSettled([
        pending1,
        ...(pending2 ? [pending2] : []),
        ...(pending3 ? [pending3] : []),
      ])
    }
  })
})
