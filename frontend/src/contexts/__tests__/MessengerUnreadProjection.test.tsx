import type { ReactNode } from "react"
import { act, render } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"

import type { ChatsListResponse } from "@/api/chat"
import { beginMessengerOperation } from "@/hooks/messengerProjection"

import { MessengerUnreadProjection } from "../MessengerUnreadProjection"

const chats = (unread: Record<string, number>): ChatsListResponse =>
  ({
    items: Object.entries(unread).map(([id, unread_count]) => ({ id, unread_count })),
    has_more: false,
    next_cursor: null,
  }) as unknown as ChatsListResponse

const withClient = (client: QueryClient, children: ReactNode) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
)

describe("MessengerUnreadProjection", () => {
  it("reports the unread total of the chat list", () => {
    const client = new QueryClient()
    const onUnreadCount = vi.fn()

    const view = render(
      withClient(
        client,
        <MessengerUnreadProjection
          chats={chats({ a: 2, b: 5 })}
          accountId="u1"
          onUnreadCount={onUnreadCount}
        />
      )
    )

    expect(view.container).toBeEmptyDOMElement()
    expect(onUnreadCount).toHaveBeenLastCalledWith(7)
  })

  it("reports zero while the chat list has not loaded", () => {
    const onUnreadCount = vi.fn()

    render(
      withClient(
        new QueryClient(),
        <MessengerUnreadProjection
          chats={undefined}
          accountId={null}
          onUnreadCount={onUnreadCount}
        />
      )
    )

    expect(onUnreadCount).toHaveBeenLastCalledWith(0)
  })

  it("leaves out a chat whose deletion is still pending in the messenger", () => {
    const client = new QueryClient()
    const list = chats({ a: 2, b: 5 })
    client.setQueryData(["chats"], list)
    const onUnreadCount = vi.fn()

    render(
      withClient(
        client,
        <MessengerUnreadProjection chats={list} accountId="u1" onUnreadCount={onUnreadCount} />
      )
    )
    expect(onUnreadCount).toHaveBeenLastCalledWith(7)

    act(() => {
      beginMessengerOperation(client, "u1", "b", { kind: "deleteChat" })
    })
    expect(onUnreadCount).toHaveBeenLastCalledWith(2)
  })

  it("withdraws the count when it leaves the tree", () => {
    const onUnreadCount = vi.fn()

    const view = render(
      withClient(
        new QueryClient(),
        <MessengerUnreadProjection
          chats={chats({ a: 3 })}
          accountId="u1"
          onUnreadCount={onUnreadCount}
        />
      )
    )
    expect(onUnreadCount).toHaveBeenLastCalledWith(3)

    view.unmount()
    expect(onUnreadCount).toHaveBeenLastCalledWith(0)
  })

  it("withdraws the count through the callback the shell supplied last", () => {
    const first = vi.fn()
    const second = vi.fn()
    const client = new QueryClient()
    const view = render(
      withClient(
        client,
        <MessengerUnreadProjection chats={chats({ a: 3 })} accountId="u1" onUnreadCount={first} />
      )
    )
    expect(first).toHaveBeenLastCalledWith(3)

    view.rerender(
      withClient(
        client,
        <MessengerUnreadProjection chats={chats({ a: 3 })} accountId="u1" onUnreadCount={second} />
      )
    )
    // The previous callback is released, and the new one takes over the count.
    expect(first).toHaveBeenLastCalledWith(0)
    expect(second).toHaveBeenLastCalledWith(3)

    view.unmount()
    expect(second).toHaveBeenLastCalledWith(0)
  })
})
