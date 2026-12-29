import { beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import {
  ownLessonsQueryOptions,
  teacherAccountsQueryOptions,
  unlinkedTeachersQueryOptions,
} from "@/api/hooks/teacherSchedule"

vi.mock("@/api/client", () => ({ default: { get: vi.fn() } }))

const signal = new AbortController().signal
const context = { signal } as Parameters<ReturnType<typeof ownLessonsQueryOptions>["queryFn"]>[0]

beforeEach(() => {
  vi.mocked(api.get).mockReset()
})

describe.each([
  ["/schedule/mine", ownLessonsQueryOptions("user-1", "en")],
  ["/schedule/teacher-accounts", teacherAccountsQueryOptions("user-1")],
  ["/schedule/unlinked-teachers", unlinkedTeachersQueryOptions("user-1")],
])("%s", (url, options) => {
  it("is asked for one user and can be cancelled", async () => {
    vi.mocked(api.get).mockResolvedValue({ data: [{ id: "row" }] })

    await expect(options.queryFn(context)).resolves.toEqual([{ id: "row" }])
    expect(api.get).toHaveBeenCalledExactlyOnceWith(url, { signal })
    expect(options.queryKey).toContain("user-1")
  })

  it("reads anything but a list as no rows", async () => {
    vi.mocked(api.get).mockResolvedValue({ data: "<!doctype html>" })

    await expect(options.queryFn(context)).resolves.toEqual([])
  })
})

it.each([teacherAccountsQueryOptions("user-1"), unlinkedTeachersQueryOptions("user-1")])(
  "keeps the account addresses of $queryKey.1 out of the persisted cache",
  (options) => {
    // The persister drops every query that says so.
    expect(options.meta).toEqual({ persist: false })
  }
)
