import { describe, expect, it } from "vitest"
import { getUnreadChatCount } from "../MessengerContextCore"

describe("getUnreadChatCount edge inputs", () => {
  it("ignores undefined entries without throwing", () => {
    expect(getUnreadChatCount([undefined, { unread_count: 3 }, undefined])).toBe(3)
  })

  it("ignores non-object callable entries even if they carry a numeric unread_count property", () => {
    const callableWithUnread = Object.assign(() => undefined, { unread_count: 5 })
    expect(getUnreadChatCount([callableWithUnread, { unread_count: 2 }])).toBe(2)
  })
})
