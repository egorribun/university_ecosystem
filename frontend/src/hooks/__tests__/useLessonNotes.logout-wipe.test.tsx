import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"
import { clear, get, set } from "idb-keyval"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// The wipe is owned by the query cache identity, which listens to the auth store.
import "@/app/queryClient"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { lessonNoteId, lessonNoteKey } from "@/utils/accountLocalData"
import { useLessonNotesMap } from "../useLessonNotes"

const database = vi.hoisted(() => ({ open: vi.fn() }))
// Bounded: a load that restarts without end stops at an open that never settles.
const databaseOpens = vi.hoisted(() => ({ count: 0 }))
vi.mock("@/db/lazy", () => {
  return {
    getDatabaseLazily: (): unknown =>
      ++databaseOpens.count > 1000 ? new Promise(() => {}) : database.open(),
  }
})

type AuthUser = NonNullable<ReturnType<typeof useAuthStore.getState>["user"]>
const signIn = (id: string) => useAuthStore.setState({ user: { id } as AuthUser, loading: false })
const signOut = () => useAuthStore.setState({ user: null, loading: false })
const storageKey = (owner: string, lesson: string) => lessonNoteKey(lessonNoteId(owner, lesson))

let previousAuthState: ReturnType<typeof useAuthStore.getState>

beforeEach(async () => {
  databaseOpens.count = 0
  acceptBrowserSessionGeneration()
  await clear()
  previousAuthState = useAuthStore.getState()
  database.open.mockReset().mockRejectedValue(new Error("RxDB unavailable"))
  act(() => signIn("user-a"))
})

afterEach(() => {
  act(() => useAuthStore.setState(previousAuthState, true))
})

async function writeNote(text: string) {
  await set(storageKey("user-a", "lesson-1"), { text, updatedAt: Date.now() })
  expect(await get(storageKey("user-a", "lesson-1"))).toMatchObject({ text })
}

describe("lesson notes and logout", () => {
  it("keeps a note across a reload while the account stays signed in (control)", async () => {
    await writeNote("exam on Friday")

    const reopened = renderHook(() => useLessonNotesMap(["lesson-1"]))

    await waitFor(() => expect(reopened.result.current.get("lesson-1")).toBe(true))
    expect(await get(storageKey("user-a", "lesson-1"))).toMatchObject({ text: "exam on Friday" })
  })

  it("erases the note on sign-out, so a fresh sign-in finds none", async () => {
    await writeNote("exam on Friday")

    act(() => signOut())
    await waitFor(async () => expect(await get(storageKey("user-a", "lesson-1"))).toBeUndefined())

    act(() => signIn("user-a"))
    const freshLogin = renderHook(() => useLessonNotesMap(["lesson-1"]))
    await waitFor(() => expect(freshLogin.result.current.size).toBe(1))

    expect(await get(storageKey("user-a", "lesson-1"))).toBeUndefined()
    expect(freshLogin.result.current.get("lesson-1")).toBe(false)
  })

  it("does not show another account the note after an account switch", async () => {
    await writeNote("exam on Friday")

    act(() => signIn("user-b"))
    await waitFor(async () => expect(await get(storageKey("user-a", "lesson-1"))).toBeUndefined())
    const other = renderHook(() => useLessonNotesMap(["lesson-1"]))
    await waitFor(() => expect(other.result.current.size).toBe(1))

    expect(await get(storageKey("user-b", "lesson-1"))).toBeUndefined()
    expect(other.result.current.get("lesson-1")).toBe(false)
  })
})
