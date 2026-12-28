import { devices, type Locator, type Page, type WebSocket } from "@playwright/test"
import { expect, loginAs, test } from "./fixtures"
import { reportLiveHttpStatus } from "./http-status-diagnostic"
import {
  armReconnectConnectivity,
  createReconnectDiagnostic,
  type ReconnectObservedSession,
} from "./messenger-reconnect-diagnostic"

const LIVE_BASE_URL = process.env.LIVE_BASE_URL
if (!LIVE_BASE_URL) {
  throw new Error("LIVE_BASE_URL must be set to the endpoint printed by scripts/live_stand.py")
}

type JsonRecord = Record<string, unknown>

function parseFrame(frame: { payload: string | Buffer }): unknown {
  try {
    const payload = frame.payload
    return JSON.parse(typeof payload === "string" ? payload : payload.toString("utf8")) as unknown
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasRoomJoin(value: unknown, room: string): boolean {
  if (Array.isArray(value)) return value.some((item) => hasRoomJoin(item, room))
  if (!isRecord(value)) return false
  if (value.type === "join" && value.room === room) return true
  return Object.values(value).some((item) => hasRoomJoin(item, room))
}

type ReceivedMessageFrame = {
  chatId: unknown
  sequence: number | null
  replayed: boolean
  message: {
    id: unknown
    chatId: unknown
    senderId: unknown
    content: unknown
    replyToId?: unknown
    forwardedFromName?: unknown
  }
}

type MessageMutationFrame =
  | {
      type: "message_edited"
      chatId: unknown
      messageId: unknown
      content: unknown
      editedAt: unknown
    }
  | {
      type: "message_deleted"
      chatId: unknown
      messageId: unknown
      deletedAt: unknown
    }

type ReactionMutationFrame = {
  type: "reaction_changed"
  chatId: unknown
  messageId: unknown
  userId: unknown
  emoji: unknown
  action: unknown
}

function findNewMessageFrames(value: unknown): ReceivedMessageFrame[] {
  if (Array.isArray(value)) return value.flatMap(findNewMessageFrames)
  if (!isRecord(value)) return []

  const payload = isRecord(value.payload) ? value.payload : value
  if (payload.type === "new_message" && isRecord(payload.message)) {
    const replyToMetadata = isRecord(payload.message.reply_to)
      ? { replyToId: payload.message.reply_to.id }
      : {}
    const forwardedFromMetadata =
      typeof payload.message.forwarded_from_name === "string"
        ? { forwardedFromName: payload.message.forwarded_from_name }
        : {}
    return [
      {
        chatId: payload.chat_id,
        sequence: typeof value.seq === "number" ? value.seq : null,
        replayed: value.replayed === true,
        message: {
          id: payload.message.id,
          chatId: payload.message.chat_id,
          senderId: payload.message.sender_id,
          content: payload.message.content,
          ...replyToMetadata,
          ...forwardedFromMetadata,
        },
      },
    ]
  }
  return Object.values(value).flatMap(findNewMessageFrames)
}

function findMessageMutationFrames(value: unknown): MessageMutationFrame[] {
  if (Array.isArray(value)) return value.flatMap(findMessageMutationFrames)
  if (!isRecord(value)) return []

  const frames: MessageMutationFrame[] = []
  if (value.type === "message_edited") {
    frames.push({
      type: "message_edited",
      chatId: value.chat_id,
      messageId: value.message_id,
      content: value.content,
      editedAt: value.edited_at,
    })
  } else if (value.type === "message_deleted") {
    frames.push({
      type: "message_deleted",
      chatId: value.chat_id,
      messageId: value.message_id,
      deletedAt: value.deleted_at,
    })
  }
  return [...frames, ...Object.values(value).flatMap(findMessageMutationFrames)]
}

function findReactionMutationFrames(value: unknown): ReactionMutationFrame[] {
  if (Array.isArray(value)) return value.flatMap(findReactionMutationFrames)
  if (!isRecord(value)) return []
  // The hub envelope repeats the event type; the event fields are in its payload.
  if (isRecord(value.payload)) return findReactionMutationFrames(value.payload)
  if (value.type === "reaction_changed") {
    return [
      {
        type: "reaction_changed",
        chatId: value.chat_id,
        messageId: value.message_id,
        userId: value.user_id,
        emoji: value.emoji,
        action: value.action,
      },
    ]
  }
  return Object.values(value).flatMap(findReactionMutationFrames)
}

type CreatedLiveMessage = { id: string; content: string }
type ReceiverSocketSession = ReconnectObservedSession
type TypingObservation = {
  text: string | null
  appearedAt: number | null
  removedAt: number | null
}
type TypingObservationWindow = Window & { __liveTypingObservation?: TypingObservation }

async function sendLiveMessage(
  page: Page,
  chatId: string,
  content: string,
  project: string
): Promise<CreatedLiveMessage> {
  const responsePromise = page.waitForResponse((response) => {
    const request = response.request()
    return (
      request.method() === "POST" &&
      new URL(response.url()).pathname === `/api/v1/chats/${chatId}/messages`
    )
  })
  await page.locator("#chat-message-input").fill(content)
  await page.locator("#chat-send-btn").click()
  const response = await responsePromise
  if (!response.ok()) {
    reportLiveHttpStatus(project, "messenger-message-send", response.status())
  }
  expect(response.ok()).toBe(true)
  const created = (await response.json()) as { id: string }
  expect(created.id).toBeTruthy()
  return { id: created.id, content }
}

async function deleteOwnedLiveMessage(
  page: Page,
  log: Locator,
  chatId: string,
  message: CreatedLiveMessage
): Promise<void> {
  const renderedMessage = log.getByText(message.content, { exact: true })
  if ((await renderedMessage.count()) === 0) return

  const row = renderedMessage.locator(
    "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
  )
  const deleteButton = row.getByRole("button", { name: "Удалить сообщение", exact: true })
  if ((await deleteButton.count()) === 0) return

  const responsePromise = page.waitForResponse((response) => {
    const request = response.request()
    return (
      request.method() === "DELETE" &&
      new URL(response.url()).pathname === `/api/v1/chats/${chatId}/messages/${message.id}`
    )
  })
  await deleteButton.click()
  const dialog = page.getByRole("alertdialog", { name: "Удалить сообщение" })
  await expect(dialog).toBeVisible()
  await dialog.getByRole("button", { name: "Удалить", exact: true }).click()
  const response = await responsePromise
  expect(response.ok()).toBe(true)
  await expect(renderedMessage).toHaveCount(0)
}

async function deleteOwnedForwardedLiveMessage(
  page: Page,
  log: Locator,
  chatId: string,
  message: CreatedLiveMessage & { forwardedFromName: string }
): Promise<void> {
  const attribution = log.getByText(`Переслано от ${message.forwardedFromName}`, { exact: true })
  let forwardedRow = attribution
    .locator(
      "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
    )
    .filter({ hasText: message.content })
  if ((await forwardedRow.count()) === 0) {
    const matchingContent = log.getByText(message.content, { exact: true })
    if ((await matchingContent.count()) < 2) return
    forwardedRow = matchingContent
      .last()
      .locator(
        "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
      )
  }

  const deleteButton = forwardedRow.getByRole("button", { name: "Удалить сообщение", exact: true })
  if ((await deleteButton.count()) === 0) return
  const responsePromise = page.waitForResponse((response) => {
    const request = response.request()
    return (
      request.method() === "DELETE" &&
      new URL(response.url()).pathname === `/api/v1/chats/${chatId}/messages/${message.id}`
    )
  })
  await deleteButton.click()
  const dialog = page.getByRole("alertdialog", { name: "Удалить сообщение" })
  await expect(dialog).toBeVisible()
  await dialog.getByRole("button", { name: "Удалить", exact: true }).click()
  const response = await responsePromise
  expect(response.ok()).toBe(true)
}

// Playwright traces can retain login request bodies. The seeded role fixtures
// are authenticated through the real UI, so this focused lane keeps them off.
test.use({ trace: "off", screenshot: "off" })

test.describe("live messenger delivery", () => {
  test("shows sent confirmation after the server accepts the message", async ({
    browser,
    page,
  }, testInfo) => {
    const mobile = testInfo.project.name === "mobile"
    const receiverContext = await browser.newContext({
      ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
      baseURL: LIVE_BASE_URL,
      locale: "ru-RU",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    })

    let ownedMessage: CreatedLiveMessage | undefined
    let ownedChatId: string | undefined
    let ownedLog: Locator | undefined
    try {
      const receiverPage = await receiverContext.newPage()
      const message = `live-enter-${crypto.randomUUID()}`

      await loginAs(page, "student")
      await loginAs(receiverPage, "teacher")
      const studentResponse = await page.request.get("/api/v1/users/me")
      expect(studentResponse.ok()).toBe(true)
      const student = (await studentResponse.json()) as { id: string; role: string }
      expect(student.role).toBe("student")

      const teacherResponse = await receiverPage.request.get("/api/v1/users/me")
      expect(teacherResponse.ok()).toBe(true)
      const teacher = (await teacherResponse.json()) as {
        id: string
        full_name: string | null
        role: string
      }
      expect(teacher.role).toBe("teacher")
      expect(teacher.full_name).toBeTruthy()
      expect(teacher.id).not.toBe(student.id)

      await page.goto("/messenger")
      await page.getByRole("button", { name: "Новый чат", exact: true }).click()
      await page.getByRole("textbox", { name: "Поиск пользователей" }).fill(teacher.full_name!)
      const teacherOption = page.getByRole("option").filter({ hasText: teacher.full_name! })
      await expect(teacherOption).toHaveCount(1)
      await teacherOption.click()
      await expect(page).toHaveURL(/\/messenger\/[^/]+\/?$/)

      const chatId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1)
      expect(chatId).toBeTruthy()
      if (!chatId) throw new Error("New direct chat route did not contain a chat id")

      ownedChatId = chatId

      let receiverSocketCount = 0
      let receiverRoomJoinCount = 0
      const receiverMessages: ReceivedMessageFrame[] = []
      receiverPage.on("websocket", (socket) => {
        receiverSocketCount += 1
        socket.on("framesent", (payload) => {
          if (hasRoomJoin(parseFrame(payload), chatId)) receiverRoomJoinCount += 1
        })
        socket.on("framereceived", (payload) => {
          const frame = parseFrame(payload)
          receiverMessages.push(...findNewMessageFrames(frame))
        })
      })

      const senderLog = page.getByRole("log", { name: /Сообщения чата/i })
      ownedLog = senderLog
      await expect(senderLog).toBeVisible()
      await receiverPage.goto(`/messenger/${chatId}`)
      const receiverLog = receiverPage.getByRole("log", { name: /Сообщения чата/i })
      await expect(receiverLog).toBeVisible()
      await expect.poll(() => receiverSocketCount).toBeGreaterThan(0)
      await expect.poll(() => receiverRoomJoinCount).toBeGreaterThan(0)

      const coarsePointer = await page.evaluate(() => matchMedia("(pointer: coarse)").matches)
      const messageResponsePromise = page.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "POST" &&
          new URL(response.url()).pathname === `/api/v1/chats/${chatId}/messages`
        )
      })
      const input = page.getByRole("textbox", { name: "Сообщение", exact: true })
      await input.fill(message)
      await input.press("Enter")
      if (coarsePointer) {
        // A touch keyboard has no Shift+Enter: Enter starts a new line and sends
        // nothing, so the draft stays and the send button sends it.
        await expect(input).toHaveValue(`${message}\n`)
        await expect(senderLog.getByText(message, { exact: true })).toHaveCount(0)
        await input.fill(message)
        await page.getByRole("button", { name: "Отправить сообщение", exact: true }).click()
      }
      const messageResponse = await messageResponsePromise
      if (!messageResponse.ok()) {
        reportLiveHttpStatus(
          testInfo.project.name,
          "messenger-message-send",
          messageResponse.status()
        )
      }
      expect(messageResponse.ok()).toBe(true)
      const created = (await messageResponse.json()) as {
        id: string
        chat_id: string
        sender_id: string
        content: string
      }
      ownedMessage = { id: created.id, content: message }
      expect(created).toMatchObject({
        chat_id: chatId,
        sender_id: student.id,
        content: message,
      })
      expect(created.id).toBeTruthy()
      expect(created.content).toBe(message)

      const senderText = senderLog.getByText(message, { exact: true })
      // Explicit budgets are contract-bound in f192ab31c; keep them tight, never inherited.
      await expect(senderText).toBeVisible({ timeout: 5_000 })
      const senderRow = senderText.locator(
        "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
      )
      await expect(
        senderRow.getByRole("img", {
          name: /^(Отправлено|Прочитано получателем|Sent|Read by recipient)$/u,
        })
      ).toBeVisible({ timeout: 10_000 })
      await expect(senderText).toHaveCount(1)

      const expectedFrame = {
        chatId,
        message: {
          id: created.id,
          chatId,
          senderId: student.id,
          content: message,
        },
      }
      await expect
        .poll(() =>
          receiverMessages.some(
            (frame) =>
              frame.chatId === expectedFrame.chatId &&
              frame.message.id === created.id &&
              frame.message.chatId === expectedFrame.message.chatId &&
              frame.message.senderId === expectedFrame.message.senderId &&
              frame.message.content === expectedFrame.message.content
          )
        )
        .toBe(true)
      expect(receiverMessages).toContainEqual(expect.objectContaining(expectedFrame))
      const renderedMessage = receiverLog.getByText(message, { exact: true })
      await expect(renderedMessage).toHaveCount(1)
      await expect(renderedMessage).toBeVisible()
    } finally {
      try {
        if (ownedLog && ownedChatId && ownedMessage) {
          await deleteOwnedLiveMessage(page, ownedLog, ownedChatId, ownedMessage)
        }
      } finally {
        await receiverContext.close()
      }
    }
  })

  test("a message is delivered, edited, and tombstoned in the other authenticated session", async ({
    browser,
    page,
  }, testInfo) => {
    const mobile = testInfo.project.name === "mobile"
    const receiverContext = await browser.newContext({
      ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
      baseURL: LIVE_BASE_URL,
      locale: "ru-RU",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    })

    const senderStyleFailures: unknown[] = []
    try {
      const receiverPage = await receiverContext.newPage()
      const message = `live-ws-${crypto.randomUUID()}`

      await loginAs(page, "student")
      await loginAs(receiverPage, "teacher")
      const studentResponse = await page.request.get("/api/v1/users/me")
      expect(studentResponse.ok()).toBe(true)
      const student = (await studentResponse.json()) as { id: string; role: string }
      expect(student.role).toBe("student")

      const teacherResponse = await receiverPage.request.get("/api/v1/users/me")
      expect(teacherResponse.ok()).toBe(true)
      const teacher = (await teacherResponse.json()) as {
        id: string
        full_name: string | null
        role: string
      }
      expect(teacher.role).toBe("teacher")
      expect(teacher.full_name).toBeTruthy()
      expect(teacher.id).not.toBe(student.id)

      await page.goto("/messenger")
      await page.getByRole("button", { name: "Новый чат", exact: true }).click()
      await page.getByRole("textbox", { name: "Поиск пользователей" }).fill(teacher.full_name!)
      const teacherOption = page.getByRole("option").filter({ hasText: teacher.full_name! })
      await expect(teacherOption).toHaveCount(1)
      await teacherOption.click()
      await expect(page).toHaveURL(/\/messenger\/[^/]+\/?$/)

      const chatId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1)
      expect(chatId).toBeTruthy()
      if (!chatId) throw new Error("New direct chat route did not contain a chat id")

      let receiverSocketCount = 0
      let receiverRoomJoinCount = 0
      const receiverMessages: ReceivedMessageFrame[] = []
      const receiverMutations: MessageMutationFrame[] = []
      receiverPage.on("websocket", (socket) => {
        receiverSocketCount += 1
        socket.on("framesent", (payload) => {
          if (hasRoomJoin(parseFrame(payload), chatId)) receiverRoomJoinCount += 1
        })
        socket.on("framereceived", (payload) => {
          const frame = parseFrame(payload)
          receiverMessages.push(...findNewMessageFrames(frame))
          receiverMutations.push(...findMessageMutationFrames(frame))
        })
      })

      const senderLog = page.getByRole("log", { name: /Сообщения чата/i })
      await expect(senderLog).toBeVisible()
      await receiverPage.goto(`/messenger/${chatId}`)
      const messageLog = receiverPage.getByRole("log", { name: /Сообщения чата/i })
      await expect(messageLog).toBeVisible()
      await expect.poll(() => receiverSocketCount).toBeGreaterThan(0)
      await expect.poll(() => receiverRoomJoinCount).toBeGreaterThan(0)

      const messageResponsePromise = page.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "POST" &&
          new URL(response.url()).pathname === `/api/v1/chats/${chatId}/messages`
        )
      })
      await page.locator("#chat-message-input").fill(message)
      await page.locator("#chat-send-btn").click()
      const messageResponse = await messageResponsePromise
      if (!messageResponse.ok()) {
        reportLiveHttpStatus(
          testInfo.project.name,
          "messenger-message-send",
          messageResponse.status()
        )
      }
      expect(messageResponse.ok()).toBe(true)
      const sentMessage = (await messageResponse.json()) as {
        id: string
        chat_id: string
        sender_id: string
        content: string
      }
      expect(sentMessage).toMatchObject({
        chat_id: chatId,
        sender_id: student.id,
        content: message,
      })
      expect(sentMessage.id).toBeTruthy()

      const expectedFrame = {
        chatId,
        message: {
          id: sentMessage.id,
          chatId,
          senderId: student.id,
          content: message,
        },
      }
      await expect
        .poll(() =>
          receiverMessages.some(
            (frame) =>
              frame.chatId === expectedFrame.chatId &&
              frame.message.id === expectedFrame.message.id &&
              frame.message.chatId === expectedFrame.message.chatId &&
              frame.message.senderId === expectedFrame.message.senderId &&
              frame.message.content === expectedFrame.message.content
          )
        )
        .toBe(true)
      expect(receiverMessages).toContainEqual(expect.objectContaining(expectedFrame))
      const renderedMessage = messageLog.getByText(message, { exact: true })
      await expect(renderedMessage).toHaveCount(1)
      await expect(renderedMessage).toBeVisible()

      const editedContent = `${message}-edited`
      const sentMessageRow = senderLog
        .getByText(message, { exact: true })
        .locator(
          "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
        )
      await expect(
        sentMessageRow.getByRole("img", {
          name: /^(Отправлено|Прочитано получателем|Sent|Read by recipient)$/u,
        })
      ).toBeVisible()
      await sentMessageRow.getByRole("button", { name: "Изменить сообщение", exact: true }).click()
      await page
        .getByRole("textbox", { name: "Изменить сообщение", exact: true })
        .fill(editedContent)
      const editResponsePromise = page.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "PATCH" &&
          new URL(response.url()).pathname === `/api/v1/chats/${chatId}/messages/${sentMessage.id}`
        )
      })
      await page.getByRole("button", { name: "Сохранить", exact: true }).click()
      const editResponse = await editResponsePromise
      expect(editResponse.ok()).toBe(true)

      await expect
        .poll(() =>
          receiverMutations.some(
            (frame) =>
              frame.type === "message_edited" &&
              frame.chatId === chatId &&
              frame.messageId === sentMessage.id &&
              frame.content === editedContent &&
              typeof frame.editedAt === "string" &&
              frame.editedAt.length > 0
          )
        )
        .toBe(true)
      await expect(messageLog.getByText(editedContent, { exact: true })).toBeVisible()
      await expect(messageLog.getByText(message, { exact: true })).toHaveCount(0)

      try {
        for (const language of ["ru", "en"] as const) {
          await page.context().addCookies([
            { name: "ue:language", value: language, url: LIVE_BASE_URL },
            { name: "ue-mode", value: "system", url: LIVE_BASE_URL },
          ])
          await page.evaluate((selectedLanguage) => {
            localStorage.setItem("ue:language", selectedLanguage)
            localStorage.setItem("ue-mode", "system")
          }, language)
          await page.goto(`/messenger/${chatId}`)
          await expect(page.locator("html")).toHaveAttribute("lang", language)

          for (const scheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme: scheme })
            await expect
              .poll(() => page.locator("html").evaluate((html) => html.dataset.colorScheme))
              .toBe(scheme)

            const localizedSenderLog = page.getByRole("log", {
              name: language === "ru" ? "Сообщения чата" : "Chat messages",
              exact: true,
            })
            const editedRow = localizedSenderLog
              .getByText(editedContent, { exact: true })
              .locator(
                "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
              )
            const bubble = editedRow.locator('[data-bubble="sent"]')
            await expect(bubble).toBeVisible()
            await expect(editedRow.locator(".text-micro.font-medium.lowercase")).toHaveText(
              language === "ru" ? "(изменено)" : "(edited)"
            )
            await page.mouse.move(0, 0)
            await page.evaluate(() => {
              const activeElement = document.activeElement
              if (activeElement instanceof HTMLElement) activeElement.blur()
            })
            await bubble.evaluate(async (element) => {
              const row = element.closest(".group") ?? element
              const opacityTransitions = row
                .getAnimations({ subtree: true })
                .filter((animation) => {
                  const transition = animation as Animation & { transitionProperty?: string }
                  return (
                    animation.playState === "running" && transition.transitionProperty === "opacity"
                  )
                })
              await Promise.all(
                opacityTransitions.map((animation) => animation.finished.catch(() => undefined))
              )
            })
            await expect
              .poll(() =>
                bubble.evaluate((element) => {
                  let opacity = 1
                  for (
                    let current: Element | null = element;
                    current;
                    current = current.parentElement
                  ) {
                    opacity *= Number.parseFloat(window.getComputedStyle(current).opacity)
                  }
                  return opacity
                })
              )
              .toBeGreaterThan(0.9995)
            const rendered = await bubble.evaluate((element) => {
              const effective = (target: Element | null) => {
                if (!target) return null
                let opacity = 1
                for (
                  let current: Element | null = target;
                  current;
                  current = current.parentElement
                ) {
                  const layer = Number.parseFloat(window.getComputedStyle(current).opacity)
                  if (!Number.isFinite(layer)) return null
                  opacity *= layer
                }
                return {
                  color: window.getComputedStyle(target).color,
                  opacity,
                }
              }
              const status = element.querySelector('[role="img"]')
              return {
                backgroundImage: window.getComputedStyle(element).backgroundImage,
                backgroundColor: window.getComputedStyle(element).backgroundColor,
                // Resolve the accent pair through the same token chain as the bubble so the
                // check follows palette retunes instead of pinning a literal colour.
                accent: (() => {
                  const probe = document.createElement("span")
                  probe.style.color = "var(--text-inverse)"
                  probe.style.backgroundColor = "var(--color-brand)"
                  element.parentElement!.appendChild(probe)
                  const resolved = {
                    color: window.getComputedStyle(probe).color,
                    background: window.getComputedStyle(probe).backgroundColor,
                  }
                  probe.remove()
                  return resolved
                })(),
                body: effective(element.querySelector("p.wrap-break-word")),
                timestamp: effective(element.querySelector(".text-micro.font-medium.tabular-nums")),
                edited: effective(element.querySelector(".text-micro.font-medium.lowercase")),
                status: effective(status?.querySelector("svg") ?? null),
                statusLabel: status?.getAttribute("aria-label") ?? null,
                actions: [...element.querySelectorAll<HTMLButtonElement>("button[aria-label]")].map(
                  (button) => {
                    const icon = button.querySelector("svg")
                    const sample = effective(icon ?? button)
                    return {
                      label: button.getAttribute("aria-label"),
                      color: sample?.color ?? "",
                      opacity: sample?.opacity ?? 0,
                    }
                  }
                ),
              }
            })
            // Flat redesign: own messages sit on the solid accent token.
            expect(rendered.backgroundImage).toBe("none")
            expect(rendered.backgroundColor).toBe(rendered.accent.background)
            for (const sample of [
              rendered.body,
              rendered.timestamp,
              rendered.edited,
              rendered.status,
            ]) {
              expect(sample).not.toBeNull()
              expect(sample?.color).toBe(rendered.accent.color)
              expect(sample?.opacity).toBeCloseTo(1, 3)
            }
            expect(rendered.statusLabel).toMatch(
              language === "ru"
                ? /^(Отправлено|Прочитано получателем)$/u
                : /^(Sent|Read by recipient)$/u
            )
            const actionLabels =
              language === "ru"
                ? ["Ответить", "Переслать", "Изменить сообщение", "Удалить сообщение"]
                : ["Reply", "Forward", "Edit message", "Delete message"]
            expect(rendered.actions.map(({ label }) => label).sort()).toEqual(
              [...actionLabels].sort()
            )
            for (const action of rendered.actions) {
              expect(action.color).toBe(rendered.accent.color)
              // Composited opacity carries float error: 0.7999992 is the specified 0.8.
              expect(action.opacity).toBeGreaterThanOrEqual(0.799)
            }
          }
        }
      } catch (error) {
        senderStyleFailures.push(error)
      } finally {
        try {
          await page.context().addCookies([
            { name: "ue:language", value: "ru", url: LIVE_BASE_URL },
            { name: "ue-mode", value: "system", url: LIVE_BASE_URL },
          ])
          await page.evaluate(() => {
            localStorage.setItem("ue:language", "ru")
            localStorage.setItem("ue-mode", "system")
          })
          await page.emulateMedia({ colorScheme: "light" })
          await page.goto(`/messenger/${chatId}`)
        } catch (restorationError) {
          senderStyleFailures.push(restorationError)
        }
      }

      if (senderStyleFailures.length === 1) throw senderStyleFailures[0]
      if (senderStyleFailures.length > 1) {
        throw new AggregateError(
          senderStyleFailures,
          "Messenger style verification and state restoration failed"
        )
      }
      const receivedEditedMessageRow = messageLog
        .getByText(editedContent, { exact: true })
        .locator(
          "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
        )
      await receivedEditedMessageRow
        .getByRole("button", { name: "Добавить реакцию", exact: true })
        .click()
      const reactionPicker = receiverPage.getByRole("group", {
        name: "Добавить реакцию",
        exact: true,
      })
      await expect(reactionPicker).toBeVisible()
      const reactionResponsePromise = receiverPage.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "POST" &&
          new URL(response.url()).pathname ===
            `/api/v1/chats/${chatId}/messages/${sentMessage.id}/reactions`
        )
      })
      await reactionPicker
        .getByRole("button", { name: "Поставить реакцию 👍", exact: true })
        .click()
      const reactionResponse = await reactionResponsePromise
      expect(reactionResponse.ok()).toBe(true)
      await expect(
        receivedEditedMessageRow.getByRole("button", {
          name: /Переключить реакцию 👍, 1/,
          exact: true,
        })
      ).toBeVisible()

      const editedMessageRow = senderLog
        .getByText(editedContent, { exact: true })
        .locator(
          "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
        )
      await editedMessageRow.getByRole("button", { name: "Удалить сообщение", exact: true }).click()
      const deleteDialog = page.getByRole("alertdialog", { name: "Удалить сообщение" })
      await expect(deleteDialog).toBeVisible()
      const deleteResponsePromise = page.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "DELETE" &&
          new URL(response.url()).pathname === `/api/v1/chats/${chatId}/messages/${sentMessage.id}`
        )
      })
      await deleteDialog.getByRole("button", { name: "Удалить", exact: true }).click()
      const deleteResponse = await deleteResponsePromise
      expect(deleteResponse.ok()).toBe(true)

      await expect
        .poll(() =>
          receiverMutations.some(
            (frame) =>
              frame.type === "message_deleted" &&
              frame.chatId === chatId &&
              frame.messageId === sentMessage.id &&
              typeof frame.deletedAt === "string" &&
              frame.deletedAt.length > 0
          )
        )
        .toBe(true)
      const editFrameIndex = receiverMutations.findIndex(
        (frame) => frame.type === "message_edited" && frame.messageId === sentMessage.id
      )
      const deleteFrameIndex = receiverMutations.findIndex(
        (frame) => frame.type === "message_deleted" && frame.messageId === sentMessage.id
      )
      expect(editFrameIndex).toBeGreaterThanOrEqual(0)
      expect(deleteFrameIndex).toBeGreaterThan(editFrameIndex)
      // The shared chat keeps earlier tombstones; this message is the newest row.
      const tombstone = messageLog.getByText("Сообщение удалено", { exact: true }).last()
      await expect(tombstone).toBeVisible()
      await expect(messageLog.getByText(editedContent, { exact: true })).toHaveCount(0)
      const tombstoneRow = tombstone.locator(
        "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
      )
      await expect(tombstoneRow).toBeVisible()
      await expect(tombstoneRow.getByRole("button", { name: /реакци/i })).toHaveCount(0)

      const [senderHistoryResponse, receiverHistoryResponse] = await Promise.all([
        page.request.get(`/api/v1/chats/${chatId}/messages?limit=50`),
        receiverPage.request.get(`/api/v1/chats/${chatId}/messages?limit=50`),
      ])
      expect(senderHistoryResponse.ok()).toBe(true)
      expect(receiverHistoryResponse.ok()).toBe(true)
      const senderHistory = (await senderHistoryResponse.json()) as {
        items: Array<{
          id: string
          content: string
          deleted_at: string | null
          reactions: Array<{ emoji: string; count: number; reacted_by_me: boolean }>
        }>
      }
      const receiverHistory = (await receiverHistoryResponse.json()) as {
        items: Array<{
          id: string
          content: string
          deleted_at: string | null
          reactions: Array<{ emoji: string; count: number; reacted_by_me: boolean }>
        }>
      }
      const senderTombstone = senderHistory.items.find((item) => item.id === sentMessage.id)
      const receiverTombstone = receiverHistory.items.find((item) => item.id === sentMessage.id)
      expect(senderTombstone).toMatchObject({ id: sentMessage.id, content: "" })
      expect(senderTombstone?.deleted_at).toBeTruthy()
      expect(receiverTombstone).toMatchObject({ id: sentMessage.id, content: "" })
      expect(receiverTombstone?.deleted_at).toBeTruthy()
      expect(senderTombstone?.reactions).toEqual([{ emoji: "👍", count: 1, reacted_by_me: false }])
      expect(receiverTombstone?.reactions).toEqual([{ emoji: "👍", count: 1, reacted_by_me: true }])
    } finally {
      await receiverContext.close()
    }
  })

  test("direct-message replay stays ordered and exactly once across receiver reconnect", async ({
    browser,
    page,
  }, testInfo) => {
    test.setTimeout(210_000)
    const mobile = testInfo.project.name === "mobile"
    const receiverContext = await browser.newContext({
      ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
      baseURL: LIVE_BASE_URL,
      locale: "ru-RU",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    })
    const createdMessages: CreatedLiveMessage[] = []
    let chatId: string | null = null
    let senderLog: Locator | null = null
    let diagnosticPage: Page | undefined
    const receiverSessions: ReceiverSocketSession[] = []
    const diagnostic = createReconnectDiagnostic(testInfo.project.name, testInfo.retry)

    try {
      const receiverPage = await receiverContext.newPage()
      diagnosticPage = receiverPage
      await loginAs(page, "student")
      await loginAs(receiverPage, "teacher")

      const studentResponse = await page.request.get("/api/v1/users/me")
      const teacherResponse = await receiverPage.request.get("/api/v1/users/me")
      expect(studentResponse.ok()).toBe(true)
      expect(teacherResponse.ok()).toBe(true)
      const student = (await studentResponse.json()) as { id: string; role: string }
      const teacher = (await teacherResponse.json()) as {
        id: string
        full_name: string | null
        role: string
      }
      expect(student.role).toBe("student")
      expect(teacher.role).toBe("teacher")
      expect(teacher.full_name).toBeTruthy()
      expect(teacher.id).not.toBe(student.id)

      await page.goto("/messenger")
      await page.getByRole("button", { name: "Новый чат", exact: true }).click()
      await page.getByRole("textbox", { name: "Поиск пользователей" }).fill(teacher.full_name!)
      const teacherOption = page.getByRole("option").filter({ hasText: teacher.full_name! })
      await expect(teacherOption).toHaveCount(1)
      await teacherOption.click()
      await expect(page).toHaveURL(/\/messenger\/[^/]+\/?$/)
      const chatIdFromRoute = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1)
      expect(chatIdFromRoute).toBeTruthy()
      if (!chatIdFromRoute) throw new Error("Direct chat route did not contain a chat id")
      chatId = chatIdFromRoute

      const receiverMessages: ReceivedMessageFrame[] = []
      receiverPage.on("websocket", (socket) => {
        const session: ReceiverSocketSession = {
          joinedChat: false,
          closed: false,
          socket,
          ordinal: diagnostic.socketCreated(),
        }
        receiverSessions.push(session)
        socket.on("framesent", (frame) => {
          if (hasRoomJoin(parseFrame(frame), chatIdFromRoute)) {
            session.joinedChat = true
            diagnostic.note("room-joined", session.ordinal)
          }
        })
        socket.on("framereceived", (frame) => {
          receiverMessages.push(...findNewMessageFrames(parseFrame(frame)))
        })
        socket.on("close", () => {
          session.closed = true
          diagnostic.note("socket-closed", session.ordinal)
        })
      })

      senderLog = page.getByRole("log", { name: /Сообщения чата/i })
      const receiverLog = receiverPage.getByRole("log", { name: /Сообщения чата/i })
      await expect(senderLog).toBeVisible()
      await receiverPage.goto(`/messenger/${chatIdFromRoute}`)
      await expect(receiverLog).toBeVisible()
      await expect.poll(() => receiverSessions.some((session) => session.joinedChat)).toBe(true)

      diagnostic.stage("baseline")
      const connectivityReady = armReconnectConnectivity(receiverPage)
      const first = await sendLiveMessage(
        page,
        chatIdFromRoute,
        `live-dm-order-first-${crypto.randomUUID()}`,
        testInfo.project.name
      )
      createdMessages.push(first)
      const second = await sendLiveMessage(
        page,
        chatIdFromRoute,
        `live-dm-order-second-${crypto.randomUUID()}`,
        testInfo.project.name
      )
      createdMessages.push(second)
      const messageIds = [first.id, second.id]
      const deliveriesForMessages = () =>
        receiverMessages.filter(
          (frame) =>
            frame.chatId === chatIdFromRoute && messageIds.includes(String(frame.message.id))
        )

      for (const message of createdMessages) {
        await expect
          .poll(
            () => deliveriesForMessages().filter((frame) => frame.message.id === message.id).length
          )
          .toBe(1)
        await expect(receiverLog.getByText(message.content, { exact: true })).toHaveCount(1)
      }

      const orderedDeliveries = deliveriesForMessages()
      expect(orderedDeliveries.map((frame) => frame.message.id)).toEqual(messageIds)
      const firstSequence = orderedDeliveries[0]?.sequence
      const secondSequence = orderedDeliveries[1]?.sequence
      if (typeof firstSequence !== "number" || typeof secondSequence !== "number") {
        throw new Error("Direct message delivery sequence was missing")
      }
      expect(firstSequence).toBeLessThan(secondSequence)

      const activeSession = [...receiverSessions].reverse().find((session) => session.joinedChat)
      expect(activeSession).toBeDefined()
      diagnostic.select(activeSession?.ordinal ?? 0)
      const previousSessionCount = receiverSessions.length
      diagnostic.connectivityReady(connectivityReady())
      diagnostic.stage("offline-call")
      diagnostic.note("offline-called")
      await receiverContext.setOffline(true)
      diagnostic.note("offline-returned")
      diagnostic.stage("old-close-wait")
      // The app closes at once, but offline the browser reports the socket closed only when
      // its close handshake gives up, which can take up to a minute.
      await expect.poll(() => activeSession?.closed ?? false, { timeout: 65_000 }).toBe(true)
      diagnostic.stage("offline-confirm")
      await expect.poll(() => receiverPage.evaluate(() => navigator.onLine)).toBe(false)

      diagnostic.stage("missed-send")
      const missedWhileOffline = await sendLiveMessage(
        page,
        chatIdFromRoute,
        `live-dm-reconnect-missed-${crypto.randomUUID()}`,
        testInfo.project.name
      )
      createdMessages.push(missedWhileOffline)
      const missedDeliveries = () =>
        receiverMessages.filter(
          (frame) => frame.chatId === chatIdFromRoute && frame.message.id === missedWhileOffline.id
        )
      expect(missedDeliveries()).toEqual([])
      await expect(receiverLog.getByText(missedWhileOffline.content, { exact: true })).toHaveCount(
        0
      )

      const historyRefetchPromise = receiverPage.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "GET" &&
          new URL(response.url()).pathname === `/api/v1/chats/${chatIdFromRoute}/messages`
        )
      })
      diagnostic.stage("online-call")
      diagnostic.note("online-called")
      await receiverContext.setOffline(false)
      diagnostic.note("online-returned")
      diagnostic.stage("new-join-wait")
      await expect
        .poll(() =>
          receiverSessions.slice(previousSessionCount).some((session) => session.joinedChat)
        )
        .toBe(true)
      const historyRefetch = await historyRefetchPromise
      expect(historyRefetch.ok()).toBe(true)

      diagnostic.stage("replay-check")
      await expect.poll(() => missedDeliveries().length).toBe(1)
      const missedDelivery = missedDeliveries()[0]!
      expect(missedDelivery.replayed).toBe(true)
      const missedSequence = missedDelivery.sequence
      if (typeof missedSequence !== "number") {
        throw new Error("Replayed direct message delivery sequence was missing")
      }
      expect(secondSequence).toBeLessThan(missedSequence)
      await expect(receiverLog.getByText(missedWhileOffline.content, { exact: true })).toHaveCount(
        1
      )

      // Replay polls once more after its last message (offlineReplayFetchWait, 1 s).
      await receiverPage.waitForTimeout(2_500)
      const afterReconnect = await sendLiveMessage(
        page,
        chatIdFromRoute,
        `live-dm-reconnect-after-${crypto.randomUUID()}`,
        testInfo.project.name
      )
      createdMessages.push(afterReconnect)
      const afterReconnectDeliveries = () =>
        receiverMessages.filter(
          (frame) => frame.chatId === chatIdFromRoute && frame.message.id === afterReconnect.id
        )
      await expect.poll(() => afterReconnectDeliveries().length).toBe(1)
      const afterReconnectDelivery = afterReconnectDeliveries()[0]!
      expect(afterReconnectDelivery.replayed).toBe(false)
      const afterReconnectSequence = afterReconnectDelivery.sequence
      if (typeof afterReconnectSequence !== "number") {
        throw new Error("Post-reconnect direct message delivery sequence was missing")
      }
      expect(missedSequence).toBeLessThan(afterReconnectSequence)

      diagnostic.stage("final-check")
      const expectedMessageIds = [first.id, second.id, missedWhileOffline.id, afterReconnect.id]
      const allTestDeliveries = receiverMessages.filter(
        (frame) =>
          frame.chatId === chatIdFromRoute && expectedMessageIds.includes(String(frame.message.id))
      )
      expect(allTestDeliveries.map((frame) => frame.message.id)).toEqual(expectedMessageIds)
      expect(allTestDeliveries).toHaveLength(expectedMessageIds.length)

      for (const message of createdMessages) {
        await expect(receiverLog.getByText(message.content, { exact: true })).toHaveCount(1)
      }
    } catch (error) {
      if (diagnosticPage) await diagnostic.reportFailure(diagnosticPage, receiverSessions)
      throw error
    } finally {
      if (chatId && senderLog) {
        for (const message of createdMessages) {
          try {
            await deleteOwnedLiveMessage(page, senderLog, chatId, message)
          } catch {
            // Cleanup uses the authenticated sender UI and only deletes its own messages.
          }
        }
      }
      await receiverContext.close()
    }
  })

  test("a receiver reaction is delivered to the sender over the live WebSocket", async ({
    browser,
    page,
  }, testInfo) => {
    const mobile = testInfo.project.name === "mobile"
    const receiverContext = await browser.newContext({
      ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
      baseURL: LIVE_BASE_URL,
      locale: "ru-RU",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    })
    let chatId: string | null = null
    let createdMessage: CreatedLiveMessage | null = null
    let senderLog: Locator | null = null

    try {
      const receiverPage = await receiverContext.newPage()
      const messageContent = `live-reaction-${crypto.randomUUID()}`

      await loginAs(page, "student")
      await loginAs(receiverPage, "teacher")
      const senderResponse = await page.request.get("/api/v1/users/me")
      const receiverResponse = await receiverPage.request.get("/api/v1/users/me")
      expect(senderResponse.ok()).toBe(true)
      expect(receiverResponse.ok()).toBe(true)
      const sender = (await senderResponse.json()) as { id: string; role: string }
      const receiver = (await receiverResponse.json()) as {
        id: string
        full_name: string | null
        role: string
      }
      expect(sender.role).toBe("student")
      expect(receiver.role).toBe("teacher")
      expect(receiver.full_name).toBeTruthy()
      expect(receiver.id).not.toBe(sender.id)

      const senderRoomJoinFrames: unknown[] = []
      const senderReactions: ReactionMutationFrame[] = []
      page.on("websocket", (socket) => {
        socket.on("framesent", (payload) => senderRoomJoinFrames.push(parseFrame(payload)))
        socket.on("framereceived", (payload) => {
          senderReactions.push(...findReactionMutationFrames(parseFrame(payload)))
        })
      })

      await page.goto("/messenger")
      await page.getByRole("button", { name: "Новый чат", exact: true }).click()
      await page.getByRole("textbox", { name: "Поиск пользователей" }).fill(receiver.full_name!)
      const receiverOption = page.getByRole("option").filter({ hasText: receiver.full_name! })
      await expect(receiverOption).toHaveCount(1)
      await receiverOption.click()
      await expect(page).toHaveURL(/\/messenger\/[^/]+\/?$/)
      const activeChatId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1)
      expect(activeChatId).toBeTruthy()
      if (!activeChatId) throw new Error("New direct chat route did not contain a chat id")
      chatId = activeChatId

      senderLog = page.getByRole("log", { name: /Сообщения чата/i })
      await expect(senderLog).toBeVisible()

      const receiverRoomJoinFrames: unknown[] = []
      receiverPage.on("websocket", (socket) => {
        socket.on("framesent", (payload) => receiverRoomJoinFrames.push(parseFrame(payload)))
      })
      await receiverPage.goto(`/messenger/${activeChatId}`)
      const receiverLog = receiverPage.getByRole("log", { name: /Сообщения чата/i })
      await expect(receiverLog).toBeVisible()
      await expect
        .poll(() => senderRoomJoinFrames.some((frame) => hasRoomJoin(frame, activeChatId)))
        .toBe(true)
      await expect
        .poll(() => receiverRoomJoinFrames.some((frame) => hasRoomJoin(frame, activeChatId)))
        .toBe(true)

      createdMessage = await sendLiveMessage(
        page,
        activeChatId,
        messageContent,
        testInfo.project.name
      )
      await expect(senderLog.getByText(messageContent, { exact: true })).toBeVisible()
      const receiverMessage = receiverLog.getByText(messageContent, { exact: true })
      await expect(receiverMessage).toBeVisible()

      const receiverMessageRow = receiverMessage.locator(
        "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
      )
      await receiverMessageRow
        .getByRole("button", { name: "Добавить реакцию", exact: true })
        .click()
      const reactionPicker = receiverPage.getByRole("group", {
        name: "Добавить реакцию",
        exact: true,
      })
      await expect(reactionPicker).toBeVisible()

      const reactionResponsePromise = receiverPage.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "POST" &&
          new URL(response.url()).pathname ===
            `/api/v1/chats/${activeChatId}/messages/${createdMessage?.id}/reactions`
        )
      })
      await reactionPicker
        .getByRole("button", { name: "Поставить реакцию 👍", exact: true })
        .click()
      const reactionResponse = await reactionResponsePromise
      expect(reactionResponse.ok()).toBe(true)

      await expect
        .poll(() =>
          senderReactions.filter(
            (frame) =>
              frame.chatId === activeChatId &&
              frame.messageId === createdMessage?.id &&
              frame.userId === receiver.id &&
              frame.emoji === "👍" &&
              frame.action === "added"
          )
        )
        .toHaveLength(1)

      const reactionMessageId = createdMessage.id
      const senderHistoryResponse = await page.request.get(
        `/api/v1/chats/${activeChatId}/messages?limit=50`
      )
      expect(senderHistoryResponse.ok()).toBe(true)
      const senderHistory = (await senderHistoryResponse.json()) as {
        items: Array<{
          id: string
          reactions: Array<{ emoji: string; count: number; reacted_by_me: boolean }>
        }>
      }
      const senderMessageHistory = senderHistory.items.find(
        (message) => message.id === reactionMessageId
      )
      expect(senderMessageHistory?.reactions).toEqual([
        { emoji: "👍", count: 1, reacted_by_me: false },
      ])

      const receiverHistoryResponse = await receiverPage.request.get(
        `/api/v1/chats/${activeChatId}/messages?limit=50`
      )
      expect(receiverHistoryResponse.ok()).toBe(true)
      const receiverHistory = (await receiverHistoryResponse.json()) as {
        items: Array<{
          id: string
          reactions: Array<{ emoji: string; count: number; reacted_by_me: boolean }>
        }>
      }
      const receiverMessageHistory = receiverHistory.items.find(
        (message) => message.id === reactionMessageId
      )
      expect(receiverMessageHistory?.reactions).toEqual([
        { emoji: "👍", count: 1, reacted_by_me: true },
      ])

      const senderMessage = senderLog.getByText(messageContent, { exact: true })
      const senderMessageRow = senderMessage.locator(
        "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
      )
      await expect(
        senderMessageRow.getByRole("button", {
          name: /Переключить реакцию 👍, 1/,
          exact: true,
        })
      ).toBeVisible()

      const receiverReactionButton = receiverMessageRow.getByRole("button", {
        name: /Переключить реакцию 👍, 1/,
        exact: true,
      })
      await expect(receiverReactionButton).toBeVisible()
      const removeReactionResponsePromise = receiverPage.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "DELETE" &&
          new URL(response.url()).pathname ===
            `/api/v1/chats/${activeChatId}/messages/${createdMessage?.id}/reactions`
        )
      })
      await receiverReactionButton.click()
      const removeReactionResponse = await removeReactionResponsePromise
      expect(removeReactionResponse.ok()).toBe(true)

      await expect
        .poll(() =>
          senderReactions.filter(
            (frame) =>
              frame.chatId === activeChatId &&
              frame.messageId === createdMessage?.id &&
              frame.userId === receiver.id &&
              frame.emoji === "👍" &&
              frame.action === "removed"
          )
        )
        .toHaveLength(1)

      const senderAfterRemoval = await page.request.get(
        `/api/v1/chats/${activeChatId}/messages?limit=50`
      )
      expect(senderAfterRemoval.ok()).toBe(true)
      const senderAfterRemovalHistory = (await senderAfterRemoval.json()) as {
        items: Array<{
          id: string
          reactions: Array<{ emoji: string; count: number; reacted_by_me: boolean }>
        }>
      }
      expect(
        senderAfterRemovalHistory.items.find((message) => message.id === reactionMessageId)
          ?.reactions
      ).toEqual([])

      const receiverAfterRemoval = await receiverPage.request.get(
        `/api/v1/chats/${activeChatId}/messages?limit=50`
      )
      expect(receiverAfterRemoval.ok()).toBe(true)
      const receiverAfterRemovalHistory = (await receiverAfterRemoval.json()) as {
        items: Array<{
          id: string
          reactions: Array<{ emoji: string; count: number; reacted_by_me: boolean }>
        }>
      }
      expect(
        receiverAfterRemovalHistory.items.find((message) => message.id === reactionMessageId)
          ?.reactions
      ).toEqual([])
    } finally {
      try {
        if (chatId && createdMessage && senderLog) {
          await deleteOwnedLiveMessage(page, senderLog, chatId, createdMessage)
        }
      } finally {
        await receiverContext.close()
      }
    }
  })

  test("a sender reply preserves its parent identity and reaches the receiver", async ({
    browser,
    page,
  }, testInfo) => {
    const mobile = testInfo.project.name === "mobile"
    const receiverContext = await browser.newContext({
      ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
      baseURL: LIVE_BASE_URL,
      locale: "ru-RU",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    })
    let chatId: string | null = null
    let parentMessage: CreatedLiveMessage | null = null
    let replyMessage: CreatedLiveMessage | null = null
    let senderLog: Locator | null = null

    try {
      const receiverPage = await receiverContext.newPage()
      const parentContent = `live-reply-parent-${crypto.randomUUID()}`
      const replyContent = `live-reply-child-${crypto.randomUUID()}`

      await loginAs(page, "student")
      await loginAs(receiverPage, "teacher")
      const senderResponse = await page.request.get("/api/v1/users/me")
      const receiverResponse = await receiverPage.request.get("/api/v1/users/me")
      expect(senderResponse.ok()).toBe(true)
      expect(receiverResponse.ok()).toBe(true)
      const sender = (await senderResponse.json()) as { id: string; role: string }
      const receiver = (await receiverResponse.json()) as {
        id: string
        full_name: string | null
        role: string
      }
      expect(sender.role).toBe("student")
      expect(receiver.role).toBe("teacher")
      expect(receiver.full_name).toBeTruthy()
      expect(receiver.id).not.toBe(sender.id)

      const senderRoomJoinFrames: unknown[] = []
      page.on("websocket", (socket) => {
        socket.on("framesent", (payload) => senderRoomJoinFrames.push(parseFrame(payload)))
      })

      await page.goto("/messenger")
      await page.getByRole("button", { name: "Новый чат", exact: true }).click()
      await page.getByRole("textbox", { name: "Поиск пользователей" }).fill(receiver.full_name!)
      const receiverOption = page.getByRole("option").filter({ hasText: receiver.full_name! })
      await expect(receiverOption).toHaveCount(1)
      await receiverOption.click()
      await expect(page).toHaveURL(/\/messenger\/[^/]+\/?$/)
      const activeChatId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1)
      expect(activeChatId).toBeTruthy()
      if (!activeChatId) throw new Error("New direct chat route did not contain a chat id")
      chatId = activeChatId

      senderLog = page.getByRole("log", { name: /Сообщения чата/i })
      await expect(senderLog).toBeVisible()
      const receiverRoomJoinFrames: unknown[] = []
      const receiverMessages: ReceivedMessageFrame[] = []
      receiverPage.on("websocket", (socket) => {
        socket.on("framesent", (payload) => receiverRoomJoinFrames.push(parseFrame(payload)))
        socket.on("framereceived", (payload) => {
          receiverMessages.push(...findNewMessageFrames(parseFrame(payload)))
        })
      })
      await receiverPage.goto(`/messenger/${activeChatId}`)
      const receiverLog = receiverPage.getByRole("log", { name: /Сообщения чата/i })
      await expect(receiverLog).toBeVisible()
      await expect
        .poll(() => senderRoomJoinFrames.some((frame) => hasRoomJoin(frame, activeChatId)))
        .toBe(true)
      await expect
        .poll(() => receiverRoomJoinFrames.some((frame) => hasRoomJoin(frame, activeChatId)))
        .toBe(true)

      const createdParent = await sendLiveMessage(
        page,
        activeChatId,
        parentContent,
        testInfo.project.name
      )
      parentMessage = createdParent
      await expect(senderLog.getByText(parentContent, { exact: true })).toBeVisible()
      const receiverParent = receiverLog.getByText(parentContent, { exact: true })
      await expect(receiverParent).toBeVisible()
      const senderParent = senderLog.getByText(parentContent, { exact: true })
      const senderParentRow = senderParent.locator(
        "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
      )
      await senderParentRow.getByRole("button", { name: "Ответить", exact: true }).click()
      await expect(page.getByText(/^Ответ:/)).toBeVisible()

      const replyResponsePromise = page.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "POST" &&
          new URL(response.url()).pathname === `/api/v1/chats/${activeChatId}/messages`
        )
      })
      await page.locator("#chat-message-input").fill(replyContent)
      await page.locator("#chat-send-btn").click()
      const replyResponse = await replyResponsePromise
      if (!replyResponse.ok()) {
        reportLiveHttpStatus(
          testInfo.project.name,
          "messenger-message-send",
          replyResponse.status()
        )
      }
      expect(replyResponse.ok()).toBe(true)
      const createdReply = (await replyResponse.json()) as {
        id: string
        chat_id: string
        sender_id: string
        content: string
        reply_to: {
          id: string
          sender_id: string
          content: string
        } | null
      }
      replyMessage = { id: createdReply.id, content: replyContent }
      expect(createdReply).toMatchObject({
        chat_id: activeChatId,
        sender_id: sender.id,
        content: replyContent,
        reply_to: {
          id: createdParent.id,
          sender_id: sender.id,
          content: parentContent,
        },
      })

      await expect
        .poll(() =>
          receiverMessages.filter(
            (frame) =>
              frame.chatId === activeChatId &&
              frame.message.id === createdReply.id &&
              frame.message.replyToId === createdParent.id
          )
        )
        .toHaveLength(1)
      const receiverReply = receiverLog.getByText(replyContent, { exact: true })
      await expect(receiverReply).toBeVisible()
      const receiverReplyRow = receiverReply.locator(
        "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
      )
      await expect(receiverReplyRow.getByText(parentContent, { exact: true })).toBeVisible()

      const styleFailures: unknown[] = []
      try {
        for (const language of ["ru", "en"] as const) {
          await page.context().addCookies([
            { name: "ue:language", value: language, url: LIVE_BASE_URL },
            { name: "ue-mode", value: "system", url: LIVE_BASE_URL },
          ])
          await page.evaluate((selectedLanguage) => {
            localStorage.setItem("ue:language", selectedLanguage)
            localStorage.setItem("ue-mode", "system")
          }, language)
          await page.goto(`/messenger/${activeChatId}`)
          await expect(page.locator("html")).toHaveAttribute("lang", language)

          for (const scheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme: scheme })
            await expect
              .poll(() => page.locator("html").evaluate((html) => html.dataset.colorScheme))
              .toBe(scheme)

            const localizedSenderLog = page.getByRole("log", {
              name: language === "ru" ? "Сообщения чата" : "Chat messages",
              exact: true,
            })
            const localizedReplyRow = localizedSenderLog
              .getByText(replyContent, { exact: true })
              .locator(
                "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
              )
            const bubble = localizedReplyRow.locator('[data-bubble="sent"]')
            await expect(bubble).toBeVisible()
            await expect(localizedReplyRow.locator(".border-l-2 p")).toHaveCount(2)
            await page.mouse.move(0, 0)
            await page.evaluate(() => {
              const activeElement = document.activeElement
              if (activeElement instanceof HTMLElement) activeElement.blur()
            })
            await bubble.evaluate(async (element) => {
              const row = element.closest(".group") ?? element
              const opacityTransitions = row
                .getAnimations({ subtree: true })
                .filter((animation) => {
                  const transition = animation as Animation & { transitionProperty?: string }
                  return (
                    animation.playState === "running" && transition.transitionProperty === "opacity"
                  )
                })
              await Promise.all(
                opacityTransitions.map((animation) => animation.finished.catch(() => undefined))
              )
            })
            await expect
              .poll(() =>
                bubble.evaluate((element) => {
                  let opacity = 1
                  for (
                    let current: Element | null = element;
                    current;
                    current = current.parentElement
                  ) {
                    opacity *= Number.parseFloat(window.getComputedStyle(current).opacity)
                  }
                  return opacity
                })
              )
              .toBeGreaterThan(0.9995)
            const rendered = await bubble.evaluate((element) => {
              const effective = (target: Element | null) => {
                if (!target) return null
                let opacity = 1
                for (
                  let current: Element | null = target;
                  current;
                  current = current.parentElement
                ) {
                  const layer = Number.parseFloat(window.getComputedStyle(current).opacity)
                  if (!Number.isFinite(layer)) return null
                  opacity *= layer
                }
                return {
                  color: window.getComputedStyle(target).color,
                  opacity,
                }
              }
              const status = element.querySelector('[role="img"]')
              return {
                backgroundImage: window.getComputedStyle(element).backgroundImage,
                backgroundColor: window.getComputedStyle(element).backgroundColor,
                // Resolve the accent pair through the same token chain as the bubble so the
                // check follows palette retunes instead of pinning a literal colour.
                accent: (() => {
                  const probe = document.createElement("span")
                  probe.style.color = "var(--text-inverse)"
                  probe.style.backgroundColor = "var(--color-brand)"
                  element.parentElement!.appendChild(probe)
                  const resolved = {
                    color: window.getComputedStyle(probe).color,
                    background: window.getComputedStyle(probe).backgroundColor,
                  }
                  probe.remove()
                  return resolved
                })(),
                body: effective(element.querySelector("p.wrap-break-word")),
                timestamp: effective(element.querySelector(".text-micro.font-medium.tabular-nums")),
                reply: [...element.querySelectorAll(".border-l-2 p")].map(effective),
                status: effective(status?.querySelector("svg") ?? null),
                statusLabel: status?.getAttribute("aria-label") ?? null,
                actions: [...element.querySelectorAll<HTMLButtonElement>("button[aria-label]")].map(
                  (button) => {
                    const icon = button.querySelector("svg")
                    const sample = effective(icon ?? button)
                    return {
                      label: button.getAttribute("aria-label"),
                      color: sample?.color ?? "",
                      opacity: sample?.opacity ?? 0,
                    }
                  }
                ),
              }
            })
            // Flat redesign: own messages sit on the solid accent token.
            expect(rendered.backgroundImage).toBe("none")
            expect(rendered.backgroundColor).toBe(rendered.accent.background)
            for (const sample of [
              rendered.body,
              rendered.timestamp,
              rendered.status,
              ...rendered.reply,
            ]) {
              expect(sample).not.toBeNull()
              expect(sample?.color).toBe(rendered.accent.color)
              expect(sample?.opacity).toBeCloseTo(1, 3)
            }
            expect(rendered.statusLabel).toMatch(
              language === "ru"
                ? /^(Отправлено|Прочитано получателем)$/u
                : /^(Sent|Read by recipient)$/u
            )
            const actionLabels =
              language === "ru"
                ? ["Ответить", "Переслать", "Изменить сообщение", "Удалить сообщение"]
                : ["Reply", "Forward", "Edit message", "Delete message"]
            expect(rendered.actions.map(({ label }) => label).sort()).toEqual(
              [...actionLabels].sort()
            )
            for (const action of rendered.actions) {
              expect(action.color).toBe(rendered.accent.color)
              // Composited opacity carries float error: 0.7999992 is the specified 0.8.
              expect(action.opacity).toBeGreaterThanOrEqual(0.799)
            }
          }
        }
      } catch (error) {
        styleFailures.push(error)
      } finally {
        try {
          await page.context().addCookies([
            { name: "ue:language", value: "ru", url: LIVE_BASE_URL },
            { name: "ue-mode", value: "system", url: LIVE_BASE_URL },
          ])
          await page.evaluate(() => {
            localStorage.setItem("ue:language", "ru")
            localStorage.setItem("ue-mode", "system")
          })
          await page.emulateMedia({ colorScheme: "light" })
          await page.goto(`/messenger/${activeChatId}`)
        } catch (error) {
          styleFailures.push(error)
        }
      }
      if (styleFailures.length === 1) throw styleFailures[0]
      if (styleFailures.length > 1) {
        throw new AggregateError(
          styleFailures,
          "Messenger style verification and state restoration failed"
        )
      }
    } finally {
      try {
        if (senderLog && chatId && replyMessage) {
          await deleteOwnedLiveMessage(page, senderLog, chatId, replyMessage)
        }
      } finally {
        try {
          if (senderLog && chatId && parentMessage) {
            await deleteOwnedLiveMessage(page, senderLog, chatId, parentMessage)
          }
        } finally {
          await receiverContext.close()
        }
      }
    }
  })

  test("forwarding through the current-chat modal preserves attribution and reaches the receiver", async ({
    browser,
    page,
  }, testInfo) => {
    const mobile = testInfo.project.name === "mobile"
    const receiverContext = await browser.newContext({
      ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
      baseURL: LIVE_BASE_URL,
      locale: "ru-RU",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    })
    let chatId: string | null = null
    let sourceMessage: CreatedLiveMessage | null = null
    let forwardedMessage: (CreatedLiveMessage & { forwardedFromName: string }) | null = null
    let senderLog: Locator | null = null
    let sourceDiagnostic: ForwardingSourceDiagnostic | undefined
    try {
      const receiverPage = await receiverContext.newPage()
      const sourceContent = `live-forward-${crypto.randomUUID()}`
      await loginAs(page, "student")
      await loginAs(receiverPage, "teacher")
      const senderResponse = await page.request.get("/api/v1/users/me")
      const receiverResponse = await receiverPage.request.get("/api/v1/users/me")
      expect(senderResponse.ok()).toBe(true)
      expect(receiverResponse.ok()).toBe(true)
      const sender = (await senderResponse.json()) as {
        id: string
        full_name: string | null
        role: string
      }
      const receiver = (await receiverResponse.json()) as {
        id: string
        full_name: string | null
        role: string
      }
      expect(sender.role).toBe("student")
      expect(receiver.role).toBe("teacher")
      expect(sender.full_name).toBeTruthy()
      expect(receiver.full_name).toBeTruthy()
      expect(receiver.id).not.toBe(sender.id)
      const senderName = sender.full_name
      if (!senderName) throw new Error("Forward source sender does not have a display name")
      const senderRoomJoinFrames: unknown[] = []
      page.on("websocket", (socket) => {
        socket.on("framesent", (payload) => senderRoomJoinFrames.push(parseFrame(payload)))
      })
      await page.goto("/messenger")
      await page.getByRole("button", { name: "Новый чат", exact: true }).click()
      await page.getByRole("textbox", { name: "Поиск пользователей" }).fill(receiver.full_name!)
      const receiverOption = page.getByRole("option").filter({ hasText: receiver.full_name! })
      await expect(receiverOption).toHaveCount(1)
      await receiverOption.click()
      await expect(page).toHaveURL(/\/messenger\/[^/]+\/?$/)
      const activeChatId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1)
      expect(activeChatId).toBeTruthy()
      if (!activeChatId) throw new Error("New direct chat route did not contain a chat id")
      chatId = activeChatId
      sourceDiagnostic = observeSource(receiverPage, activeChatId, sourceContent, testInfo)
      senderLog = page.getByRole("log", { name: /Сообщения чата/i })
      await expect(senderLog).toBeVisible()
      const receiverRoomJoinFrames: unknown[] = []
      const receiverMessages: ReceivedMessageFrame[] = []
      receiverPage.on("websocket", (socket) => {
        socket.on("framesent", (payload) => receiverRoomJoinFrames.push(parseFrame(payload)))
        socket.on("framereceived", (payload) => {
          receiverMessages.push(...findNewMessageFrames(parseFrame(payload)))
        })
      })
      await receiverPage.goto(`/messenger/${activeChatId}`)
      const receiverLog = receiverPage.getByRole("log", { name: /Сообщения чата/i })
      await expect(receiverLog).toBeVisible()
      await expect
        .poll(() => senderRoomJoinFrames.some((frame) => hasRoomJoin(frame, activeChatId)))
        .toBe(true)
      await expect
        .poll(() => receiverRoomJoinFrames.some((frame) => hasRoomJoin(frame, activeChatId)))
        .toBe(true)
      const createdSource = await sendLiveMessage(
        page,
        activeChatId,
        sourceContent,
        testInfo.project.name
      )
      sourceMessage = createdSource
      await expect(senderLog.getByText(sourceContent, { exact: true })).toBeVisible()
      try {
        await expect(receiverLog.getByText(sourceContent, { exact: true })).toBeVisible()
      } catch (error) {
        sourceDiagnostic.report(sourceMessage !== null)
        throw error
      }
      const sourceRow = senderLog
        .getByText(sourceContent, { exact: true })
        .locator(
          "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
        )
      await sourceRow.getByRole("button", { name: "Переслать", exact: true }).click()
      const forwardDialog = page.getByRole("dialog")
      await expect(forwardDialog).toBeVisible()
      const currentChatOption = forwardDialog.getByRole("button").filter({ hasText: "Текущий" })
      await expect(currentChatOption).toHaveCount(1)
      const forwardResponsePromise = page.waitForResponse((response) => {
        const request = response.request()
        return (
          request.method() === "POST" &&
          new URL(response.url()).pathname === `/api/v1/chats/${activeChatId}/forward`
        )
      })
      await currentChatOption.click()
      const forwardResponse = await forwardResponsePromise
      expect(forwardResponse.ok()).toBe(true)
      expect(forwardResponse.request().postDataJSON()).toEqual({
        source_chat_id: activeChatId,
        message_ids: [createdSource.id],
      })
      const forwardResults = (await forwardResponse.json()) as Array<{
        id: string
        chat_id: string
        sender_id: string
        content: string
        forwarded_from_name: string | null
      }>
      expect(forwardResults).toHaveLength(1)
      const createdForward = forwardResults[0]
      if (!createdForward) throw new Error("Forward API returned no created message")
      forwardedMessage = {
        id: createdForward.id,
        content: createdForward.content,
        forwardedFromName: senderName,
      }
      expect(createdForward).toMatchObject({
        chat_id: activeChatId,
        sender_id: sender.id,
        content: sourceContent,
        forwarded_from_name: senderName,
      })

      const historyResponse = await page.request.get(
        `/api/v1/chats/${activeChatId}/messages?limit=50`
      )
      expect(historyResponse.ok()).toBe(true)
      const history = (await historyResponse.json()) as {
        items: Array<{
          id: string
          sender_id: string
          content: string
          forwarded_from_name: string | null
        }>
      }
      expect(history.items.find((message) => message.id === createdForward.id)).toMatchObject({
        sender_id: sender.id,
        content: sourceContent,
        forwarded_from_name: senderName,
      })
      expect(history.items.find((message) => message.id === createdSource.id)).toMatchObject({
        sender_id: sender.id,
        content: sourceContent,
        forwarded_from_name: null,
      })

      await expect
        .poll(() =>
          receiverMessages.filter(
            (frame) =>
              frame.chatId === activeChatId &&
              frame.message.id === createdForward.id &&
              frame.message.content === sourceContent &&
              frame.message.forwardedFromName === senderName
          )
        )
        .toHaveLength(1)
      // The shared chat keeps earlier forwards; this message is the newest row.
      const receiverForwardAttribution = receiverLog
        .getByText(`Переслано от ${senderName}`, { exact: true })
        .last()
      await expect(receiverForwardAttribution).toBeVisible()
      const receiverForwardRow = receiverForwardAttribution
        .locator(
          "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
        )
        .filter({ hasText: sourceContent })
      await expect(receiverForwardRow).toHaveCount(1)
      await expect(receiverForwardRow.getByText(sourceContent, { exact: true })).toBeVisible()

      const styleFailures: unknown[] = []
      try {
        for (const language of ["ru", "en"] as const) {
          await page.context().addCookies([
            { name: "ue:language", value: language, url: LIVE_BASE_URL },
            { name: "ue-mode", value: "system", url: LIVE_BASE_URL },
          ])
          await page.evaluate((selectedLanguage) => {
            localStorage.setItem("ue:language", selectedLanguage)
            localStorage.setItem("ue-mode", "system")
          }, language)
          await page.goto(`/messenger/${activeChatId}`)
          await expect(page.locator("html")).toHaveAttribute("lang", language)

          for (const scheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme: scheme })
            await expect
              .poll(() => page.locator("html").evaluate((html) => html.dataset.colorScheme))
              .toBe(scheme)

            const localizedSenderLog = page.getByRole("log", {
              name: language === "ru" ? "Сообщения чата" : "Chat messages",
              exact: true,
            })
            const attributionText =
              language === "ru" ? `Переслано от ${senderName}` : `Forwarded from ${senderName}`
            const localizedForwardRow = localizedSenderLog
              .getByText(attributionText, { exact: true })
              .locator(
                "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' group ')][1]"
              )
              .filter({ hasText: sourceContent })
            await expect(localizedForwardRow).toHaveCount(1)
            const bubble = localizedForwardRow.locator('[data-bubble="sent"]')
            await expect(bubble).toBeVisible()
            await page.mouse.move(0, 0)
            await page.evaluate(() => {
              const activeElement = document.activeElement
              if (activeElement instanceof HTMLElement) activeElement.blur()
            })
            await bubble.evaluate(async (element) => {
              const row = element.closest(".group") ?? element
              const opacityTransitions = row
                .getAnimations({ subtree: true })
                .filter((animation) => {
                  const transition = animation as Animation & { transitionProperty?: string }
                  return (
                    animation.playState === "running" && transition.transitionProperty === "opacity"
                  )
                })
              await Promise.all(
                opacityTransitions.map((animation) => animation.finished.catch(() => undefined))
              )
            })
            await expect
              .poll(() =>
                bubble.evaluate((element) => {
                  let opacity = 1
                  for (
                    let current: Element | null = element;
                    current;
                    current = current.parentElement
                  ) {
                    opacity *= Number.parseFloat(window.getComputedStyle(current).opacity)
                  }
                  return opacity
                })
              )
              .toBeGreaterThan(0.9995)
            const rendered = await bubble.evaluate((element) => {
              const effective = (target: Element | null) => {
                if (!target) return null
                let opacity = 1
                for (
                  let current: Element | null = target;
                  current;
                  current = current.parentElement
                ) {
                  const layer = Number.parseFloat(window.getComputedStyle(current).opacity)
                  if (!Number.isFinite(layer)) return null
                  opacity *= layer
                }
                return {
                  color: window.getComputedStyle(target).color,
                  opacity,
                }
              }
              const status = element.querySelector('[role="img"]')
              return {
                backgroundImage: window.getComputedStyle(element).backgroundImage,
                backgroundColor: window.getComputedStyle(element).backgroundColor,
                // Resolve the accent pair through the same token chain as the bubble so the
                // check follows palette retunes instead of pinning a literal colour.
                accent: (() => {
                  const probe = document.createElement("span")
                  probe.style.color = "var(--text-inverse)"
                  probe.style.backgroundColor = "var(--color-brand)"
                  element.parentElement!.appendChild(probe)
                  const resolved = {
                    color: window.getComputedStyle(probe).color,
                    background: window.getComputedStyle(probe).backgroundColor,
                  }
                  probe.remove()
                  return resolved
                })(),
                body: effective(element.querySelector("p.wrap-break-word")),
                timestamp: effective(element.querySelector(".text-micro.font-medium.tabular-nums")),
                forwarded: effective(element.querySelector(".italic")),
                status: effective(status?.querySelector("svg") ?? null),
                statusLabel: status?.getAttribute("aria-label") ?? null,
                actions: [...element.querySelectorAll<HTMLButtonElement>("button[aria-label]")].map(
                  (button) => {
                    const icon = button.querySelector("svg")
                    const sample = effective(icon ?? button)
                    return {
                      label: button.getAttribute("aria-label"),
                      color: sample?.color ?? "",
                      opacity: sample?.opacity ?? 0,
                    }
                  }
                ),
              }
            })
            // Flat redesign: own messages sit on the solid accent token.
            expect(rendered.backgroundImage).toBe("none")
            expect(rendered.backgroundColor).toBe(rendered.accent.background)
            for (const sample of [
              rendered.body,
              rendered.timestamp,
              rendered.forwarded,
              rendered.status,
            ]) {
              expect(sample).not.toBeNull()
              expect(sample?.color).toBe(rendered.accent.color)
              expect(sample?.opacity).toBeCloseTo(1, 3)
            }
            expect(rendered.statusLabel).toMatch(
              language === "ru"
                ? /^(Отправлено|Прочитано получателем)$/u
                : /^(Sent|Read by recipient)$/u
            )
            const actionLabels =
              language === "ru"
                ? ["Ответить", "Переслать", "Изменить сообщение", "Удалить сообщение"]
                : ["Reply", "Forward", "Edit message", "Delete message"]
            expect(rendered.actions.map(({ label }) => label).sort()).toEqual(
              [...actionLabels].sort()
            )
            for (const action of rendered.actions) {
              expect(action.color).toBe(rendered.accent.color)
              // Composited opacity carries float error: 0.7999992 is the specified 0.8.
              expect(action.opacity).toBeGreaterThanOrEqual(0.799)
            }
          }
        }
      } catch (error) {
        styleFailures.push(error)
      } finally {
        try {
          await page.context().addCookies([
            { name: "ue:language", value: "ru", url: LIVE_BASE_URL },
            { name: "ue-mode", value: "system", url: LIVE_BASE_URL },
          ])
          await page.evaluate(() => {
            localStorage.setItem("ue:language", "ru")
            localStorage.setItem("ue-mode", "system")
          })
          await page.emulateMedia({ colorScheme: "light" })
          await page.goto(`/messenger/${activeChatId}`)
        } catch (error) {
          styleFailures.push(error)
        }
      }
      if (styleFailures.length === 1) throw styleFailures[0]
      if (styleFailures.length > 1) {
        throw new AggregateError(
          styleFailures,
          "Messenger style verification and state restoration failed"
        )
      }
    } finally {
      try {
        if (senderLog && chatId && forwardedMessage) {
          await deleteOwnedForwardedLiveMessage(page, senderLog, chatId, forwardedMessage)
        }
      } finally {
        try {
          if (senderLog && chatId && sourceMessage) {
            await deleteOwnedLiveMessage(page, senderLog, chatId, sourceMessage)
          }
        } finally {
          await receiverContext.close()
        }
      }
    }
  })

  test("a peer typing indicator appears and expires over the live socket", async ({
    browser,
    page,
  }, testInfo) => {
    // One natural 30-second heartbeat after the room join confirms that the
    // hub processed the join before the sender produces the ephemeral event.
    test.setTimeout(120_000)
    const mobile = testInfo.project.name === "mobile"
    const receiverContext = await browser.newContext({
      ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
      baseURL: LIVE_BASE_URL,
      locale: "ru-RU",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    })

    try {
      const receiverPage = await receiverContext.newPage()
      await loginAs(page, "student")
      await loginAs(receiverPage, "teacher")
      const studentResponse = await page.request.get("/api/v1/users/me")
      const teacherResponse = await receiverPage.request.get("/api/v1/users/me")
      expect(studentResponse.ok()).toBe(true)
      expect(teacherResponse.ok()).toBe(true)
      const student = (await studentResponse.json()) as { id: string; role: string }
      const teacher = (await teacherResponse.json()) as {
        id: string
        full_name: string | null
        role: string
      }
      expect(student.role).toBe("student")
      expect(teacher.role).toBe("teacher")
      expect(teacher.id).not.toBe(student.id)
      expect(teacher.full_name).toBeTruthy()

      await page.goto("/messenger")
      await page.getByRole("button", { name: "Новый чат", exact: true }).click()
      await page.getByRole("textbox", { name: "Поиск пользователей" }).fill(teacher.full_name!)
      const teacherOption = page.getByRole("option").filter({ hasText: teacher.full_name! })
      await expect(teacherOption).toHaveCount(1)
      await teacherOption.click()
      await expect(page).toHaveURL(/\/messenger\/[^/]+\/?$/)
      const activeChatId = new URL(page.url()).pathname.split("/").filter(Boolean).at(-1)
      if (!activeChatId) throw new Error("Direct chat route did not contain a chat id")

      const receiverSessions: Array<{
        socket: WebSocket
        joined: boolean
        acknowledged: boolean
        closed: boolean
        heartbeats: Set<string>
        typingFrames: Array<{ user_name: string; socketOpenAtReceipt: boolean }>
      }> = []
      receiverPage.on("websocket", (socket) => {
        const session = {
          socket,
          joined: false,
          acknowledged: false,
          closed: false,
          heartbeats: new Set<string>(),
          typingFrames: [] as Array<{ user_name: string; socketOpenAtReceipt: boolean }>,
        }
        receiverSessions.push(session)
        socket.on("close", () => {
          session.closed = true
        })
        socket.on("framesent", (payload) => {
          const frame = parseFrame(payload)
          if (hasRoomJoin(frame, activeChatId)) session.joined = true
          if (session.joined && isRecord(frame) && frame.type === "heartbeat_ping") {
            if (typeof frame.nonce === "string") session.heartbeats.add(frame.nonce)
          }
        })
        socket.on("framereceived", (payload) => {
          const frame = parseFrame(payload)
          if (
            isRecord(frame) &&
            frame.type === "heartbeat_pong" &&
            typeof frame.nonce === "string" &&
            session.heartbeats.has(frame.nonce)
          ) {
            session.acknowledged = true
          }
          const event = isRecord(frame) && isRecord(frame.payload) ? frame.payload : frame
          if (
            isRecord(event) &&
            event.type === "typing" &&
            event.chat_id === activeChatId &&
            event.user_id === student.id &&
            typeof event.user_name === "string" &&
            event.user_name.length > 0
          ) {
            session.typingFrames.push({
              user_name: event.user_name,
              socketOpenAtReceipt: !socket.isClosed(),
            })
          }
        })
      })

      await receiverPage.goto(`/messenger/${activeChatId}`)
      await receiverPage.bringToFront()
      await expect(receiverPage.getByRole("log", { name: /Сообщения чата/i })).toBeVisible()
      // The client pings every 30 s and allows 10 s for the pong (useChatWebSocket).
      await expect
        .poll(() => receiverSessions.some((session) => session.acknowledged && !session.closed), {
          timeout: 45_000,
        })
        .toBe(true)
      const receiverSession = receiverSessions.find(
        (session) => session.acknowledged && !session.closed && !session.socket.isClosed()
      )
      if (!receiverSession) throw new Error("Peer room socket did not remain open")

      const typingIndicator = receiverPage
        .getByRole("status")
        .filter({ hasText: /печатает\.\.\./u })
      await expect(typingIndicator).toHaveCount(0)
      await receiverPage.evaluate(() => {
        const root = document.querySelector("#main-content")
        if (!root) throw new Error("Messenger main region is unavailable")
        const observation: TypingObservation = { text: null, appearedAt: null, removedAt: null }
        ;(window as TypingObservationWindow).__liveTypingObservation = observation
        const observer = new MutationObserver(() => {
          const indicator = [...root.querySelectorAll('[role="status"][aria-live="polite"]')].find(
            (element) => /печатает\.\.\./u.test(element.textContent ?? "")
          )
          if (indicator && observation.appearedAt === null) {
            const style = window.getComputedStyle(indicator)
            const bounds = indicator.getBoundingClientRect()
            if (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              Number.parseFloat(style.opacity) > 0 &&
              bounds.width > 0 &&
              bounds.height > 0
            ) {
              observation.text = indicator.textContent
              observation.appearedAt = performance.now()
            }
          } else if (!indicator && observation.appearedAt !== null) {
            observation.removedAt = performance.now()
            observer.disconnect()
          }
        })
        observer.observe(root, { childList: true, subtree: true, characterData: true })
      })
      const typingResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === `/api/v1/chats/${activeChatId}/typing`
      )
      const draft = `live-typing-${crypto.randomUUID()}`
      await page.locator("#chat-message-input").fill(draft)
      const [response] = await Promise.all([
        typingResponse,
        expect.poll(() => receiverSession.typingFrames.length).toBeGreaterThan(0),
        expect
          .poll(
            () =>
              receiverPage.evaluate(
                () => (window as TypingObservationWindow).__liveTypingObservation?.appearedAt
              ),
            { timeout: 10_000 }
          )
          .toEqual(expect.any(Number)),
      ])
      expect(response.ok()).toBe(true)
      const received = receiverSession.typingFrames[0]
      if (!received) throw new Error("Peer typing frame was not observed")
      expect(received.socketOpenAtReceipt).toBe(true)
      expect(receiverSession.closed).toBe(false)
      expect(receiverSession.socket.isClosed()).toBe(false)

      // Leave the draft untouched: the recipient must remove the indicator
      // after the real typing event expires, with no synthetic stop frame.
      await expect
        .poll(
          () =>
            receiverPage.evaluate(
              () => (window as TypingObservationWindow).__liveTypingObservation?.removedAt
            ),
          { timeout: 10_000 }
        )
        .toEqual(expect.any(Number))
      const observation = await receiverPage.evaluate(
        () => (window as TypingObservationWindow).__liveTypingObservation
      )
      expect(observation?.text).toContain(`${received.user_name} печатает...`)
      expect(typeof observation?.appearedAt).toBe("number")
      expect(typeof observation?.removedAt).toBe("number")
      if (observation?.appearedAt == null || observation.removedAt == null) {
        throw new Error("Peer typing appearance or removal was not observed")
      }
      expect(observation.removedAt).toBeGreaterThan(observation.appearedAt)
      expect(receiverSession.closed).toBe(false)
      expect(receiverSession.socket.isClosed()).toBe(false)
      await expect(page.locator("#chat-message-input")).toHaveValue(draft)
    } finally {
      await receiverContext.close()
    }
  })
})

import {
  observeForwardingSource as observeSource,
  type ForwardingSourceDiagnostic,
} from "./messenger-forwarding-diagnostic"
