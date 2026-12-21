import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ReactNode } from "react"
import type { Chat, ChatsListResponse, Message, MessagesListResponse } from "@/api/chat"

export function createProjectionQueryClient(clients: QueryClient[]): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  })
  clients.push(client)
  return client
}

export function buildProjectionMessage(
  defaults: { id: string; chatId: string; senderId: string },
  overrides: Partial<Message> = {}
): Message {
  return {
    id: defaults.id,
    chat_id: defaults.chatId,
    sender_id: defaults.senderId,
    content: "canonical",
    created_at: "2026-10-22T12:00:00.000Z",
    edited_at: "2026-10-22T12:00:01.000Z",
    read_status: false,
    attachments: [],
    reactions: [],
    ...overrides,
  }
}

export function buildMessagesPage(
  items: Message[],
  extra: Partial<Pick<MessagesListResponse, "has_more" | "next_cursor">> = {}
): MessagesListResponse {
  return {
    items,
    has_more: extra.has_more ?? false,
    next_cursor: extra.next_cursor ?? null,
  }
}

export function buildChatsPage(items: Chat[]): ChatsListResponse {
  return {
    items,
    has_more: false,
    next_cursor: null,
  }
}

export function readCanonicalMessages(client: QueryClient, chatId: string): MessagesListResponse {
  return client.getQueryData<MessagesListResponse>(["messages", chatId])!
}

export function createDeferredGate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

export function createQueryClientWrapper(client: QueryClient) {
  return function QueryWrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, children)
  }
}
