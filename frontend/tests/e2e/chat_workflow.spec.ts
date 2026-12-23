import { expect, test } from "./test"
import AxeBuilder from "@axe-core/playwright"
import { useMockApi } from "./utils/mockApi"

// Shared fixtures used across route handlers.
const CURRENT_USER_ID = "lhci-mock-user"
const OTHER_USER_ID = "00000000-0000-4000-8000-000000000002"
const CHAT_ID = "00000000-0000-4000-8000-000000000001"
const apiPathMatches = (url: URL, path: string) =>
  url.pathname === path || url.pathname === path.replace("/api/", "/api/v1/")

const CHAT_COLLECTION_MATCH = (url: URL) => apiPathMatches(url, "/api/chats")
const chatDetailMatch = (url: URL) => apiPathMatches(url, `/api/chats/${CHAT_ID}`)
const chatMessagesMatch = (url: URL) => apiPathMatches(url, `/api/chats/${CHAT_ID}/messages`)
const chatReadMatch = (url: URL) => apiPathMatches(url, `/api/chats/${CHAT_ID}/read`)
const chatTypingMatch = (url: URL) => apiPathMatches(url, `/api/chats/${CHAT_ID}/typing`)
const chatReactionsMatch = (url: URL) => {
  const base = `/api/chats/${CHAT_ID}/messages/`
  const v1Base = base.replace("/api/", "/api/v1/")
  return (
    (url.pathname.startsWith(base) || url.pathname.startsWith(v1Base)) &&
    url.pathname.endsWith("/reactions")
  )
}
const chatForwardMatch = (url: URL) => apiPathMatches(url, `/api/chats/${CHAT_ID}/forward`)

const makeUser = (user: { id: string; email: string; full_name: string }) => ({
  ...user,
  role: "student",
  group_id: null,
  avatar_url: null,
  avatar_url_optimized: null,
  cover_url: null,
  cover_url_optimized: null,
  profile_detail: null,
  education_path: null,
  preferences: null,
  is_active: true,
  mfa_required: false,
  mfa_default_method: null,
  mfa_last_verified_at: null,
  recovery_codes_left: 0,
  totp_enrollments: [],
})

const CURRENT_USER = makeUser({
  id: CURRENT_USER_ID,
  email: "student@example.com",
  full_name: "Иван Иванов",
})

const OTHER_USER = makeUser({
  id: OTHER_USER_ID,
  email: "other@example.com",
  full_name: "Other User",
})

const asChatUser = ({
  id,
  email,
  full_name,
  avatar_url,
  is_active,
}: ReturnType<typeof makeUser>) => ({ id, email, full_name, avatar_url, is_active })

const DM_CHAT = {
  id: CHAT_ID,
  chat_type: "dm",
  name: null,
  created_by: null,
  participants: [CURRENT_USER, OTHER_USER],
  last_message: {
    id: "msg-uuid-1",
    chat_id: CHAT_ID,
    sender_id: OTHER_USER_ID,
    content: "Привет! Как дела?",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    read_status: false,
  },
  unread_count: 1,
  created_at: new Date(Date.now() - 3_600_000).toISOString(),
  updated_at: new Date(Date.now() - 60_000).toISOString(),
}

const INITIAL_MESSAGE = {
  id: "msg-uuid-1",
  chat_id: CHAT_ID,
  sender_id: OTHER_USER_ID,
  content: "Привет! Как дела?",
  created_at: new Date(Date.now() - 60_000).toISOString(),
  read_status: false,
  sender: OTHER_USER,
  reactions: [],
}

test.describe("Messenger Chat Workflow", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "chromium-only by design")

  test.use({ serviceWorkers: "block" })

  test("runs full DM chat workflow: open chat → send → receive via WS → react → reply → forward → read receipt", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true
    })

    // 1. Setup global mock API (auth, profile, news, schedule, etc.)
    const mock = await useMockApi(page, { authenticated: true, language: "ru" })
    // Participants and authors carry only the fields the chat API returns.
    const current = asChatUser({ ...CURRENT_USER, id: mock.state.profile.id })
    const other = asChatUser(OTHER_USER)
    const dmChat = { ...DM_CHAT, participants: [current, other] }

    // 2. Override chat-specific routes BEFORE navigation so they are in place
    //    when React Query fires its initial fetch.

    // GET  /api/chats        → list with one DM chat
    // POST /api/chats        → create (unused in DM flow)
    await page.route(CHAT_COLLECTION_MATCH, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ items: [dmChat], has_more: false, next_cursor: null }),
        })
      } else {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(dmChat),
        })
      }
    })

    await page.route(chatDetailMatch, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...dmChat, unread_count: 0 }),
      })
    })

    const reactionRequests: Array<{ url: string; emoji?: string }> = []
    const forwardRequests: Array<{ source_chat_id?: string; message_ids?: string[] }> = []
    const sentPayloads: Array<{ content?: string; reply_to_id?: string | null }> = []
    let sentCounter = 0

    await page.route(chatMessagesMatch, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            items: [{ ...INITIAL_MESSAGE, sender: other }],
            has_more: false,
            next_cursor: null,
          }),
        })
      } else {
        // POST — send message or reply
        const rawBody = route.request().postData() ?? ""
        let content = "Привет от Ивана!"
        let replyToId: string | null = null
        if (rawBody.trim().startsWith("{")) {
          const parsed = JSON.parse(rawBody) as { content?: string; reply_to_id?: string | null }
          content = parsed.content ?? content
          replyToId = parsed.reply_to_id ?? null
        } else {
          const contentMatch = rawBody.match(/name="content"\r\n\r\n([\s\S]*?)\r\n/)
          if (contentMatch?.[1]) content = contentMatch[1]
          const replyMatch = rawBody.match(/name="reply_to_message_id"\r\n\r\n([\s\S]*?)\r\n/)
          if (replyMatch?.[1]) replyToId = replyMatch[1]
        }
        sentCounter += 1
        sentPayloads.push({ content, reply_to_id: replyToId })
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id: sentCounter === 1 ? "msg-uuid-sent" : `msg-uuid-sent-${sentCounter}`,
            chat_id: CHAT_ID,
            sender_id: current.id,
            content,
            reply_to: replyToId
              ? {
                  id: replyToId,
                  content: INITIAL_MESSAGE.content,
                  sender_id: OTHER_USER_ID,
                  sender_name: OTHER_USER.full_name,
                  deleted_at: null,
                }
              : null,
            created_at: new Date().toISOString(),
            read_status: false,
            sender: current,
            reactions: [],
          }),
        })
      }
    })

    await page.route(chatReadMatch, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "ok" }),
      })
    })

    await page.route(chatTypingMatch, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "ok" }),
      })
    })

    await page.route(chatReactionsMatch, async (route) => {
      const emoji = /name="emoji"\r\n\r\n([\s\S]*?)\r\n/.exec(route.request().postData() ?? "")?.[1]
      reactionRequests.push({ url: route.request().url(), emoji })
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "ok" }),
      })
    })

    await page.route(chatForwardMatch, async (route) => {
      const parsed = JSON.parse(route.request().postData() ?? "{}") as {
        source_chat_id?: string
        message_ids?: string[]
      }
      forwardRequests.push(parsed)
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: "msg-uuid-forwarded",
            chat_id: CHAT_ID,
            sender_id: current.id,
            content: "Привет! Как дела?",
            forwarded_from_name: "Other User",
            created_at: new Date().toISOString(),
            read_status: false,
            sender: current,
            reactions: [],
          },
        ]),
      })
    })

    // 3. Inject mock WebSocket — replaces the real WS connection so the test
    //    controls inbound frames explicitly, removing the 404-on-ws-hub dependency.
    await page.addInitScript(() => {
      class MockWebSocket {
        url: string
        readyState: number
        onopen?: () => void
        onclose?: () => void
        onmessage?: (event: { data: string }) => void
        static OPEN = 1

        constructor(url: string) {
          this.url = url
          this.readyState = 0 // CONNECTING
          const store = window as unknown as Window & { MockWebSocketInstances?: MockWebSocket[] }
          store.MockWebSocketInstances ??= []
          store.MockWebSocketInstances.push(this)
          // Simulate async open so the app has time to attach handlers.
          setTimeout(() => {
            this.readyState = 1 // OPEN
            this.onopen?.()
          }, 50)
        }

        send(_data: string) {
          // No-op: send is observed but not acted upon in the test.
        }

        close() {
          this.readyState = 3
          this.onclose?.()
        }

        triggerMessage(data: unknown) {
          this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) })
        }
      }
      ;(
        window as unknown as Window & { MockWebSocketInstances: MockWebSocket[] }
      ).MockWebSocketInstances = []
      ;(window as Window & { WebSocket: unknown }).WebSocket = MockWebSocket
    })

    // 4. Navigate to messenger
    await page.goto("/messenger", { waitUntil: "domcontentloaded", timeout: 30_000 })

    // 5. Sidebar accessibility scan (before any interaction)
    const a11ySidebar = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .disableRules(["color-contrast", "color-contrast-enhanced"])
      .analyze()
    expect(a11ySidebar.violations).toEqual([])

    // 6. "Other User" DM should appear in the contact list sidebar.
    //    chatDisplayInfo resolves the DM name to the other participant's full_name.
    await expect(page.getByText("Other User")).toBeVisible({ timeout: 10_000 })

    // 7. Click the chat row to open the conversation.
    await page.getByText("Other User").first().click()
    await expect(page).toHaveURL(new RegExp(`messenger/${CHAT_ID}`), { timeout: 10_000 })

    // 8. Wait for the initial message to render in the chat window.
    const chatLog = page.getByRole("log", { name: /Сообщения чата/i })
    await expect(chatLog.getByText("Привет! Как дела?")).toBeVisible({ timeout: 10_000 })

    // 8b. "View profile" opens from the participant the chat already carries.
    //     The API has no GET /users/{id}, so no request for the peer may go out.
    const peerProfileRequests: string[] = []
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith(`/users/${OTHER_USER_ID}`)) {
        peerProfileRequests.push(request.url())
      }
    })
    await page
      .getByRole("heading", { level: 2, name: OTHER_USER.full_name })
      .locator("xpath=ancestor::button")
      .click()
    const profileDialog = page.getByRole("dialog", { name: OTHER_USER.full_name })
    await expect(profileDialog).toBeVisible({ timeout: 5_000 })
    await expect(profileDialog.locator('[data-status="online"]')).toBeVisible()
    await profileDialog.getByRole("button", { name: "Закрыть" }).click()
    await expect(profileDialog).toBeHidden({ timeout: 5_000 })
    expect(peerProfileRequests).toEqual([])

    // 9. Type and send a message.
    await page.fill("#chat-message-input", "Привет от Ивана!")
    await page.click("#chat-send-btn")

    // The sent message should appear (optimistic or from API response).
    await expect(chatLog.getByText("Привет от Ивана!")).toBeVisible({ timeout: 10_000 })
    expect(sentPayloads).toEqual([{ content: "Привет от Ивана!", reply_to_id: null }])

    // 10. Simulate an inbound WebSocket frame (new message from Other User).
    await page.evaluate(
      ({ chatId, otherUserId }) => {
        type MockWebSocketInstance = { triggerMessage?: (data: unknown) => void }
        const instances =
          (window as Window & { MockWebSocketInstances?: MockWebSocketInstance[] })
            .MockWebSocketInstances ?? []
        const ws = instances[instances.length - 1]
        ws?.triggerMessage?.({
          type: "new_message",
          chat_id: chatId,
          message: {
            id: "00000000-0000-4000-8000-000000000012",
            chat_id: chatId,
            sender_id: otherUserId,
            content: "Рад слышать! Ответ получен.",
            created_at: new Date().toISOString(),
            read_status: false,
            sender: {
              id: otherUserId,
              email: "other@example.com",
              full_name: "Other User",
              role: "student",
              is_active: true,
            },
            reactions: [],
          },
        })
      },
      { chatId: CHAT_ID, otherUserId: OTHER_USER_ID }
    )

    await expect(chatLog.getByText("Рад слышать! Ответ получен.")).toBeVisible({
      timeout: 10_000,
    })

    // 11. Accessibility scan in the active chat area.
    const a11yChat = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .disableRules(["color-contrast", "color-contrast-enhanced"])
      .analyze()
    expect(a11yChat.violations).toEqual([])

    // 11b. Reaction workflow — add 👍 to a message and verify POST /reactions + pill render.
    const addReactionBtn = page.getByLabel("Добавить реакцию").first()
    await expect(addReactionBtn).toBeVisible({ timeout: 8_000 })
    await addReactionBtn.click()
    const thumbsUpOption = page.getByLabel("Отреагировать 👍")
    await expect(thumbsUpOption).toBeVisible({ timeout: 5_000 })
    await thumbsUpOption.click()
    await expect
      .poll(() =>
        reactionRequests.map(({ url, emoji }) => ({ path: new URL(url).pathname, emoji }))
      )
      .toEqual([
        { path: `/api/v1/chats/${CHAT_ID}/messages/${INITIAL_MESSAGE.id}/reactions`, emoji: "👍" },
      ])
    await expect(page.getByRole("button", { name: "Переключить реакцию 👍, 1" })).toBeVisible({
      timeout: 8_000,
    })

    // 12. Reply workflow — open reply preview, submit a reply, and verify parent attribution.
    const replyBtn = page.getByLabel("Ответить").first()
    await expect(replyBtn).toBeVisible({ timeout: 8_000 })
    await replyBtn.click()
    await expect(page.getByText(/Ответ:/)).toBeVisible({ timeout: 5_000 })
    await page.fill("#chat-message-input", "Ответ Ивана на приветствие")
    await page.click("#chat-send-btn")
    await expect
      .poll(() =>
        sentPayloads.some(
          (payload) =>
            payload.content === "Ответ Ивана на приветствие" &&
            payload.reply_to_id === INITIAL_MESSAGE.id
        )
      )
      .toBe(true)
    await expect(chatLog.getByText("Ответ Ивана на приветствие")).toBeVisible({ timeout: 8_000 })

    // 13. Forward workflow — open ForwardModal, pick destination chat, and assert POST /forward.
    const forwardBtn = page.getByLabel("Переслать").first()
    await expect(forwardBtn).toBeVisible({ timeout: 8_000 })
    await forwardBtn.click()

    const forwardDialog = page.getByRole("dialog", { name: "Переслать в…" })
    await expect(forwardDialog).toBeVisible({ timeout: 8_000 })
    await forwardDialog.getByRole("button", { name: /Other User/ }).click()
    await expect
      .poll(() => forwardRequests)
      .toEqual([{ source_chat_id: CHAT_ID, message_ids: [INITIAL_MESSAGE.id] }])
    await expect(forwardDialog).not.toBeVisible({ timeout: 8_000 })

    // 14. Read-receipt WebSocket frame — verify sent checkmark upgrades to read checkmark.
    await expect(chatLog.getByRole("img", { name: "Отправлено" }).first()).toBeVisible({
      timeout: 5_000,
    })
    await page.evaluate(
      ({ chatId, otherUserId }) => {
        type MockWebSocketInstance = { triggerMessage?: (data: unknown) => void }
        const instances =
          (window as Window & { MockWebSocketInstances?: MockWebSocketInstance[] })
            .MockWebSocketInstances ?? []
        const ws = instances[instances.length - 1]
        ws?.triggerMessage?.({
          type: "read",
          chat_id: chatId,
          user_id: otherUserId,
          read_at: new Date().toISOString(),
        })
      },
      { chatId: CHAT_ID, otherUserId: OTHER_USER_ID }
    )

    await expect(chatLog.getByRole("img", { name: "Прочитано получателем" }).first()).toBeVisible({
      timeout: 8_000,
    })
  })
})

test.describe("Messenger basic mocked smoke", () => {
  test.use({ serviceWorkers: "block" })

  test("opens a direct conversation and sends a message", async ({ page }, testInfo) => {
    if (testInfo.project.name === "firefox" || testInfo.project.name === "webkit") {
      await page.setViewportSize({ width: 1280, height: 720 })
      expect(await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({
        width: 1280,
        height: 720,
      })
    }
    await page.addInitScript(() => {
      ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true
    })
    const mock = await useMockApi(page, { authenticated: true, language: "ru" })
    const current = {
      id: mock.state.profile.id,
      email: CURRENT_USER.email,
      full_name: CURRENT_USER.full_name,
      avatar_url: CURRENT_USER.avatar_url,
      is_active: CURRENT_USER.is_active,
    }
    const other = {
      id: OTHER_USER.id,
      email: OTHER_USER.email,
      full_name: OTHER_USER.full_name,
      avatar_url: OTHER_USER.avatar_url,
      is_active: OTHER_USER.is_active,
    }
    const chat = { ...DM_CHAT, participants: [current, other] }
    const initialMessage = { ...INITIAL_MESSAGE, sender: other }
    const sentText = "mocked message"
    let sentBodyMatched = false

    await page.route(CHAT_COLLECTION_MATCH, async (route) => {
      if (route.request().method() !== "GET") return route.fallback()
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: [chat], has_more: false, next_cursor: null }),
      })
    })
    await page.route(chatDetailMatch, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...chat, unread_count: 0 }),
      })
    )
    await page.route(chatMessagesMatch, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ items: [initialMessage], has_more: false, next_cursor: null }),
        })
        return
      }
      if (route.request().method() !== "POST") return route.fallback()
      sentBodyMatched = (route.request().postData() ?? "").includes(
        `name="content"\r\n\r\n${sentText}\r\n`
      )
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "msg-uuid-sent",
          chat_id: CHAT_ID,
          sender_id: current.id,
          content: sentText,
          created_at: new Date().toISOString(),
          read_status: false,
          sender: current,
          reactions: [],
        }),
      })
    })
    await page.route(chatReadMatch, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"status":"ok"}' })
    )
    await page.route(chatTypingMatch, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"status":"ok"}' })
    )

    await page.goto("/messenger", { waitUntil: "domcontentloaded", timeout: 30_000 })
    await expect(page.getByText("Other User").first()).toBeVisible({ timeout: 10_000 })
    await page.getByText("Other User").first().click()
    await expect(page).toHaveURL(new RegExp(`messenger/${CHAT_ID}`), { timeout: 10_000 })
    const chatLog = page.getByRole("log", { name: /Сообщения чата/i })
    await expect(chatLog.getByText("Привет! Как дела?")).toBeVisible({ timeout: 10_000 })
    // The chat opened with one unread message: the divider precedes it.
    const unreadDivider = chatLog.getByRole("separator", { name: "Непрочитанные сообщения" })
    await expect(unreadDivider).toBeVisible()
    await page.fill("#chat-message-input", sentText)
    await page.click("#chat-send-btn")
    await expect.poll(() => sentBodyMatched).toBe(true)
    await expect(chatLog.getByText(sentText).first()).toBeVisible({ timeout: 10_000 })
    // Sending does not move or drop the divider of this visit.
    await expect(chatLog.getByRole("separator")).toHaveCount(1)
    await expect(unreadDivider).toBeVisible()

    // "View profile" opens from the participant the chat already carries. The API
    // has no GET /users/{id}, so no request for the peer may go out.
    const peerProfileRequests: string[] = []
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith(`/users/${OTHER_USER_ID}`)) {
        peerProfileRequests.push(request.url())
      }
    })
    await page
      .getByRole("heading", { level: 2, name: OTHER_USER.full_name })
      .locator("xpath=ancestor::button")
      .click()
    const profileDialog = page.getByRole("dialog", { name: OTHER_USER.full_name })
    await expect(profileDialog).toBeVisible({ timeout: 5_000 })
    await profileDialog.getByRole("button", { name: "Закрыть" }).click()
    await expect(profileDialog).toBeHidden({ timeout: 5_000 })
    expect(peerProfileRequests).toEqual([])
  })

  test("names group authors and marks where unread messages begin", async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true
    })
    const mock = await useMockApi(page, { authenticated: true, language: "ru" })
    const member = (id: string, fullName: string) => ({
      id,
      email: `${id}@example.test`,
      full_name: fullName,
      avatar_url: null,
      is_active: true,
    })
    const me = member(mock.state.profile.id, CURRENT_USER.full_name)
    const anna = member("00000000-0000-4000-8000-000000000201", "Анна Петрова")
    const boris = member("00000000-0000-4000-8000-000000000202", "Борис Смирнов")
    const groupId = "00000000-0000-4000-8000-000000000301"
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    const message = (
      index: number,
      sender: ReturnType<typeof member>,
      content: string,
      minutes: number
    ) => ({
      id: `00000000-0000-4000-a000-${String(index).padStart(12, "0")}`,
      chat_id: groupId,
      sender_id: sender.id,
      content,
      created_at: minutesAgo(minutes),
      read_status: false,
      sender,
      reactions: [],
    })
    const history = [
      message(1, anna, "Добрый день всем", 30),
      message(2, me, "Привет!", 29),
      message(3, anna, "Напоминаю про дедлайн", 10),
      message(4, anna, "Он в пятницу", 9),
      message(5, boris, "Спасибо, понял", 8),
    ]
    const group = {
      id: groupId,
      chat_type: "group",
      name: "Курсовой проект",
      created_by: anna.id,
      participants: [me, anna, boris],
      last_message: history.at(-1),
      unread_count: 3,
      created_at: minutesAgo(600),
      updated_at: minutesAgo(8),
    }
    const groupPath = (url: URL, suffix = "") =>
      apiPathMatches(url, `/api/chats/${groupId}${suffix}`)

    await page.route(CHAT_COLLECTION_MATCH, async (route) => {
      if (route.request().method() !== "GET") return route.fallback()
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: [group], has_more: false, next_cursor: null }),
      })
    })
    await page.route(
      (url) => groupPath(url),
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ...group, unread_count: 0, read_receipts: [] }),
        })
    )
    await page.route(
      (url) => groupPath(url, "/messages"),
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ items: history, has_more: false, next_cursor: null }),
        })
    )
    await page.route(
      (url) => groupPath(url, "/read") || groupPath(url, "/typing"),
      (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: '{"status":"ok"}' })
    )

    await page.goto("/messenger", { waitUntil: "domcontentloaded", timeout: 30_000 })
    await page.getByText("Курсовой проект").first().click()
    await expect(page).toHaveURL(new RegExp(`messenger/${groupId}`), { timeout: 10_000 })
    const chatLog = page.getByRole("log", { name: /Сообщения чата/i })
    await expect(chatLog.getByText("Спасибо, понял")).toBeVisible({ timeout: 10_000 })

    // Three peer messages were unread: the divider sits between the reader's
    // reply and the first of them.
    const divider = chatLog.getByRole("separator", { name: "Непрочитанные сообщения" })
    await expect(divider).toBeVisible()
    const follows = (earlier: string, later: string) =>
      page.evaluate(
        ({ first, second }) => {
          const log = document.querySelector('[role="log"]')!
          const find = (text: string) =>
            [...log.querySelectorAll("*")].find(
              (node) => node.textContent === text || node.getAttribute("aria-label") === text
            )!
          return Boolean(
            find(first).compareDocumentPosition(find(second)) & Node.DOCUMENT_POSITION_FOLLOWING
          )
        },
        { first: earlier, second: later }
      )
    expect(await follows("Привет!", "Непрочитанные сообщения")).toBe(true)
    expect(await follows("Непрочитанные сообщения", "Напоминаю про дедлайн")).toBe(true)

    // Each member's run opens with their visible name; a run's later message
    // and the reader's own reply are attributed for screen readers only.
    const row = (text: string) =>
      chatLog
        .getByText(text, { exact: true })
        .locator(
          "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
        )
    for (const [text, name] of [
      ["Добрый день всем", "Анна Петрова"],
      ["Напоминаю про дедлайн", "Анна Петрова"],
      ["Спасибо, понял", "Борис Смирнов"],
    ] as const) {
      const label = row(text).getByText(name, { exact: true })
      await expect(label).toBeVisible()
      await expect(label).not.toHaveClass(/\bsr-only\b/u)
    }
    await expect(row("Он в пятницу").getByText("Анна Петрова", { exact: true })).toHaveClass(
      /\bsr-only\b/u
    )
    await expect(row("Привет!").getByText("Вы", { exact: true })).toHaveClass(/\bsr-only\b/u)

    if (testInfo.project.name !== "mobile-webkit") {
      const a11yChat = await new AxeBuilder({ page })
        .include('[role="log"]')
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze()
      expect(a11yChat.violations).toEqual([])
    }
  })

  test("opens a linked chat at its unread messages and reads it only after counting them", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true
    })
    const mock = await useMockApi(page, { authenticated: true, language: "ru" })
    const current = {
      id: mock.state.profile.id,
      email: CURRENT_USER.email,
      full_name: CURRENT_USER.full_name,
      avatar_url: null,
      is_active: true,
    }
    const other = {
      id: OTHER_USER.id,
      email: OTHER_USER.email,
      full_name: OTHER_USER.full_name,
      avatar_url: null,
      is_active: true,
    }
    // Forty messages, the last twenty unread: more than one screen follows the divider.
    const TOTAL = 40
    const UNREAD = 20
    const text = (index: number) => `Сообщение номер ${index}`
    const history = Array.from({ length: TOTAL }, (_, offset) => {
      const index = offset + 1
      return {
        id: `00000000-0000-4000-b000-${String(index).padStart(12, "0")}`,
        chat_id: CHAT_ID,
        sender_id: other.id,
        content: text(index),
        created_at: new Date(Date.now() - (TOTAL - offset) * 60_000).toISOString(),
        read_status: index <= TOTAL - UNREAD,
        sender: other,
        reactions: [],
      }
    })
    // The server's count drops to zero once the chat is read, as the real one does.
    let serverUnread = UNREAD
    const chat = () => ({
      ...DM_CHAT,
      participants: [current, other],
      last_message: history.at(-1),
      unread_count: serverUnread,
    })
    const exchanges: string[] = []
    let historyServed: () => void = () => undefined
    const historyWasServed = new Promise<void>((resolve) => {
      historyServed = resolve
    })

    let historyRendered: () => void = () => undefined
    const historyWasRendered = new Promise<void>((resolve) => {
      historyRendered = resolve
    })

    await page.route(CHAT_COLLECTION_MATCH, async (route) => {
      if (route.request().method() !== "GET") return route.fallback()
      // A slow list: on a direct link the history arrives and paints first.
      await Promise.all([historyWasServed, historyWasRendered])
      exchanges.push(`list:${serverUnread}`)
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: [chat()], has_more: false, next_cursor: null }),
      })
    })
    await page.route(chatDetailMatch, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(chat()) })
    )
    await page.route(chatMessagesMatch, async (route) => {
      if (route.request().method() !== "GET") return route.fallback()
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: history, has_more: false, next_cursor: null }),
      })
      historyServed()
    })
    await page.route(chatReadMatch, (route) => {
      exchanges.push("read")
      serverUnread = 0
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: '{"status":"ok"}',
      })
    })

    await page.goto(`/messenger/${CHAT_ID}`, { waitUntil: "domcontentloaded", timeout: 30_000 })
    const chatLog = page.getByRole("log", { name: /Сообщения чата/i })
    const divider = chatLog.getByRole("separator", { name: "Непрочитанные сообщения" })
    const firstUnread = chatLog.getByText(text(TOTAL - UNREAD + 1), { exact: true })
    const latest = chatLog.getByText(text(TOTAL), { exact: true })
    await expect(chatLog).toBeVisible({ timeout: 10_000 })
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    )
    historyRendered()

    // The chat is read only after its unread count was received, so the divider survives.
    await expect(divider).toBeVisible({ timeout: 10_000 })
    await expect.poll(() => exchanges.includes("read")).toBe(true)
    const beforeRead = exchanges.slice(0, exchanges.indexOf("read"))
    expect(beforeRead.length).toBeGreaterThan(0)
    expect(new Set(beforeRead)).toEqual(new Set([`list:${UNREAD}`]))
    await expect(divider).toHaveCount(1)

    // The history opens at the divider, near the top, with the first unread
    // message in view; the latest message is still below the fold.
    await expect(divider).toBeInViewport()
    await expect(firstUnread).toBeInViewport()
    await expect(latest).not.toBeInViewport()
    await expect
      .poll(async () => {
        const [logBox, dividerBox] = await Promise.all([
          chatLog.boundingBox(),
          divider.boundingBox(),
        ])
        return logBox && dividerBox ? (dividerBox.y - logBox.y) / logBox.height : 1
      })
      .toBeLessThan(1 / 3)

    // Reopened once read, the chat has no divider and opens at its latest message.
    await page.goto("/messenger", { waitUntil: "domcontentloaded", timeout: 30_000 })
    await page.getByText("Other User").first().click()
    await expect(page).toHaveURL(new RegExp(`messenger/${CHAT_ID}`), { timeout: 10_000 })
    await expect(latest).toBeInViewport({ timeout: 10_000 })
    await expect(chatLog.getByRole("separator")).toHaveCount(0)
  })

  test("delivers mocked WebSocket messages and read receipts across desktop engines", async ({
    page,
  }, testInfo) => {
    if (testInfo.project.name === "firefox" || testInfo.project.name === "webkit") {
      await page.setViewportSize({ width: 1280, height: 720 })
    }
    await page.addInitScript(() => {
      ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true
      class MockWebSocket {
        url: string
        readyState = 0
        onopen?: () => void
        onclose?: () => void
        onmessage?: (event: { data: string }) => void
        static OPEN = 1
        constructor(url: string) {
          this.url = url
          const store = window as unknown as Window & { MockWebSocketInstances?: MockWebSocket[] }
          store.MockWebSocketInstances ??= []
          store.MockWebSocketInstances.push(this)
          setTimeout(() => {
            this.readyState = 1
            this.onopen?.()
          }, 25)
        }
        send(_data: string) {}
        close() {
          this.readyState = 3
          this.onclose?.()
        }
        triggerMessage(data: unknown) {
          this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) })
        }
      }
      ;(
        window as unknown as Window & { MockWebSocketInstances: MockWebSocket[] }
      ).MockWebSocketInstances = []
      ;(window as Window & { WebSocket: unknown }).WebSocket = MockWebSocket
    })
    // The init script above installs this test's MockWebSocket; useMockApi's
    // routed socket would replace it, so the frames below would reach nothing.
    const mock = await useMockApi(page, {
      authenticated: true,
      language: "ru",
      mockWebSocket: false,
    })
    const current = {
      id: mock.state.profile.id,
      email: CURRENT_USER.email,
      full_name: CURRENT_USER.full_name,
      avatar_url: null,
      is_active: true,
    }
    const other = {
      id: OTHER_USER.id,
      email: OTHER_USER.email,
      full_name: OTHER_USER.full_name,
      avatar_url: null,
      is_active: true,
    }
    const chat = { ...DM_CHAT, participants: [current, other], unread_count: 0 }
    await page.route(CHAT_COLLECTION_MATCH, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: [chat], has_more: false, next_cursor: null }),
      })
    )
    await page.route(chatDetailMatch, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(chat) })
    )
    await page.route(chatMessagesMatch, (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            items: [{ ...INITIAL_MESSAGE, sender: other, read_status: true }],
            has_more: false,
            next_cursor: null,
          }),
        })
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "msg-uuid-engine-reply",
          chat_id: CHAT_ID,
          sender_id: current.id,
          content: "Кросс-браузерный ответ",
          // MessageResponse carries the reply only as `reply_to`; it has no reply_to_id.
          reply_to: {
            id: INITIAL_MESSAGE.id,
            content: INITIAL_MESSAGE.content,
            sender_id: other.id,
            sender_name: other.full_name,
            deleted_at: null,
          },
          created_at: new Date().toISOString(),
          read_status: false,
          sender: current,
          reactions: [],
        }),
      })
    })
    await page.route(chatReadMatch, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"status":"ok"}' })
    )
    await page.route(chatTypingMatch, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"status":"ok"}' })
    )

    await page.goto(`/messenger/${CHAT_ID}`, { waitUntil: "domcontentloaded", timeout: 30_000 })
    const chatLog = page.getByRole("log", { name: /Сообщения чата/i })
    await expect(chatLog.getByText(INITIAL_MESSAGE.content)).toBeVisible({ timeout: 10_000 })

    await page.getByLabel("Ответить").first().click()
    await page.fill("#chat-message-input", "Кросс-браузерный ответ")
    // The optimistic bubble shows before the server stores the reply. The
    // client then caches the server's copy and refreshes the chat list; a read
    // receipt applied before that copy arrives would be lost with the bubble.
    let replyStored = false
    page.on("response", (response) => {
      if (response.request().method() === "POST" && chatMessagesMatch(new URL(response.url()))) {
        replyStored = true
      }
    })
    const stored = page.waitForRequest(
      (request) =>
        replyStored && request.method() === "GET" && CHAT_COLLECTION_MATCH(new URL(request.url()))
    )
    await page.click("#chat-send-btn")
    await expect(chatLog.getByText("Кросс-браузерный ответ")).toBeVisible({ timeout: 10_000 })
    await stored

    // The socket opens only after the asynchronous upgrade ticket; frames
    // pushed before that would reach no socket.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const instances =
            (window as Window & { MockWebSocketInstances?: Array<{ readyState: number }> })
              .MockWebSocketInstances ?? []
          return instances[instances.length - 1]?.readyState
        })
      )
      .toBe(1)
    await page.evaluate(
      ({ chatId, otherUserId }) => {
        type MockWebSocketInstance = { triggerMessage?: (data: unknown) => void }
        const instances =
          (window as Window & { MockWebSocketInstances?: MockWebSocketInstance[] })
            .MockWebSocketInstances ?? []
        const ws = instances[instances.length - 1]
        ws?.triggerMessage?.({
          type: "new_message",
          chat_id: chatId,
          message: {
            id: "00000000-0000-4000-8000-000000000099",
            chat_id: chatId,
            sender_id: otherUserId,
            content: "WS доставка подтверждена",
            created_at: new Date().toISOString(),
            read_status: false,
            sender: {
              id: otherUserId,
              email: "other@example.com",
              full_name: "Other User",
              role: "student",
              is_active: true,
            },
            reactions: [],
          },
        })
        ws?.triggerMessage?.({
          type: "read",
          chat_id: chatId,
          user_id: otherUserId,
          read_at: new Date().toISOString(),
        })
      },
      { chatId: CHAT_ID, otherUserId: OTHER_USER_ID }
    )
    await expect(chatLog.getByText("WS доставка подтверждена")).toBeVisible({ timeout: 10_000 })
    await expect(chatLog.getByRole("img", { name: "Прочитано получателем" }).first()).toBeVisible({
      timeout: 8_000,
    })
  })
})
