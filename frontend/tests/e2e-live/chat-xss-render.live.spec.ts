import { randomUUID } from "node:crypto"
import { devices, type BrowserContext, type Page } from "@playwright/test"
import { expect, freshPassword, loginAs, loginWith, ownedSessionOrigin, test } from "./fixtures"
import {
  htmlInjectionPayloads,
  literalRenderVerdict,
  markerFromUuid,
} from "./chat-xss-render.decisions.mjs"

type SyntheticStudent = { id: string | null; email: string; fullName: string; password: string }
type JsonStatus = { status: number; body: Record<string, unknown> | null }

async function fetchWithBrowserCsrf(
  page: Page,
  route: string,
  method: "POST" | "DELETE",
  payload?: Record<string, unknown>
): Promise<JsonStatus> {
  return page.evaluate(
    async ({ requestRoute, requestMethod, requestPayload }) => {
      const csrfCookie = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      if (!csrfCookie) return { status: 0, body: null }
      const response = await fetch(requestRoute, {
        method: requestMethod,
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": decodeURIComponent(csrfCookie.slice("csrf_token=".length)),
          "X-Requested-With": "XMLHttpRequest",
        },
        body: requestPayload === undefined ? undefined : JSON.stringify(requestPayload),
      })
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
      return { status: response.status, body }
    },
    { requestRoute: route, requestMethod: method, requestPayload: payload }
  )
}

async function createSyntheticStudent(adminPage: Page, student: SyntheticStudent): Promise<void> {
  const creation = await fetchWithBrowserCsrf(adminPage, "/api/v1/users", "POST", {
    email: student.email,
    full_name: student.fullName,
    password: student.password,
    role: "student",
  })
  if (typeof creation.body?.id === "string") student.id = creation.body.id
  expect(creation.status, "admin creates a synthetic student owned by this test").toBe(200)
  expect(creation.body?.full_name, "the stored display name keeps the payload verbatim").toBe(
    student.fullName
  )
  if (!student.id) throw new Error("Synthetic student creation returned no account id")
}

function recordDialogs(page: Page, dialogs: string[]): void {
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message())
    void dialog.dismiss().catch(() => undefined)
  })
}

/** Counts elements that only exist if a payload was parsed as markup. */
async function injectedElementCount(
  page: Page,
  handlerFragments: string[],
  scriptBodies: string[]
): Promise<number> {
  return page.evaluate(
    ({ fragments, bodies }) =>
      Array.from(document.querySelectorAll("[onerror], script")).filter((element) => {
        const handler = element.getAttribute("onerror") ?? ""
        const scriptBody = element.tagName === "SCRIPT" ? (element.textContent ?? "").trim() : ""
        return (
          fragments.some((fragment) => handler.includes(fragment)) || bodies.includes(scriptBody)
        )
      }).length,
    { fragments: handlerFragments, bodies: scriptBodies }
  )
}

test.use({ trace: "off", screenshot: "off", video: "off" })

test("a chat message and a display name with HTML payloads render as literal text without running script", async ({
  browser,
  page,
}, testInfo) => {
  test.setTimeout(150_000)
  const marker = markerFromUuid(randomUUID())
  const payloads = htmlInjectionPayloads(marker)
  const viewer: SyntheticStudent = {
    id: null,
    email: `live-chat-xss-viewer-${testInfo.project.name}-${marker}@university.dev`,
    fullName: `Live Chat XSS Viewer ${testInfo.project.name} ${marker}`,
    password: freshPassword(),
  }
  const sender: SyntheticStudent = {
    id: null,
    email: `live-chat-xss-sender-${testInfo.project.name}-${marker}@university.dev`,
    fullName: payloads.displayName,
    password: freshPassword(),
  }
  const mobile = testInfo.project.name === "mobile"
  const origin = ownedSessionOrigin()
  const adminContext = await browser.newContext({
    baseURL: origin,
    ignoreHTTPSErrors: true,
    locale: "ru-RU",
  })
  const adminPage = await adminContext.newPage()
  let senderContext: BrowserContext | null = null
  let chatId: string | null = null
  const viewerDialogs: string[] = []
  const senderDialogs: string[] = []

  try {
    await loginAs(adminPage, "admin")
    await createSyntheticStudent(adminPage, viewer)
    await createSyntheticStudent(adminPage, sender)

    recordDialogs(page, viewerDialogs)
    await loginWith(page, viewer.email, viewer.password)

    const currentSenderContext = await browser.newContext({
      ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
      baseURL: origin,
      ignoreHTTPSErrors: true,
      locale: "ru-RU",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    })
    senderContext = currentSenderContext
    const senderPage = await currentSenderContext.newPage()
    recordDialogs(senderPage, senderDialogs)
    await loginWith(senderPage, sender.email, sender.password)

    // The viewer finds the sender by the marker; the search option is the first surface
    // that renders the payload display name.
    await page.goto("/messenger")
    await page.getByRole("button", { name: "Новый чат", exact: true }).click()
    await page.getByRole("textbox", { name: "Поиск пользователей" }).fill(marker)
    const senderOption = page.getByRole("option").filter({ hasText: payloads.displayName })
    await expect(senderOption).toHaveCount(1)
    expect(await injectedElementCount(page, payloads.handlerFragments, payloads.scriptBodies)).toBe(
      0
    )

    const chatResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/chats"
    )
    await senderOption.click()
    const chatResponse = await chatResponsePromise
    const createdChat = (await chatResponse.json()) as { id?: unknown; chat_type?: unknown }
    if (typeof createdChat.id === "string" && createdChat.id.length > 0) chatId = createdChat.id
    expect(chatResponse.ok(), "the viewer opens a direct chat with the payload-named sender").toBe(
      true
    )
    expect(createdChat.chat_type).toBe("dm")
    if (!chatId) throw new Error("Synthetic direct chat creation returned no chat id")
    const activeChatId = chatId
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/messenger/${activeChatId}`)

    await senderPage.goto(`/messenger/${activeChatId}`)
    const senderLog = senderPage.getByRole("log", { name: "Сообщения чата", exact: true })
    await expect(senderLog).toBeVisible()
    const messageResponsePromise = senderPage.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/v1/chats/${activeChatId}/messages`
    )
    await senderPage.getByRole("textbox", { name: "Сообщение", exact: true }).fill(payloads.message)
    await senderPage.getByRole("button", { name: "Отправить сообщение", exact: true }).click()
    const messageResponse = await messageResponsePromise
    expect(messageResponse.ok(), "the sender posts the payload message").toBe(true)
    const storedMessage = (await messageResponse.json()) as { content?: unknown }
    expect(storedMessage.content, "the backend stores the payload verbatim").toBe(payloads.message)
    await expect(senderLog.getByText(payloads.message, { exact: true })).toHaveCount(1)

    // A fresh document load renders both payloads from the server-backed chat state.
    await page.goto(`/messenger/${activeChatId}`)
    await expect(
      page.getByRole("heading", { level: 2, name: payloads.displayName, exact: true })
    ).toBeVisible()
    const viewerLog = page.getByRole("log", { name: "Сообщения чата", exact: true })
    await expect(viewerLog.getByText(payloads.message, { exact: true })).toBeVisible()

    for (const [actor, actorPage, dialogs] of [
      ["viewer", page, viewerDialogs],
      ["sender", senderPage, senderDialogs],
    ] as const) {
      expect(
        literalRenderVerdict({
          dialogs,
          injectedElements: await injectedElementCount(
            actorPage,
            payloads.handlerFragments,
            payloads.scriptBodies
          ),
        }),
        `the ${actor} page renders both payloads as text only`
      ).toEqual({ noDialog: true, noInjectedElement: true })
    }

    await test.step("news article body XSS payload renders sanitized without running script", () =>
      verifyNewsArticleBodyXssSanitized(adminPage, page, marker, viewerDialogs))

    await test.step("Markdown news body keeps no unsafe link or image", () =>
      verifyMarkdownNewsBodyUrlsNeutralized(adminPage, page, marker, viewerDialogs))
  } finally {
    try {
      await senderContext?.close()
      if (chatId) {
        const deletion = await fetchWithBrowserCsrf(
          adminPage,
          `/api/v1/chats/${encodeURIComponent(chatId)}`,
          "DELETE"
        )
        expect(deletion.status, "cleanup deletes only the generated direct chat").toBe(200)
        expect(deletion.body?.status).toBe("deleted")
      }
    } finally {
      try {
        for (const student of [sender, viewer]) {
          if (!student.id) continue
          const deletion = await fetchWithBrowserCsrf(
            adminPage,
            `/api/v1/users/${encodeURIComponent(student.id)}`,
            "DELETE"
          )
          expect(deletion.status, "cleanup deletes only the generated account").toBe(200)
          expect(deletion.body?.deleted).toBe(true)
        }
      } finally {
        await adminContext.close()
      }
    }
  }
})

// Keep helpers below the live declarations: their line numbers identify diagnostic evidence.
async function verifyNewsArticleBodyXssSanitized(
  adminPage: Page,
  viewerPage: Page,
  marker: string,
  viewerDialogs: string[]
): Promise<void> {
  const newsHandler = `${marker}-news`
  const newsScript = `alert('${marker}-news-script')`
  const title = `Live XSS News ${marker}`
  const content = `Safe lead ${marker} <img src=x onerror=alert('${newsHandler}')> <script>${newsScript}</script>`
  let articleId: string | null = null

  try {
    const created = await fetchWithBrowserCsrf(adminPage, "/api/v1/news", "POST", {
      title,
      content,
    })
    if (typeof created.body?.id === "string" || typeof created.body?.id === "number") {
      articleId = String(created.body.id)
    }
    expect([200, 201], "admin creates a synthetic news article with an HTML XSS payload").toContain(
      created.status
    )
    if (!articleId) throw new Error("Synthetic news creation returned no article id")

    await viewerPage.goto(`/news/${encodeURIComponent(articleId)}`)
    await expect(viewerPage.getByRole("heading", { name: title })).toBeVisible()
    await expect(viewerPage.getByRole("main")).toContainText(`Safe lead ${marker}`)

    expect(
      literalRenderVerdict({
        dialogs: viewerDialogs,
        injectedElements: await injectedElementCount(viewerPage, [newsHandler], [newsScript]),
      }),
      "the news detail page sanitizes HTML/script payloads without executing them"
    ).toEqual({ noDialog: true, noInjectedElement: true })
  } finally {
    if (articleId) {
      const deletion = await fetchWithBrowserCsrf(
        adminPage,
        `/api/v1/news/${encodeURIComponent(articleId)}`,
        "DELETE"
      )
      expect([200, 204], "cleanup deletes only the generated XSS news article").toContain(
        deletion.status
      )
    }
  }
}

// The server removes unsafe HTML before it stores an article, but it does not read
// Markdown: these destinations reach the browser as written, and only the client
// renderer stands between them and the reader.
async function verifyMarkdownNewsBodyUrlsNeutralized(
  adminPage: Page,
  viewerPage: Page,
  marker: string,
  viewerDialogs: string[]
): Promise<void> {
  const title = `Live Markdown XSS News ${marker}`
  const lead = `Safe Markdown lead ${marker}`
  const linkText = `Script link ${marker}`
  const scriptImage = `Script image ${marker}`
  const externalImage = `External image ${marker}`
  const content = [
    `# Markdown heading ${marker}`,
    `**${lead}**`,
    `[${linkText}](javascript:alert('${marker}-md-link'))`,
    `![${scriptImage}](javascript:alert('${marker}-md-image'))`,
    `![${externalImage}](https://unsafe.invalid/${marker}.png)`,
  ].join("\n\n")
  let articleId: string | null = null

  try {
    const created = await fetchWithBrowserCsrf(adminPage, "/api/v1/news", "POST", {
      title,
      content,
    })
    if (typeof created.body?.id === "string" || typeof created.body?.id === "number") {
      articleId = String(created.body.id)
    }
    expect([200, 201], "admin creates a synthetic Markdown news article").toContain(created.status)
    expect(created.body?.content, "the backend stores the Markdown verbatim").toBe(content)
    if (!articleId) throw new Error("Synthetic Markdown news creation returned no article id")

    await viewerPage.goto(`/news/${encodeURIComponent(articleId)}`)
    await expect(viewerPage.getByRole("heading", { name: title })).toBeVisible()
    const body = viewerPage.locator(".news-article-body")
    await expect(body.locator("strong"), "the body is rendered as Markdown").toHaveText(lead)
    for (const text of [linkText, scriptImage, externalImage]) {
      await expect(body.getByText(text), "the unsafe element is replaced by its text").toBeVisible()
    }
    await expect(body.locator("a, img, script"), "no unsafe element survives").toHaveCount(0)
    expect(viewerDialogs, "no script ran in the viewer's page").toEqual([])
  } finally {
    if (articleId) {
      const deletion = await fetchWithBrowserCsrf(
        adminPage,
        `/api/v1/news/${encodeURIComponent(articleId)}`,
        "DELETE"
      )
      expect([200, 204], "cleanup deletes only the generated Markdown news article").toContain(
        deletion.status
      )
    }
  }
}
