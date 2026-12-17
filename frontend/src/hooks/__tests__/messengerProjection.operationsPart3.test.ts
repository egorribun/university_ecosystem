// Behavioral tests for messenger projection clear reconciliation, commit, and finish lifecycle.
import type { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, ChatsListResponse, Message } from "@/api/chat"
import {
  buildChatsPage,
  buildMessagesPage,
  buildProjectionMessage,
  createDeferredGate,
  createProjectionQueryClient,
  readCanonicalMessages,
} from "./messengerProjectionTestHelpers"
import {
  beginMessengerOperation,
  classifyMessengerServerEdit,
  finishMessengerOperation,
  getClearRefresh,
  noteMessengerServerEdit,
  projectMessengerMessages,
  runMessengerOperation,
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
  unread_count: 4,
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

const createGate = createDeferredGate

function createDeferredChats() {
  let resolve!: (value: ChatsListResponse) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<ChatsListResponse>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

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

async function startQuietPeriod() {
  const client = createClient()
  client.setQueryData(["chats"], chatsPage([baseChat]))
  const requests: ReturnType<typeof createDeferredChats>[] = []
  const refreshChats = vi.fn(() => {
    const request = createDeferredChats()
    requests.push(request)
    return request.promise
  })
  const token = beginMessengerOperation(client, accountA, baseChat.id, {
    kind: "clear",
    refreshChats,
  })
  expect(finishMessengerOperation(client, token, true)).toBe(true)

  for (let collision = 0; collision < 3; collision += 1) {
    expect(refreshChats).toHaveBeenCalledTimes(collision + 1)
    client.setQueryData(["chats"], chatsPage([{ ...baseChat, unread_count: collision + 1 }]))
    requests[collision]!.resolve(chatsPage([{ ...baseChat, unread_count: 0 }]))
    await vi.advanceTimersByTimeAsync(0)
  }

  expect(refreshChats).toHaveBeenCalledTimes(3)
  expect(vi.getTimerCount()).toBe(1)
  return { client, requests, refreshChats }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-10-22T12:00:00.000Z"))
  clients = []
  previousGeneration = localStorage.getItem(generationKey)
  localStorage.setItem(generationKey, JSON.stringify({ nonce: "part3-owner", hash: null }))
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

describe("quiet-period clear reconciliation and live metadata merging", () => {
  it("cancels the quiet-period timer immediately when chats ownership is lost", async () => {
    const { client, refreshChats } = await startQuietPeriod()

    client.removeQueries({ queryKey: ["chats"], exact: true })

    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(100)
    expect(refreshChats).toHaveBeenCalledTimes(3)
  })

  it("does not extend the quiet period on non-success chats cache updates", async () => {
    const { client, requests, refreshChats } = await startQuietPeriod()

    await vi.advanceTimersByTimeAsync(60)
    await client.invalidateQueries({ queryKey: ["chats"], refetchType: "none" })
    await vi.advanceTimersByTimeAsync(40)

    expect(refreshChats).toHaveBeenCalledTimes(4)
    requests[3]!.resolve(chatsPage([{ ...baseChat, unread_count: 0 }]))
    await vi.advanceTimersByTimeAsync(0)
  })

  it("merges live presence and read receipts per matching chat id without clobbering fallback values", async () => {
    const livePresence = {
      [accountA]: { active: true, last_seen_at: "2026-10-22T12:01:00.000Z" },
    }
    const fetchedPresence = {
      [accountB]: { active: false, last_seen_at: "2026-10-22T11:50:00.000Z" },
    }
    const liveReceipts = [{ user_id: accountA, last_read_at: "2026-10-22T12:01:00.000Z" }]
    const fetchedReceipts = [{ user_id: accountB, last_read_at: "2026-10-22T11:50:00.000Z" }]

    const client = createClient()
    client.setQueryData(
      ["chats"],
      chatsPage([
        {
          ...baseChat,
          presence: livePresence,
          read_receipts: liveReceipts,
        },
        {
          ...otherChat,
          presence: undefined,
          read_receipts: undefined,
        },
      ])
    )

    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () =>
        chatsPage([
          {
            ...otherChat,
            unread_count: 2,
            presence: fetchedPresence,
            read_receipts: fetchedReceipts,
          },
          {
            ...baseChat,
            unread_count: 0,
            presence: undefined,
            read_receipts: undefined,
          },
        ]),
    })
    expect(finishMessengerOperation(client, token, true)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    const merged = client.getQueryData<ChatsListResponse>(["chats"])
    expect(merged?.items).toHaveLength(2)
    expect(merged?.items[0]).toMatchObject({
      id: otherChat.id,
      unread_count: 2,
      presence: fetchedPresence,
      read_receipts: fetchedReceipts,
    })
    expect(merged?.items[1]).toMatchObject({
      id: baseChat.id,
      unread_count: 0,
      presence: livePresence,
      read_receipts: liveReceipts,
    })
  })
})

describe("failed chat refresh recovery guards during reconciliation", () => {
  it("clears failed refresh recovery when an uncontended later clear refresh succeeds", async () => {
    const client = createClient()
    client.setQueryData(["chats"], chatsPage([baseChat]))

    const failedClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: () => Promise.reject(new Error("initial refresh failed")),
    })
    expect(finishMessengerOperation(client, failedClear, true)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)

    const recoveryClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([{ ...baseChat, unread_count: 0 }]),
    })
    expect(finishMessengerOperation(client, recoveryClear, true)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(false)
  })

  it("retains a newly failed refresh marker when a concurrent refresh started before that failure", async () => {
    const client = createClient()
    client.setQueryData(["chats"], chatsPage([baseChat]))
    const firstRefresh = createDeferredChats()
    const secondRefresh = createDeferredChats()
    const runSecondRefresh = vi.fn(() => secondRefresh.promise)

    const firstClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: () => firstRefresh.promise,
    })
    expect(finishMessengerOperation(client, firstClear, true)).toBe(true)

    const secondClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: runSecondRefresh,
    })
    expect(finishMessengerOperation(client, secondClear, true)).toBe(true)

    firstRefresh.reject(new Error("earlier refresh failed"))
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)

    secondRefresh.resolve(chatsPage([{ ...baseChat, unread_count: 7 }]))
    await vi.advanceTimersByTimeAsync(0)

    expect(runSecondRefresh).toHaveBeenCalledTimes(1)
    expect(client.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.unread_count).toBe(7)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)
  })

  it("retains a newer failed refresh marker when an existing marker is replaced mid-flight", async () => {
    const client = createClient()
    client.setQueryData(["chats"], chatsPage([baseChat]))

    const initialFailure = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: () => Promise.reject(new Error("failure zero")),
    })
    expect(finishMessengerOperation(client, initialFailure, true)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    const midFlightFailure = createDeferredChats()
    const succeedingRefresh = createDeferredChats()
    const runSucceedingRefresh = vi.fn(() => succeedingRefresh.promise)

    const secondClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: () => midFlightFailure.promise,
    })
    expect(finishMessengerOperation(client, secondClear, true)).toBe(true)

    const thirdClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: runSucceedingRefresh,
    })
    expect(finishMessengerOperation(client, thirdClear, true)).toBe(true)

    midFlightFailure.reject(new Error("replacement failure"))
    await vi.advanceTimersByTimeAsync(0)

    succeedingRefresh.resolve(chatsPage([{ ...baseChat, unread_count: 7 }]))
    await vi.advanceTimersByTimeAsync(0)

    expect(runSucceedingRefresh).toHaveBeenCalledTimes(1)
    expect(client.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.unread_count).toBe(7)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)
  })

  it("retains a failed refresh marker when dataUpdateCount advances with the same snapshot", async () => {
    const client = createClient()
    client.setQueryData(["chats"], chatsPage([baseChat]))

    const failedClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: () => Promise.reject(new Error("initial failure")),
    })
    expect(finishMessengerOperation(client, failedClear, true)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    const pendingRefresh = createDeferredChats()
    const runPendingRefresh = vi.fn(() => pendingRefresh.promise)
    const secondClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: runPendingRefresh,
    })
    expect(finishMessengerOperation(client, secondClear, true)).toBe(true)

    const beforeSnapshot = client.getQueryData<ChatsListResponse>(["chats"])!
    client.setQueryData(["chats"], beforeSnapshot)

    pendingRefresh.resolve(chatsPage([{ ...baseChat, unread_count: 7 }]))
    await vi.advanceTimersByTimeAsync(0)

    expect(runPendingRefresh).toHaveBeenCalledTimes(1)
    expect(client.getQueryData<ChatsListResponse>(["chats"])?.items[0]?.unread_count).toBe(7)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)
  })
})

describe("commitOperation ownership, edit validation, and receipt maintenance", () => {
  it("does not record a confirmed edit receipt when a superseded edit is skipped", async () => {
    const target = makeMessage({
      content: "v1",
      edited_at: "2026-10-22T12:00:01.000Z",
    })
    const client = createClient([target])
    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "desired",
    })
    expect(token).toBeDefined()

    const gate = createGate()
    const pending = runMessengerOperation(client, token, () => gate.promise)
    try {
      await vi.advanceTimersByTimeAsync(0)
      const serverFields = { content: "desired", edited_at: target.edited_at }
      client.setQueryData(["messages", baseChat.id], messagesPage([{ ...target, ...serverFields }]))
      noteMessengerServerEdit(client, baseChat.id, target.id, serverFields)

      gate.resolve()
      await pending
      expect(finishMessengerOperation(client, token, true)).toBe(true)
      expect(classifyMessengerServerEdit(client, baseChat.id, target.id, "desired")).toEqual({
        kind: "normal",
      })
      expect(
        projectMessengerMessages(client, accountA, baseChat.id, canonicalMessages(client))?.items[0]
          ?.edited_at
      ).toBe(target.edited_at)
    } finally {
      gate.resolve()
      await Promise.allSettled([pending])
    }
  })

  it.each(["content", "edited_at"] as const)(
    "skips committing an edit when only canonical %s changed before completion",
    (field) => {
      const target = makeMessage({
        content: "v1",
        edited_at: "2026-10-22T12:00:01.000Z",
      })
      const client = createClient([target])
      const token = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "my edit",
      })
      expect(token).toBeDefined()

      const diverged =
        field === "content"
          ? { ...target, content: "peer content" }
          : { ...target, edited_at: "2026-10-22T12:05:00.000Z" }
      client.setQueryData(["messages", baseChat.id], messagesPage([diverged]))

      expect(finishMessengerOperation(client, token, true)).toBe(true)
      expect(canonicalMessages(client).items[0]).toEqual(diverged)
    }
  )

  it("does not mutate a replacement messages query that a committing clear does not own", () => {
    const existing = makeMessage({ id: "existing" })
    const client = createClient([existing])
    client.setQueryData(["chats"], chatsPage([baseChat]))
    const token = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([{ ...baseChat, unread_count: 0 }]),
    })
    expect(token).toBeDefined()

    client.removeQueries({ queryKey: ["messages", baseChat.id], exact: true })
    client.setQueryData(["messages", baseChat.id], messagesPage([existing]))

    expect(finishMessengerOperation(client, token, true)).toBe(true)
    expect(canonicalMessages(client).items).toEqual([existing])
  })

  it("removes only the exact deleted chat messages query without emitting an update first", () => {
    const target = makeMessage()
    const otherMessage = makeMessage({ id: "other-msg", chat_id: otherChat.id })
    const client = createClient([target], baseChat.id)
    client.setQueryData(["messages", baseChat.id, "thread"], { preserved: true })
    client.setQueryData(["messages", otherChat.id], messagesPage([otherMessage]))
    client.setQueryData(["chats"], chatsPage([baseChat, otherChat]))

    const token = beginMessengerOperation(client, accountA, baseChat.id, { kind: "deleteChat" })
    expect(token).toBeDefined()

    const targetQuery = client
      .getQueryCache()
      .find({ queryKey: ["messages", baseChat.id], exact: true })
    const events: string[] = []
    const unsubscribe = client.getQueryCache().subscribe((event) => {
      if (event.query === targetQuery) events.push(event.type)
    })

    expect(finishMessengerOperation(client, token, true)).toBe(true)
    unsubscribe()

    expect(events).toEqual(["removed"])
    expect(
      client.getQueryCache().find({ queryKey: ["messages", baseChat.id], exact: true })
    ).toBeUndefined()
    expect(client.getQueryData(["messages", baseChat.id, "thread"])).toEqual({ preserved: true })
    expect(client.getQueryData(["messages", otherChat.id])).toEqual(messagesPage([otherMessage]))
    expect(client.getQueryData<ChatsListResponse>(["chats"])?.items.map((item) => item.id)).toEqual(
      [otherChat.id]
    )
  })

  it("keeps confirmed edit receipts intact when committing a reaction on another message", async () => {
    const first = makeMessage({ id: "first", content: "first canonical" })
    const second = makeMessage({ id: "second", content: "second canonical" })
    const client = createClient([first, second])
    await acceptEdit(client, first.id, "first accepted")
    const confirmed = canonicalMessages(client)

    client.setQueryData(["messages", baseChat.id], messagesPage([second]))
    const reaction = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: second.id,
      emoji: "👍",
      reacted: true,
    })
    expect(finishMessengerOperation(client, reaction, true)).toBe(true)

    client.setQueryData(["messages", baseChat.id], confirmed)
    expect(
      classifyMessengerServerEdit(client, baseChat.id, first.id, "first accepted")
    ).toMatchObject({ kind: "confirmed" })
  })

  it("retains confirmed edit receipts for messages that survive a clear", async () => {
    const older = makeMessage({ id: "older", created_at: "2026-10-22T12:00:00.000Z" })
    const newer = makeMessage({
      id: "newer",
      content: "newer canonical",
      created_at: "2026-10-22T12:05:00.000Z",
    })
    const client = createClient([older, newer])
    await acceptEdit(client, newer.id, "newer accepted")
    const newerConfirmed = canonicalMessages(client).items[1]!

    client.setQueryData(["messages", baseChat.id], messagesPage([older]))
    const clear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([]),
    })
    client.setQueryData(["messages", baseChat.id], messagesPage([older, newerConfirmed]))

    expect(finishMessengerOperation(client, clear, true)).toBe(true)
    expect(canonicalMessages(client).items.map((item) => item.id)).toEqual([newer.id])
    expect(
      classifyMessengerServerEdit(client, baseChat.id, newer.id, "newer accepted")
    ).toMatchObject({ kind: "confirmed" })
  })

  it("does not mutate a replacement chats query that a committing deleteChat does not own", () => {
    const target = makeMessage()
    const client = createClient([target])
    client.setQueryData(["chats"], chatsPage([baseChat, otherChat]))
    const token = beginMessengerOperation(client, accountA, baseChat.id, { kind: "deleteChat" })
    expect(token).toBeDefined()

    client.removeQueries({ queryKey: ["chats"], exact: true })
    client.setQueryData(["chats"], chatsPage([baseChat, otherChat]))

    expect(finishMessengerOperation(client, token, true)).toBe(true)
    expect(client.getQueryData<ChatsListResponse>(["chats"])?.items.map((item) => item.id)).toEqual(
      [baseChat.id, otherChat.id]
    )
  })

  it("does not rewrite the chats cache when committing a message reaction", async () => {
    const target = makeMessage()
    const client = createClient([target])
    client.setQueryData(["chats"], chatsPage([baseChat]))
    await client.invalidateQueries({ queryKey: ["chats"], refetchType: "none" })
    const beforeUpdates = client.getQueryState(["chats"])?.dataUpdateCount

    const reaction = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    expect(finishMessengerOperation(client, reaction, true)).toBe(true)

    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(client.getQueryState(["chats"])?.dataUpdateCount).toBe(beforeUpdates)
  })

  it("does not inherit another account's clear cutoff when committing a clear", () => {
    const older = makeMessage({ id: "older", created_at: "2026-10-22T12:00:00.000Z" })
    const newer = makeMessage({ id: "newer", created_at: "2026-10-22T12:05:00.000Z" })
    const client = createClient([older, newer])

    const clearA = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([]),
    })
    expect(finishMessengerOperation(client, clearA, true)).toBe(true)

    client.setQueryData(["messages", baseChat.id], messagesPage([older]))
    const clearB = beginMessengerOperation(client, accountB, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([]),
    })
    expect(finishMessengerOperation(client, clearB, true)).toBe(true)

    expect(
      projectMessengerMessages(client, accountB, baseChat.id, messagesPage([older, newer]))?.items
    ).toEqual([newer])
  })

  it("keeps clear refresh masking active across a stale fetch that bypasses finishClearRefresh", async () => {
    const target = makeMessage()
    const client = createClient([target])
    const clear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([]),
    })
    expect(finishMessengerOperation(client, clear, true)).toBe(true)

    await client.fetchQuery({
      queryKey: ["messages", baseChat.id],
      queryFn: async () => messagesPage([target]),
    })

    expect(getClearRefresh(client, baseChat.id)).toBeDefined()
    expect(
      projectMessengerMessages(client, accountA, baseChat.id, canonicalMessages(client))?.items
    ).toEqual([])
  })
})

describe("finishMessengerOperation ordering, rebasing, and query invalidation", () => {
  it("returns false for undefined or unknown operation tokens without disturbing pending entries", () => {
    const target = makeMessage()
    const client = createClient([target])
    const pending = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "draft",
    })
    expect(pending).toBeDefined()

    expect(finishMessengerOperation(client, undefined, true)).toBe(false)
    expect(finishMessengerOperation(client, {}, true)).toBe(false)
    expect(client.getQueryState(["messages", baseChat.id])?.isInvalidated).toBe(false)
    expect(
      projectMessengerMessages(client, accountA, baseChat.id, canonicalMessages(client))?.items[0]
        ?.content
    ).toBe("draft")
    expect(finishMessengerOperation(client, pending, false)).toBe(true)
  })

  it("resolves the finished operation by exact token rather than the first queued entry", () => {
    const first = makeMessage({ id: "first", chat_id: baseChat.id })
    const second = makeMessage({ id: "second", chat_id: otherChat.id })
    const client = createClient([first], baseChat.id)
    client.setQueryData(["messages", otherChat.id], messagesPage([second]))
    client.setQueryData(["chats"], chatsPage([baseChat, otherChat]))

    const opFirst = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: first.id,
      emoji: "👍",
      reacted: true,
    })
    const opSecond = beginMessengerOperation(client, accountA, otherChat.id, {
      kind: "edit",
      messageId: second.id,
      content: "edited second",
    })

    expect(finishMessengerOperation(client, opSecond, true)).toBe(true)
    expect(client.getQueryState(["messages", baseChat.id])?.isInvalidated).toBe(false)
    expect(client.getQueryState(["messages", otherChat.id])?.isInvalidated).toBe(true)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(finishMessengerOperation(client, opFirst, false)).toBe(true)
  })

  it("evicts a failed conflicting maintenance operation immediately so unrelated later edits can commit", () => {
    const first = makeMessage({ id: "first", content: "first canonical" })
    const second = makeMessage({ id: "second", content: "second canonical" })
    const client = createClient([first, second])

    const pendingFirst = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: first.id,
      content: "first draft",
    })
    const failingClear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([]),
    })
    const succeedingSecond = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: second.id,
      content: "second accepted",
    })

    expect(finishMessengerOperation(client, failingClear, false)).toBe(true)
    expect(finishMessengerOperation(client, succeedingSecond, true)).toBe(true)
    expect(canonicalMessages(client).items[1]?.content).toBe("second accepted")

    expect(finishMessengerOperation(client, pendingFirst, false)).toBe(true)
  })

  it.each(["different chat", "different message"] as const)(
    "does not rebase a queued edit targeting a %s when an earlier edit commits",
    (scope) => {
      const sharedId = "shared-message-id"
      const first = makeMessage({ id: sharedId, chat_id: baseChat.id, content: "initial" })
      const sibling =
        scope === "different chat"
          ? makeMessage({ id: sharedId, chat_id: otherChat.id, content: "initial" })
          : makeMessage({ id: "sibling-id", chat_id: baseChat.id, content: "initial" })

      const client =
        scope === "different chat"
          ? createClient([first], baseChat.id)
          : createClient([first, sibling], baseChat.id)
      if (scope === "different chat") {
        client.setQueryData(["messages", otherChat.id], messagesPage([sibling]))
      }

      const editFirst = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "edit",
        messageId: first.id,
        content: "updated first",
      })
      const editSibling = beginMessengerOperation(
        client,
        accountA,
        scope === "different chat" ? otherChat.id : baseChat.id,
        {
          kind: "edit",
          messageId: sibling.id,
          content: "updated sibling",
        }
      )

      expect(finishMessengerOperation(client, editFirst, true)).toBe(true)
      expect(finishMessengerOperation(client, editSibling, true)).toBe(true)

      const updatedSibling =
        scope === "different chat"
          ? canonicalMessages(client, otherChat.id).items[0]
          : canonicalMessages(client, baseChat.id).items[1]
      expect(updatedSibling?.content).toBe("updated sibling")
    }
  )

  it.each(["content", "edited_at"] as const)(
    "does not rebase a queued edit whose before %s differs from the committed edit",
    (field) => {
      const target = makeMessage({
        content: "v1",
        edited_at: "2026-10-22T12:00:01.000Z",
      })
      const client = createClient([target])

      const editFirst = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "v2",
      })
      const alternateSnapshot =
        field === "content"
          ? { ...target, content: "divergent-base" }
          : { ...target, edited_at: "2026-10-22T12:04:00.000Z" }
      client.setQueryData(["messages", baseChat.id], messagesPage([alternateSnapshot]))

      const editSecond = beginMessengerOperation(client, accountA, baseChat.id, {
        kind: "edit",
        messageId: target.id,
        content: "v3",
      })
      client.setQueryData(["messages", baseChat.id], messagesPage([target]))

      expect(finishMessengerOperation(client, editFirst, true)).toBe(true)
      expect(canonicalMessages(client).items[0]?.content).toBe("v2")

      expect(finishMessengerOperation(client, editSecond, true)).toBe(true)
      expect(canonicalMessages(client).items[0]?.content).toBe("v2")
    }
  )

  it("invalidates only the target messages query on reaction finish without invalidating chats or siblings", () => {
    const target = makeMessage()
    const sibling = makeMessage({ id: "other", chat_id: otherChat.id })
    const client = createClient([target], baseChat.id)
    client.setQueryData(["messages", otherChat.id], messagesPage([sibling]))
    client.setQueryData(["chats"], chatsPage([baseChat, otherChat]))

    const reaction = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "reaction",
      messageId: target.id,
      emoji: "👍",
      reacted: true,
    })
    expect(finishMessengerOperation(client, reaction, true)).toBe(true)

    expect(client.getQueryState(["messages", baseChat.id])?.isInvalidated).toBe(true)
    expect(client.getQueryState(["messages", otherChat.id])?.isInvalidated).toBe(false)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(false)
  })

  it("invalidates both target messages and chats on non-reaction finish without invalidating unrelated queries", () => {
    const target = makeMessage()
    const client = createClient([target], baseChat.id)
    client.setQueryData(["chats"], chatsPage([baseChat]))
    client.setQueryData(["unrelated"], { value: 1 })

    const edit = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "edited",
    })
    expect(finishMessengerOperation(client, edit, true)).toBe(true)

    expect(client.getQueryState(["messages", baseChat.id])?.isInvalidated).toBe(true)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)
    expect(client.getQueryState(["unrelated"])?.isInvalidated).toBe(false)
  })

  it("does not invalidate a messages query that was not owned by the finished operation", () => {
    const client = createClient()
    client.setQueryData(["chats"], chatsPage([baseChat]))

    const clear = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "clear",
      refreshChats: async () => chatsPage([]),
    })
    client.setQueryData(["messages", baseChat.id], messagesPage([makeMessage()]))

    expect(finishMessengerOperation(client, clear, false)).toBe(true)
    expect(client.getQueryState(["messages", baseChat.id])?.isInvalidated).toBe(false)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(true)
  })

  it("does not invalidate a chats query that was not owned by a finished non-reaction operation", () => {
    const target = makeMessage()
    const client = createClient([target])

    const edit = beginMessengerOperation(client, accountA, baseChat.id, {
      kind: "edit",
      messageId: target.id,
      content: "edited",
    })
    client.setQueryData(["chats"], chatsPage([baseChat]))

    expect(finishMessengerOperation(client, edit, false)).toBe(true)
    expect(client.getQueryState(["messages", baseChat.id])?.isInvalidated).toBe(true)
    expect(client.getQueryState(["chats"])?.isInvalidated).toBe(false)
  })
})
