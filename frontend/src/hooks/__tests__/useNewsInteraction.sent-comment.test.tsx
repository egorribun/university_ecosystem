// A comment posted while later pages are still unread: it stays below the loaded
// comments until a page lists it.
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios"
import type { PropsWithChildren } from "react"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"
import {
  OPTIMISTIC_COMMENT_ID_PREFIX,
  useNewsInteraction,
  type NewsComment,
} from "../useNewsInteraction"
import { deferred } from "@/tests/helpers/testHarness"

const reader = vi.hoisted(() => ({
  user: { id: "reader", full_name: "Reader", email: "r@example.edu", is_active: true },
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: reader.user }) }))

const NEWS_ID = "00000000-0000-4000-8000-000000000001"
const KEY = ["news", NEWS_ID, "interactions"] as const
const PAGE = 2

const commentId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`
const makeComment = (index: number, content = `Comment ${index}`): NewsComment => ({
  id: commentId(index),
  content,
  user_id: "reader",
  user_name: "Reader",
  created_at: new Date(Date.UTC(2026, 7, 9, 12, 0, index)).toISOString(),
})
const respond = <T,>(data: T): AxiosResponse<T> => ({
  status: 200,
  statusText: "OK",
  headers: {},
  config: { headers: new AxiosHeaders() },
  data,
})

/** The comments as the server keeps them: oldest first, read in pages of two. */
function fakeServer(count: number, legacy = false) {
  let made = 50
  const server = {
    comments: Array.from({ length: count }, (_, index) => makeComment(index + 1)),
    down: false,
    add(content: string) {
      const comment = makeComment(++made, content)
      server.comments.push(comment)
      return comment
    },
    remove(content: string) {
      server.comments = server.comments.filter((comment) => comment.content !== content)
    },
    read(params: { cursor?: string; offset?: number }) {
      const from = params.offset ?? Number(params.cursor?.split(":")[0] ?? 0) % 1000
      const end = from + PAGE
      return {
        likes_count: 0,
        is_liked: false,
        comments: server.comments.slice(from, end),
        comments_count: server.comments.length,
        ...(!legacy && {
          next_cursor: end < server.comments.length ? `${1000 + end}:${commentId(end)}` : null,
        }),
      }
    },
  }
  const get = vi.spyOn(api, "get").mockImplementation(async (_url, config) => {
    if (server.down) throw new Error("Network Error")
    const params = config?.params as { cursor?: string; offset?: number }
    return respond(server.read(params.cursor === "start" ? {} : params))
  })
  vi.spyOn(api, "post").mockImplementation(async (url, body) =>
    url.endsWith("/like")
      ? respond({ ok: true })
      : respond(server.add((body as { content: string }).content))
  )
  vi.spyOn(api, "delete").mockResolvedValue(respond({ ok: true }))
  vi.spyOn(api, "patch").mockResolvedValue(respond({ ok: true }))
  return Object.assign(server, { get })
}

async function open(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const hook = renderHook(() => useNewsInteraction(NEWS_ID), {
    wrapper: ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
  await waitFor(() => expect(hook.result.current.commentsStatus).toBe("ready"))
  const view = {
    ...hook,
    client,
    texts: () => hook.result.current.interactions!.comments.map((comment) => comment.content),
    count: () => hook.result.current.interactions!.comments_count,
    id: (content: string) =>
      hook.result.current.interactions!.comments.find((c) => c.content === content)!.id,
    async settle() {
      await waitFor(() => expect(client.isMutating() + client.isFetching()).toBe(0))
    },
    async post(content: string) {
      await act(() => hook.result.current.addComment(content))
      await view.settle()
    },
    async more() {
      act(() => hook.result.current.loadMoreComments())
      await view.settle()
    },
    async reload() {
      await act(() => client.refetchQueries({ queryKey: KEY }))
      await view.settle()
    },
  }
  return view
}

beforeAll(() => {
  notifyManager.setNotifyFunction((callback) => act(callback))
})
afterAll(() => {
  notifyManager.setNotifyFunction((callback) => callback())
})
beforeEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  useAuthStore.setState({ user: reader.user as User, loading: false })
})
afterEach(() => {
  cleanup()
  useAuthStore.setState({ user: null, loading: true })
  localStorage.clear()
  vi.restoreAllMocks()
})

describe("useNewsInteraction — the reader's comment beyond the loaded pages", () => {
  it.each([false, true])(
    "keeps several posts below the loaded ones, then lists each once (legacy paging: %s)",
    async (legacy) => {
      fakeServer(3, legacy)
      const view = await open()

      await view.post("first")
      await view.post("second")
      expect(view.texts()).toEqual(["Comment 1", "Comment 2", "first", "second"])
      expect(view.count()).toBe(5)

      await view.more()
      expect(view.texts()).toEqual(["Comment 1", "Comment 2", "Comment 3", "first", "second"])
      await view.more()
      expect(view.texts()).toEqual(["Comment 1", "Comment 2", "Comment 3", "first", "second"])
      expect(view.count()).toBe(5)
      expect(view.result.current.hasMoreComments).toBe(false)
    }
  )

  it("moves other people's comments in above the one still beyond the pages", async () => {
    fakeServer(5)
    const view = await open()
    await view.post("mine")

    await view.more()
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "Comment 3", "Comment 4", "mine"])
    await view.more()
    expect(view.texts().slice(3)).toEqual(["Comment 4", "Comment 5", "mine"])
  })

  it("shows a confirmed post although a read without it landed while it was sent", async () => {
    const server = fakeServer(1)
    const view = await open()
    const response = deferred<AxiosResponse<NewsComment>>()
    vi.mocked(api.post).mockReturnValueOnce(response.promise)
    let outcome!: Promise<unknown>
    await act(async () => {
      outcome = view.result.current.addComment("mine")
    })
    await act(() => view.client.refetchQueries({ queryKey: KEY }))

    server.down = true
    await act(async () => {
      response.resolve(respond(server.add("mine")))
      await outcome
    })
    await view.settle()

    expect(view.texts()).toEqual(["Comment 1", "mine"])
  })

  it("lists one copy after a failed send is tried again", async () => {
    fakeServer(3)
    const view = await open()
    vi.mocked(api.post).mockRejectedValueOnce(new Error("Network Error"))

    await act(async () => {
      await expect(view.result.current.addComment("mine")).rejects.toThrow("Network Error")
    })
    await view.settle()
    expect(view.texts()).toEqual(["Comment 1", "Comment 2"])
    expect(view.count()).toBe(3)

    await view.post("mine")
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "mine"])
    expect(view.count()).toBe(4)
  })

  it("edits and deletes it where it is, and takes a failed change back", async () => {
    const server = fakeServer(3)
    const view = await open()
    await view.post("mine")
    await view.post("other")
    const id = view.id("mine")

    server.down = true
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("Rejected"))
    await act(async () => {
      await expect(view.result.current.updateCommentAsync(id, "edited")).rejects.toThrow()
    })
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "mine", "other"])

    await act(() => view.result.current.updateCommentAsync(id, "edited"))
    await view.settle()
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "edited", "other"])

    vi.mocked(api.delete).mockRejectedValueOnce(new Error("Rejected"))
    await act(async () => {
      await expect(view.result.current.deleteCommentAsync(id)).rejects.toThrow()
    })
    await view.settle()
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "edited", "other"])
    expect(view.count()).toBe(5)

    await act(() => view.result.current.deleteCommentAsync(id))
    await view.settle()
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "other"])
    expect(view.count()).toBe(4)
  })

  it("drops one a moderator removed once the pages reach the end", async () => {
    const server = fakeServer(3)
    const view = await open()
    await view.post("mine")

    server.remove("mine")
    await view.reload()
    // Its page is still unread, so nothing says it is gone.
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "mine"])

    await view.more()
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "Comment 3"])
  })

  it("drops one a moderator removed once the pages pass its place", async () => {
    const server = fakeServer(3)
    const view = await open()
    await view.post("mine")
    server.remove("mine")
    server.add("later 1")
    server.add("later 2")

    await view.more()
    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "Comment 3", "later 1"])
  })

  it.each(["before", "while"] as const)(
    "does not take a page asked for %s the post was sent as proof that it is gone",
    async (when) => {
      const server = fakeServer(3)
      const view = await open()
      const posted = deferred<AxiosResponse<NewsComment>>()
      let outcome!: Promise<unknown>
      const send = () =>
        act(async () => {
          outcome = view.result.current.addComment("mine")
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      // Something sent earlier, so that the pages carry their request numbers.
      await view.post("earlier")
      vi.mocked(api.post).mockReturnValueOnce(posted.promise)
      if (when === "while") await send()
      const late = deferred<AxiosResponse>()
      const before = server.read({ offset: PAGE })
      server.get.mockReturnValueOnce(late.promise)
      const reads = server.get.mock.calls.length
      act(() => view.result.current.loadMoreComments())
      await waitFor(() => expect(server.get).toHaveBeenCalledTimes(reads + 1))
      if (when === "before") await send()
      server.down = true

      await act(async () => {
        posted.resolve(respond(makeComment(90, "mine")))
        late.resolve(respond({ ...before, next_cursor: null }))
        await outcome
      })
      await view.settle()

      expect(view.texts()).toContain("mine")
    }
  )

  // The service worker answers a plain read from its cache when the network is
  // slow or gone, and that copy may be older than the reader's own change.
  it.each(["post", "delete", "like", "edit"] as const)(
    "reads past the offline copy after the %s",
    async (change) => {
      const server = fakeServer(1)
      const view = await open()
      await view.reload()
      const noStore = { headers: { "Cache-Control": "no-store" } }
      for (const [, config] of server.get.mock.calls) expect(config).not.toMatchObject(noStore)
      const before = server.get.mock.calls.length

      if (change === "post") await view.post("mine")
      else if (change === "delete") {
        await act(() => view.result.current.deleteCommentAsync(view.id("Comment 1")))
      } else if (change === "like") {
        await act(() => view.result.current.toggleLikeAsync())
      } else {
        await act(() => view.result.current.updateCommentAsync(view.id("Comment 1"), "edited"))
      }
      await view.settle()

      expect(server.get.mock.calls.length).toBeGreaterThan(before)
      expect(server.get.mock.calls.at(-1)![1]).toMatchObject(noStore)

      act(() => invalidateSessionEpoch())
      await view.reload()
      expect(server.get.mock.calls.at(-1)![1]).not.toMatchObject(noStore)
    }
  )

  it.each(["like", "edit", "delete"] as const)(
    "keeps reading past the offline copy for the new session when an older %s finishes later",
    async (change) => {
      const server = fakeServer(1)
      const view = await open()
      await view.reload()
      const noStore = { headers: { "Cache-Control": "no-store" } }
      const commentId1 = view.id("Comment 1")
      const pending = deferred<AxiosResponse<{ ok: boolean }>>()
      let oldWrite!: Promise<unknown>

      if (change === "like") {
        vi.mocked(api.post).mockReturnValueOnce(pending.promise)
        await act(async () => {
          oldWrite = view.result.current.toggleLikeAsync()
        })
        await waitFor(() => expect(api.post).toHaveBeenCalledOnce())
      } else if (change === "edit") {
        vi.mocked(api.patch).mockReturnValueOnce(pending.promise)
        await act(async () => {
          oldWrite = view.result.current.updateCommentAsync(commentId1, "from-a")
        })
        await waitFor(() => expect(api.patch).toHaveBeenCalledOnce())
      } else {
        vi.mocked(api.delete).mockReturnValueOnce(pending.promise)
        await act(async () => {
          oldWrite = view.result.current.deleteCommentAsync(commentId1)
        })
        await waitFor(() => expect(api.delete).toHaveBeenCalledOnce())
      }

      act(() => invalidateSessionEpoch())
      await act(() => view.result.current.addComment("session-b"))
      await act(() => view.client.refetchQueries({ queryKey: KEY }))
      expect(server.get.mock.calls.at(-1)![1]).toMatchObject(noStore)

      await act(async () => {
        pending.resolve(respond({ ok: true }))
        await oldWrite
      })
      const before = server.get.mock.calls.length
      await view.reload()

      expect(server.get.mock.calls.length).toBeGreaterThan(before)
      expect(server.get.mock.calls.at(-1)![1]).toMatchObject(noStore)
    }
  )

  it.each(["like", "edit"] as const)(
    "keeps using normal reads after a failed %s",
    async (change) => {
      const server = fakeServer(1)
      const view = await open()
      await view.reload()
      const noStore = { headers: { "Cache-Control": "no-store" } }
      const before = server.get.mock.calls.length

      if (change === "like") {
        vi.mocked(api.post).mockRejectedValueOnce(new Error("Rejected"))
        await act(async () => {
          await expect(view.result.current.toggleLikeAsync()).rejects.toThrow("Rejected")
        })
      } else {
        vi.mocked(api.patch).mockRejectedValueOnce(new Error("Rejected"))
        await act(async () => {
          await expect(
            view.result.current.updateCommentAsync(view.id("Comment 1"), "edited")
          ).rejects.toThrow("Rejected")
        })
      }
      await view.settle()

      expect(server.get.mock.calls.length).toBeGreaterThan(before)
      expect(server.get.mock.calls.at(-1)![1]).not.toMatchObject(noStore)
    }
  )

  it("does not bring back a comment that was already deleted", async () => {
    const server = fakeServer(3)
    const view = await open()
    await view.post("mine")
    server.down = true
    vi.mocked(api.delete).mockRejectedValueOnce(
      new AxiosError("Not found", undefined, undefined, undefined, {
        ...respond(null),
        status: 404,
      })
    )

    await act(() => view.result.current.deleteCommentAsync(view.id("mine")))
    await view.settle()

    expect(view.texts()).toEqual(["Comment 1", "Comment 2"])
    expect(view.count()).toBe(3)
  })

  it("does not bring back a removed comment when an edit of it fails", async () => {
    const server = fakeServer(3)
    const view = await open()
    await view.post("mine")
    const id = view.id("mine")
    server.remove("mine")
    await view.more()
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("Rejected"))

    await act(async () => {
      await expect(view.result.current.updateCommentAsync(id, "edited")).rejects.toThrow()
    })

    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "Comment 3"])
  })

  it.each([500, undefined])("keeps a comment whose deletion failed with %s", async (status) => {
    const server = fakeServer(3)
    const view = await open()
    await view.post("mine")
    server.down = true
    vi.mocked(api.delete).mockRejectedValueOnce(
      new AxiosError(
        "Failed",
        undefined,
        undefined,
        undefined,
        status ? { ...respond(null), status } : undefined
      )
    )

    await act(async () => {
      await expect(view.result.current.deleteCommentAsync(view.id("mine"))).rejects.toThrow()
    })

    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "mine"])
  })

  // A read lands while the post is on its way, and the one after it fails.
  async function postAcrossARead(
    stored: "before the read" | "after the read",
    { loaded = 3, removed = "" } = {}
  ) {
    const server = fakeServer(loaded)
    const view = await open()
    const response = deferred<AxiosResponse<NewsComment>>()
    vi.mocked(api.post).mockReturnValueOnce(response.promise)
    let outcome!: Promise<unknown>
    await act(async () => {
      outcome = view.result.current.addComment("mine")
    })
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce())
    const early = stored === "before the read" ? server.add("mine") : undefined
    server.remove(removed)
    await act(() => view.client.refetchQueries({ queryKey: KEY }))
    server.down = true
    await act(async () => {
      response.resolve(respond(early ?? server.add("mine")))
      await outcome
    })
    await view.settle()
    return view
  }

  it("counts a confirmed comment that the last read missed", async () => {
    const view = await postAcrossARead("after the read")

    expect(view.texts()).toEqual(["Comment 1", "Comment 2", "mine"])
    expect(view.count()).toBe(4)
  })

  it("does not count twice a comment the last read already counted", async () => {
    const view = await postAcrossARead("before the read")

    expect(view.count()).toBe(4)
  })

  it("keeps the count when a read lists the comment and someone else's is gone", async () => {
    const view = await postAcrossARead("before the read", {
      loaded: 1,
      removed: "Comment 1",
    })

    expect(view.count()).toBe(1)
  })

  it("counts a confirmed comment once when nothing was read while it was sent", async () => {
    const server = fakeServer(3)
    const view = await open()
    vi.mocked(api.post).mockImplementationOnce(async () => {
      server.down = true
      return respond(server.add("mine"))
    })

    await view.post("mine")

    expect(view.count()).toBe(4)
  })

  it("lists a comment posted before the comments arrived", async () => {
    const server = fakeServer(3)
    server.get.mockReturnValueOnce(new Promise<never>(() => {}))
    const client = new QueryClient()
    const hook = renderHook(() => useNewsInteraction(NEWS_ID), {
      wrapper: ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    })
    const posted = deferred<AxiosResponse<NewsComment>>()
    vi.mocked(api.post).mockReturnValueOnce(posted.promise)
    let outcome!: Promise<unknown>
    await act(async () => {
      outcome = hook.result.current.addComment("mine")
    })
    await act(() => client.refetchQueries({ queryKey: KEY }))
    server.down = true
    await act(async () => {
      posted.resolve(respond(server.add("mine")))
      await outcome
    })

    await waitFor(() =>
      expect(hook.result.current.interactions?.comments.map((c) => c.content)).toEqual([
        "Comment 1",
        "Comment 2",
        "mine",
      ])
    )
  })

  it("shows one copy when a read lists the comment before the reply comes", async () => {
    const server = fakeServer(0)
    const view = await open()
    await view.post("mine")
    const responses = [
      deferred<AxiosResponse<NewsComment>>(),
      deferred<AxiosResponse<NewsComment>>(),
    ]
    const outcomes: Promise<unknown>[] = []
    for (const response of responses) {
      vi.mocked(api.post).mockReturnValueOnce(response.promise)
      await act(async () => {
        outcomes.push(view.result.current.addComment("mine "))
      })
      await waitFor(() => expect(api.post).toHaveBeenCalledTimes(outcomes.length + 1))
    }
    const second = server.add("mine")

    await act(() => view.client.refetchQueries({ queryKey: KEY }))

    // The first one, listed before, and the two being sent: one now has its copy.
    await waitFor(() => expect(view.texts()).toEqual(["mine", "mine", "mine "]))
    server.down = true
    await act(async () => {
      responses[0]!.resolve(respond(second))
      await outcomes[0]
    })
    // Confirmed now, so its copy no longer stands for the one still being sent.
    await waitFor(() => expect(view.texts()).toEqual(["mine", "mine", "mine "]))
    server.down = false
    await act(async () => {
      responses[1]!.resolve(respond(server.add("mine")))
      await Promise.all(outcomes)
    })
    await view.settle()
    await view.more()
    expect(view.texts()).toEqual(["mine", "mine", "mine"])
  })

  it("shows the comment once while another reader's identical one is not taken for it", async () => {
    const server = fakeServer(0)
    const view = await open()
    const response = deferred<AxiosResponse<NewsComment>>()
    vi.mocked(api.post).mockReturnValueOnce(response.promise)
    await act(async () => {
      void view.result.current.addComment("mine")
    })
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce())
    server.comments.push({ ...server.add("mine"), id: commentId(80), user_id: "someone else" })
    server.comments.shift()

    await act(() => view.client.refetchQueries({ queryKey: KEY }))

    await waitFor(() => expect(view.texts()).toEqual(["mine", "mine"]))
    await act(async () => response.resolve(respond(makeComment(90, "mine"))))
  })

  it("is still below the loaded ones when the article is opened again", async () => {
    fakeServer(3)
    const first = await open()
    await first.post("mine")
    first.unmount()

    const again = await open(first.client)
    await again.reload()

    expect(again.texts()).toEqual(["Comment 1", "Comment 2", "mine"])
  })

  it("leaves nothing of it for the account that signs in next", async () => {
    const server = fakeServer(3)
    const view = await open()
    await view.post("mine")

    act(() => invalidateSessionEpoch())
    await view.reload()

    expect(server.get.mock.calls.length).toBeGreaterThan(1)
    expect(view.texts()).toEqual(["Comment 1", "Comment 2"])
    expect(JSON.stringify(view.client.getQueryData(KEY))).not.toContain("mine")
  })

  it.each(["the confirmed one", "the one still being sent"] as const)(
    "keeps a confirmed comment above one being sent by a slow device clock, %s sent first",
    async (first) => {
      fakeServer(3)
      const view = await open()
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date("2020-01-01T00:00:00Z"))
      const unsent = () => {
        vi.mocked(api.post).mockReturnValueOnce(new Promise<never>(() => {}))
        return act(async () => {
          void view.result.current.addComment("unsent")
        })
      }
      const confirmed = () => act(() => view.result.current.addComment("confirmed"))
      try {
        if (first === "the confirmed one") {
          await confirmed()
          await unsent()
        } else {
          await unsent()
          await confirmed()
        }

        await waitFor(() =>
          expect(view.texts()).toEqual(["Comment 1", "Comment 2", "confirmed", "unsent"])
        )
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it("drops a removed one once legacy pages reach the end after several pages", async () => {
    const server = fakeServer(5, true)
    const view = await open()
    await view.post("mine")
    server.remove("mine")

    await view.more()
    await view.more()

    expect(view.texts()).toEqual([1, 2, 3, 4, 5].map((index) => `Comment ${index}`))
  })

  it("shows one copy when the listed one differs only in surrounding spaces", async () => {
    const server = fakeServer(0)
    const view = await open()
    vi.mocked(api.post).mockReturnValueOnce(new Promise<never>(() => {}))
    await act(async () => {
      void view.result.current.addComment("mine")
    })
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce())
    server.add(" mine ")

    await act(() => view.client.refetchQueries({ queryKey: KEY }))

    await waitFor(() => expect(view.texts()).toEqual([" mine "]))
  })

  it("deletes a comment listed on a later page, and puts it back when that fails", async () => {
    const server = fakeServer(4)
    const view = await open()
    await view.more()
    const all = ["Comment 1", "Comment 2", "Comment 3", "Comment 4"]
    server.down = true
    const rejected = deferred<never>()
    vi.mocked(api.delete).mockReturnValueOnce(rejected.promise)
    let outcome!: Promise<unknown>
    await act(async () => {
      outcome = view.result.current.deleteCommentAsync(view.id("Comment 3"))
      outcome.catch(() => {})
    })
    await waitFor(() => expect(view.texts()).toEqual(["Comment 1", "Comment 2", "Comment 4"]))

    await act(async () => {
      rejected.reject(new Error("Rejected"))
      await expect(outcome).rejects.toThrow("Rejected")
    })
    await view.settle()

    expect(view.texts()).toEqual(all)
  })

  it.each([
    { pages: 1, loaded: 2 },
    { pages: 2, loaded: 3 },
  ])(
    "does not count the comment again when one of $pages pages already lists it",
    async ({ pages, loaded }) => {
      const server = fakeServer(loaded)
      const view = await open()
      if (pages === 2) await view.more()
      const response = deferred<AxiosResponse<NewsComment>>()
      vi.mocked(api.post).mockReturnValueOnce(response.promise)
      let outcome!: Promise<unknown>
      await act(async () => {
        outcome = view.result.current.addComment("mine")
      })
      await waitFor(() => expect(api.post).toHaveBeenCalledOnce())
      const stored = server.add("mine")
      server.remove("Comment 1")
      await act(() => view.client.refetchQueries({ queryKey: KEY }))
      server.down = true
      await act(async () => {
        response.resolve(respond(stored))
        await outcome
      })
      await view.settle()

      expect(view.count()).toBe(loaded)
    }
  )

  it("does not write a post answered after the session has ended", async () => {
    const server = fakeServer(1)
    const view = await open()
    const response = deferred<AxiosResponse<NewsComment>>()
    vi.mocked(api.post).mockReturnValueOnce(response.promise)
    let outcome!: Promise<unknown>
    await act(async () => {
      outcome = view.result.current.addComment("mine")
    })
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce())
    server.down = true
    act(() => invalidateSessionEpoch())

    const stored = makeComment(90, "mine")
    await act(async () => {
      response.resolve(respond(stored))
      await outcome
    })

    expect(JSON.stringify(view.client.getQueryData(KEY))).not.toContain(stored.id)
  })

  const readCachedPage = (client: QueryClient) =>
    client.getQueryData<{ pages: Array<{ pendingComments?: string[]; comments_count?: number }> }>(
      KEY
    )?.pages[0]

  it("removes the optimistic id from pendingComments when a post succeeds without reloading comments", async () => {
    const posted = deferred<AxiosResponse<NewsComment>>()
    const post = vi.spyOn(api, "post").mockReturnValueOnce(posted.promise)
    const get = vi.spyOn(api, "get")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const hook = renderHook(
      () =>
        useNewsInteraction(NEWS_ID, {
          initialData: { likes_count: 0, comments_count: 1 },
          loadComments: false,
        }),
      {
        wrapper: ({ children }: PropsWithChildren) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      }
    )
    let outcome!: Promise<unknown>
    try {
      await act(async () => {
        outcome = hook.result.current.addComment("mine")
      })
      await waitFor(() => expect(post).toHaveBeenCalledOnce())

      const before = readCachedPage(client)
      const optimisticId = before?.pendingComments?.[0]
      expect(optimisticId?.startsWith(OPTIMISTIC_COMMENT_ID_PREFIX)).toBe(true)
      expect(before?.comments_count).toBe(2)

      await act(async () => {
        posted.resolve(respond(makeComment(90, "mine")))
        await outcome
      })

      const after = readCachedPage(client)
      expect(after?.comments_count).toBe(2)
      expect(after?.pendingComments ?? []).not.toContain(optimisticId)
      expect(after?.pendingComments ?? []).toEqual([])
      expect(hook.result.current.interactions?.comments.map((c) => c.content)).toEqual(["mine"])
      expect(get).not.toHaveBeenCalled()
    } finally {
      posted.resolve(respond(makeComment(90, "mine")))
      hook.unmount()
      client.clear()
    }
  })

  it("removes only the failed comment id from pendingComments while keeping other pending posts", async () => {
    const first = deferred<AxiosResponse<NewsComment>>()
    const second = deferred<AxiosResponse<NewsComment>>()
    const post = vi
      .spyOn(api, "post")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const get = vi.spyOn(api, "get")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const hook = renderHook(
      () =>
        useNewsInteraction(NEWS_ID, {
          initialData: { likes_count: 0, comments_count: 1 },
          loadComments: false,
        }),
      {
        wrapper: ({ children }: PropsWithChildren) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      }
    )
    let firstOutcome!: Promise<unknown>
    let secondOutcome!: Promise<unknown>
    try {
      await act(async () => {
        firstOutcome = hook.result.current.addComment("first")
        void firstOutcome.catch(() => {})
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
      await act(async () => {
        secondOutcome = hook.result.current.addComment("second")
        void secondOutcome.catch(() => {})
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2))

      const before = readCachedPage(client)
      const [firstId, secondId] = before?.pendingComments ?? []
      expect(firstId?.startsWith(OPTIMISTIC_COMMENT_ID_PREFIX)).toBe(true)
      expect(secondId?.startsWith(OPTIMISTIC_COMMENT_ID_PREFIX)).toBe(true)
      expect(firstId).not.toBe(secondId)
      expect(before?.comments_count).toBe(3)

      await act(async () => {
        first.reject(new Error("Network Error"))
        await expect(firstOutcome).rejects.toThrow("Network Error")
      })

      const afterFirstFailure = readCachedPage(client)
      expect(afterFirstFailure?.comments_count).toBe(2)
      expect(afterFirstFailure?.pendingComments ?? []).not.toContain(firstId)
      expect(afterFirstFailure?.pendingComments ?? []).toContain(secondId)

      await act(async () => {
        second.reject(new Error("Network Error"))
        await expect(secondOutcome).rejects.toThrow("Network Error")
      })

      const afterSecondFailure = readCachedPage(client)
      expect(afterSecondFailure?.comments_count).toBe(1)
      expect(afterSecondFailure?.pendingComments ?? []).toEqual([])
      expect(get).not.toHaveBeenCalled()
    } finally {
      first.resolve(respond(makeComment(91, "first")))
      second.resolve(respond(makeComment(92, "second")))
      hook.unmount()
      client.clear()
    }
  })
})
