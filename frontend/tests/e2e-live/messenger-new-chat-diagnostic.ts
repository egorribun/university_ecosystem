import type { Page, Response } from "@playwright/test"

// Why did the new chat search find nobody? Counts and status codes only: no
// name, id, address or other text leaves the page.
const PREFIX = "UE_LIVE_RECONNECT_V1 "
const MAX_COUNT = 32
const MAX_RESPONSES = 4

type SearchResponse = { status: number; results: number | null }
type IdentityResponse = { status: number; afterDialog: boolean }
export type NewChatObservation = {
  searches: SearchResponse[]
  identity: IdentityResponse[]
  dialogOpened: () => void
}
type TestIdentity = { project: { name: string }; retry: number }

const bounded = (count: number): number => Math.min(count, MAX_COUNT)

/** Record the answers the dialog depends on, from before the page is loaded. */
export function observeNewChat(page: Page): NewChatObservation {
  let opened = false
  const observation: NewChatObservation = {
    searches: [],
    identity: [],
    dialogOpened: () => {
      opened = true
    },
  }
  page.on("response", (response: Response) => {
    const url = new URL(response.url())
    if (response.request().method() !== "GET") return
    if (url.pathname === "/api/v1/users/me") {
      if (observation.identity.length < MAX_RESPONSES) {
        observation.identity.push({ status: response.status(), afterDialog: opened })
      }
      return
    }
    if (url.pathname !== "/api/v1/users" || !url.searchParams.has("full_name")) return
    if (observation.searches.length >= MAX_RESPONSES) return
    const search: SearchResponse = { status: response.status(), results: null }
    observation.searches.push(search)
    void response.json().then(
      (body: unknown) => {
        if (Array.isArray(body)) search.results = bounded(body.length)
      },
      () => undefined
    )
  })
  return observation
}

/** Write what the dialog showed when the receiver could not be picked. */
export async function reportNewChatFailure(
  page: Page,
  observation: NewChatObservation,
  receiverName: string,
  test: TestIdentity,
  write: (line: string) => void = (line) => process.stdout.write(line)
): Promise<void> {
  try {
    if (!["desktop", "mobile"].includes(test.project.name) || ![0, 1].includes(test.retry)) return
    const dialog = page.getByRole("dialog")
    const field = page.getByRole("textbox", { name: "Поиск пользователей" })
    const options = page.getByRole("option")
    // null: there is no search field; false: it no longer holds what was typed.
    const searchKept =
      (await field.count()) === 1
        ? (await field.inputValue({ timeout: 1_000 })) === receiverName
        : null
    const record = {
      schema: 5,
      scenario: "new-chat-search",
      project: test.project.name,
      attempt: test.retry,
      dialogs: bounded(await dialog.count()),
      searchKept,
      options: bounded(await options.count()),
      matching: bounded(await options.filter({ hasText: receiverName }).count()),
      alerts: bounded(await dialog.getByRole("alert").count()),
      statuses: bounded(await dialog.getByRole("status").count()),
      searches: observation.searches,
      identity: observation.identity,
    }
    write(`${PREFIX}${JSON.stringify(record)}\n`)
  } catch {
    // Reporting must never replace the assertion failure or interfere with cleanup.
  }
}
