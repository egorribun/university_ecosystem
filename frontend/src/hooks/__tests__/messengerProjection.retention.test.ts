import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it } from "vitest"
import type { ChatsListResponse } from "@/api/chat"
import {
  beginMessengerOperation,
  finishMessengerOperation,
  runMessengerOperation,
} from "@/hooks/messengerProjection"
import { isReleased } from "@/tests/helpers/garbageCollection"
import {
  buildChatsPage,
  buildMessagesPage,
  buildProjectionMessage,
  createProjectionQueryClient,
} from "./messengerProjectionTestHelpers"

const CHAT = "11111111-1111-4111-8111-111111111111"
const ACCOUNT = "44444444-4444-4444-8444-444444444444"
const MESSAGE = "22222222-2222-4222-8222-222222222222"

let clients: QueryClient[] = []

afterEach(() => {
  clients.forEach((client) => client.clear())
  clients = []
})

const chat = {
  id: CHAT,
  participants: [],
  unread_count: 3,
  created_at: "2026-10-22T12:00:00.000Z",
  updated_at: "2026-10-22T12:00:00.000Z",
}

const seedMessages = (client: QueryClient) =>
  client.setQueryData(
    ["messages", CHAT],
    buildMessagesPage([buildProjectionMessage({ id: MESSAGE, chatId: CHAT, senderId: ACCOUNT })])
  )

const queryRef = (client: QueryClient, key: readonly string[]) =>
  new WeakRef(client.getQueryCache().find({ queryKey: key, exact: true })!)

// Each scenario builds its state in a function of its own, so that the test keeps
// nothing but a weak reference to what the projection store must let go of.
function messagesWithClearRefresh(client: QueryClient) {
  seedMessages(client)
  const ref = queryRef(client, ["messages", CHAT])
  const token = beginMessengerOperation(client, ACCOUNT, CHAT, {
    kind: "clear",
    refreshChats: async () => buildChatsPage([chat]),
  })
  finishMessengerOperation(client, token, true)
  return ref
}

async function messagesWithConfirmedEdit(client: QueryClient) {
  seedMessages(client)
  const ref = queryRef(client, ["messages", CHAT])
  const token = beginMessengerOperation(client, ACCOUNT, CHAT, {
    kind: "edit",
    messageId: MESSAGE,
    content: "edited",
  })
  await runMessengerOperation(client, token, async () => undefined)
  finishMessengerOperation(client, token, true)
  return ref
}

async function chatsWithFailedRefresh(client: QueryClient) {
  client.setQueryData(["chats"], buildChatsPage([chat]))
  const ref = queryRef(client, ["chats"])
  const token = beginMessengerOperation(client, ACCOUNT, CHAT, {
    kind: "clear",
    refreshChats: async () => {
      throw new Error("offline")
    },
  })
  finishMessengerOperation(client, token, true)
  await new Promise<void>((resolve) => setImmediate(resolve))
  return ref
}

async function finishedClearOfChats(client: QueryClient) {
  client.setQueryData(["chats"], buildChatsPage([chat]))
  const refreshChats = async (): Promise<ChatsListResponse> => buildChatsPage([chat])
  const token = beginMessengerOperation(client, ACCOUNT, CHAT, { kind: "clear", refreshChats })
  finishMessengerOperation(client, token, true)
  await new Promise<void>((resolve) => setImmediate(resolve))
  return new WeakRef(refreshChats)
}

async function clearOfChatsThatFailsAfterTheyWereRemoved(client: QueryClient) {
  client.setQueryData(["chats"], buildChatsPage([chat]))
  let reject!: (reason: Error) => void
  const pending = new Promise<ChatsListResponse>((_resolve, no) => {
    reject = no
  })
  const refreshChats = () => pending
  const token = beginMessengerOperation(client, ACCOUNT, CHAT, { kind: "clear", refreshChats })
  finishMessengerOperation(client, token, true)
  client.removeQueries({ queryKey: ["chats"], exact: true })
  reject(new Error("offline"))
  await new Promise<void>((resolve) => setImmediate(resolve))
  return new WeakRef(refreshChats)
}

async function settledRequestOfAnOperationWithoutQueries(client: QueryClient) {
  const token = beginMessengerOperation(client, ACCOUNT, CHAT, {
    kind: "deleteMessage",
    messageId: MESSAGE,
  })!
  await runMessengerOperation(client, token, async () => undefined)
  finishMessengerOperation(client, token, true)
  return new WeakRef(token)
}

describe("what the projection store releases", () => {
  it("lets go of a removed messages query that had a clear refresh pending", async () => {
    const client = createProjectionQueryClient(clients)
    const ref = messagesWithClearRefresh(client)

    client.removeQueries({ queryKey: ["messages", CHAT], exact: true })

    expect(await isReleased(ref)).toBe(true)
  })

  it("lets go of a removed messages query that had a confirmed edit", async () => {
    const client = createProjectionQueryClient(clients)
    const ref = await messagesWithConfirmedEdit(client)

    client.removeQueries({ queryKey: ["messages", CHAT], exact: true })

    expect(await isReleased(ref)).toBe(true)
  })

  it("lets go of a removed chats query that was waiting for a failed refresh to recover", async () => {
    const client = createProjectionQueryClient(clients)
    const ref = await chatsWithFailedRefresh(client)

    client.removeQueries({ queryKey: ["chats"], exact: true })

    expect(await isReleased(ref)).toBe(true)
  })

  it("lets go of a clear once its chat refresh has finished", async () => {
    const client = createProjectionQueryClient(clients)

    expect(await isReleased(await finishedClearOfChats(client))).toBe(true)
  })

  it("lets go of a clear whose chat refresh failed after the chats were removed", async () => {
    const client = createProjectionQueryClient(clients)

    expect(await isReleased(await clearOfChatsThatFailsAfterTheyWereRemoved(client))).toBe(true)
  })

  it("lets go of an operation whose request has settled", async () => {
    const client = createProjectionQueryClient(clients)

    expect(await isReleased(await settledRequestOfAnOperationWithoutQueries(client))).toBe(true)
  })
})
