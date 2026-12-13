import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { waitFor } from "@testing-library/react"

import { useAuthStore } from "@/stores/useAuthStore"
import { withExpectedConsole } from "@/tests/strictConsole"
import { getDatabase, type AppDatabase } from "../index"

type AuthUser = NonNullable<ReturnType<typeof useAuthStore.getState>["user"]>
const signIn = (id: string) => useAuthStore.setState({ user: { id } as AuthUser, loading: false })
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

let previousAuthState: ReturnType<typeof useAuthStore.getState>
let db: AppDatabase
// RxDB announces its open-core storage once per runtime; the shared test
// setup removes the database after every test.
let storageAnnounced = false

const storedMessages = async () => (await db.messages.find().exec()).length

beforeEach(async () => {
  previousAuthState = useAuthStore.getState()
  signIn("user-a")
  if (storageAnnounced) db = await getDatabase()
  else db = await withExpectedConsole("warn", /RxDB Open Core RxStorage/i, () => getDatabase())
  storageAnnounced = true
  await db.messages.insert({
    id: "user-a-message",
    chat_id: "chat-1",
    sender_id: "user-a",
    content: "private text of user-a",
    created_at: "2026-12-13T10:00:00.000Z",
  })
})

afterEach(async () => {
  useAuthStore.setState(previousAuthState, true)
  await settle()
})

describe("offline chat messages are scoped to the signed-in account", () => {
  it("drops the cached messages when the account signs out", async () => {
    useAuthStore.setState({ user: null, loading: false })

    await waitFor(async () => expect(await storedMessages()).toBe(0))
  })

  it("drops the cached messages when another account takes over the tab", async () => {
    signIn("user-b")

    await waitFor(async () => expect(await storedMessages()).toBe(0))
  })

  it("keeps the cache through a refresh of the same account", async () => {
    useAuthStore.setState({ loading: true })
    useAuthStore.setState({ authOperation: true })
    useAuthStore.setState({ loading: false, authOperation: false })
    await settle()

    await expect(storedMessages()).resolves.toBe(1)
  })
})
