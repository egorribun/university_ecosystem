import type { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import { devices, type BrowserContext, type Page } from "@playwright/test"
import { expect, freshPassword, loginAs, loginWith, ownedSessionOrigin, test } from "./fixtures"
import {
  MIN_RANDOM_BITS,
  avatarKeyVerdict,
  avatarObjectKey,
  guessedAvatarKeys,
  hasNoMutationRoute,
  independentRandomParts,
  privateAttachmentKey,
  publicPathsFor,
  refusesPublicRead,
  syntheticPng,
} from "./avatar-object-isolation.decisions.mjs"

type SyntheticStudent = { id: string | null; email: string; fullName: string; password: string }
type JsonStatus = { status: number; body: Record<string, unknown> | null }
type UserProfile = { id: string; avatar_url: string | null }
type ChatMessage = { attachments?: { url?: unknown }[] }

const OWN_AVATAR_ROUTE = "/api/v1/users/me/avatar"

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

async function createSyntheticStudent(adminPage: Page, student: SyntheticStudent): Promise<string> {
  const creation = await fetchWithBrowserCsrf(adminPage, "/api/v1/users", "POST", {
    email: student.email,
    full_name: student.fullName,
    password: student.password,
    role: "student",
  })
  if (typeof creation.body?.id === "string") student.id = creation.body.id
  expect(creation.status, "admin creates a synthetic student owned by this test").toBe(200)
  if (!student.id) throw new Error("Synthetic student creation returned no account id")
  return student.id
}

async function csrfHeaders(page: Page): Promise<Record<string, string>> {
  const token = await page.evaluate(() => {
    const cookie = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("csrf_token="))
    return cookie ? decodeURIComponent(cookie.slice("csrf_token=".length)) : ""
  })
  expect(token, "the signed-in session exposes CSRF proof").not.toBe("")
  return { "X-CSRF-Token": token }
}

async function uploadOwnAvatar(page: Page, png: Buffer): Promise<UserProfile> {
  const response = await page.request.post(OWN_AVATAR_ROUTE, {
    multipart: { file: { name: "synthetic-avatar.png", mimeType: "image/png", buffer: png } },
    headers: await csrfHeaders(page),
  })
  expect(response.status(), "the student uploads a real PNG avatar").toBe(200)
  return (await response.json()) as UserProfile
}

async function deleteOwnAvatar(page: Page): Promise<UserProfile> {
  const response = await page.request.delete(OWN_AVATAR_ROUTE, { headers: await csrfHeaders(page) })
  expect(response.status(), "the student removes its own avatar").toBe(200)
  return (await response.json()) as UserProfile
}

async function ownAvatarUrl(page: Page): Promise<string | null> {
  const response = await page.request.get("/api/v1/users/me")
  expect(response.status(), "the student reads its own profile").toBe(200)
  return ((await response.json()) as UserProfile).avatar_url
}

/** The avatar URL another signed-in student sees in the public user search. */
async function publicAvatarUrl(page: Page, student: SyntheticStudent): Promise<string | null> {
  const query = new URLSearchParams({ full_name: student.fullName, limit: "10" })
  const response = await page.request.get(`/api/v1/users?${query.toString()}`)
  expect(response.status(), "a student can search the public user directory").toBe(200)
  const users = (await response.json()) as UserProfile[]
  const match = users.filter((entry) => entry.id === student.id)
  expect(match, "the search finds exactly the generated student").toHaveLength(1)
  return match[0]!.avatar_url
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

// Profile and chat payloads are private; keep live reports free of traces and screenshots.
test.use({ trace: "off", screenshot: "off", video: "off" })

test("avatar keys are unguessable, only the owner can replace or remove an avatar, and private objects stay off the public image paths", async ({
  browser,
  page,
}, testInfo) => {
  test.setTimeout(150_000)
  const marker = randomUUID()
  const project = testInfo.project.name
  const owner: SyntheticStudent = {
    id: null,
    email: `live-avatar-owner-${project}-${marker}@university.dev`,
    fullName: `Live Avatar Owner ${project} ${marker}`,
    password: freshPassword(),
  }
  const other: SyntheticStudent = {
    id: null,
    email: `live-avatar-other-${project}-${marker}@university.dev`,
    fullName: `Live Avatar Other ${project} ${marker}`,
    password: freshPassword(),
  }
  const mobile = project === "mobile"
  const origin = ownedSessionOrigin()
  const contextOptions = {
    ...(mobile ? devices["Pixel 7"] : devices["Desktop Chrome"]),
    baseURL: origin,
    ignoreHTTPSErrors: true,
    locale: "ru-RU",
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
  }
  const adminContext = await browser.newContext({
    baseURL: origin,
    ignoreHTTPSErrors: true,
    locale: "ru-RU",
  })
  const adminPage = await adminContext.newPage()
  const extraContexts: BrowserContext[] = []
  let otherPage: Page | null = null
  let ownerAvatarMayExist = false
  let otherAvatarMayExist = false
  let chatId: string | null = null

  try {
    await loginAs(adminPage, "admin")
    const ownerId = await createSyntheticStudent(adminPage, owner)
    const otherId = await createSyntheticStudent(adminPage, other)
    await loginWith(page, owner.email, owner.password)
    const otherContext = await browser.newContext(contextOptions)
    extraContexts.push(otherContext)
    const otherStudentPage = await otherContext.newPage()
    otherPage = otherStudentPage
    await loginWith(otherStudentPage, other.email, other.password)
    // Public paths must refuse private objects to a request without any session, too.
    const anonymousContext = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: true })
    extraContexts.push(anonymousContext)
    const anonymous = anonymousContext.request

    // (a) A real upload gets a key with a 128-bit server-generated random part.
    ownerAvatarMayExist = true
    const ownerAvatar = (await uploadOwnAvatar(page, syntheticPng(8, 8, [37, 99, 235]))).avatar_url
    const ownerKey = avatarObjectKey(ownerAvatar, origin)
    if (!ownerKey) throw new Error("The avatar URL does not address the public avatars prefix")
    const ownerVerdict = avatarKeyVerdict(ownerKey, ownerId)
    expect(ownerVerdict, "the key is owner-scoped and its random part is not the id").toMatchObject(
      { ownerScoped: true, randomIsNotUserId: true }
    )
    expect(ownerVerdict.randomBits).toBeGreaterThanOrEqual(MIN_RANDOM_BITS)
    const [ownerImagePath] = publicPathsFor(ownerKey)
    const ownerImage = await anonymous.get(ownerImagePath)
    expect(ownerImage.status(), "the avatar itself is public by design").toBe(200)
    expect(ownerImage.headers()["content-type"] ?? "").toMatch(/^image\//u)
    const ownerDigest = sha256(await ownerImage.body())
    for (const guess of guessedAvatarKeys(ownerKey, ownerId)) {
      const [guessPath] = publicPathsFor(guess)
      expect(
        (await anonymous.get(guessPath)).status(),
        "a key derived from the owner id or a neighbouring random part is no object"
      ).toBe(404)
    }

    const expectOwnerAvatarUnchanged = async (moment: string) => {
      expect(await publicAvatarUrl(otherStudentPage, owner), `${moment}: public URL`).toBe(
        ownerAvatar
      )
      expect(await ownAvatarUrl(page), `${moment}: owner profile`).toBe(ownerAvatar)
      const image = await anonymous.get(ownerImagePath)
      expect(image.status(), `${moment}: the avatar object is still served`).toBe(200)
      expect(sha256(await image.body()), `${moment}: the avatar bytes are unchanged`).toBe(
        ownerDigest
      )
    }

    // (b) Avatar writes exist only as /users/me/avatar, bound to the caller's session.
    const otherCsrf = await csrfHeaders(otherStudentPage)
    const foreignUpload = await otherStudentPage.request.post(`/api/v1/users/${ownerId}/avatar`, {
      multipart: {
        file: {
          name: "foreign-avatar.png",
          mimeType: "image/png",
          buffer: syntheticPng(8, 8, [0, 0, 0]),
        },
      },
      headers: otherCsrf,
    })
    expect(hasNoMutationRoute(foreignUpload.status()), "no route uploads another's avatar").toBe(
      true
    )
    const foreignDelete = await otherStudentPage.request.delete(`/api/v1/users/${ownerId}/avatar`, {
      headers: otherCsrf,
    })
    expect(hasNoMutationRoute(foreignDelete.status()), "no route deletes another's avatar").toBe(
      true
    )
    for (const path of publicPathsFor(ownerKey)) {
      for (const method of ["PUT", "DELETE"] as const) {
        const write = await otherStudentPage.request.fetch(path, {
          method,
          headers: otherCsrf,
          data: syntheticPng(8, 8, [0, 0, 0]),
        })
        expect(
          hasNoMutationRoute(write.status()),
          `the public object path has no ${method} route`
        ).toBe(true)
      }
    }
    const forgedReference = await otherStudentPage.request.put("/api/v1/users/me", {
      data: { avatar_url: ownerAvatar },
      headers: otherCsrf,
    })
    expect(forgedReference.status(), "a profile update cannot point at another avatar").toBe(422)
    await expectOwnerAvatarUnchanged("after the refused writes")

    otherAvatarMayExist = true
    const otherAvatar = (await uploadOwnAvatar(otherStudentPage, syntheticPng(8, 8, [220, 38, 38])))
      .avatar_url
    const otherKey = avatarObjectKey(otherAvatar, origin)
    const otherVerdict = avatarKeyVerdict(otherKey, otherId)
    expect(otherVerdict).toMatchObject({ ownerScoped: true, randomIsNotUserId: true })
    expect(otherVerdict.randomBits).toBeGreaterThanOrEqual(MIN_RANDOM_BITS)
    expect(
      independentRandomParts(ownerVerdict.randomHex, otherVerdict.randomHex),
      "consecutive uploads draw independent random parts, not a sequence"
    ).toBe(true)
    await expectOwnerAvatarUnchanged("after the other student's upload")

    expect((await deleteOwnAvatar(otherStudentPage)).avatar_url).toBeNull()
    otherAvatarMayExist = false
    await expectOwnerAvatarUnchanged("after the other student's deletion")

    // (c) A private chat attachment exists, yet neither public path serves it.
    const chatCreation = await page.request.post("/api/v1/chats", {
      data: { participant_id: otherId },
      headers: await csrfHeaders(page),
    })
    const chat = (await chatCreation.json().catch(() => null)) as { id?: unknown } | null
    if (typeof chat?.id === "string" && chat.id.length > 0) chatId = chat.id
    expect(chatCreation.ok(), "the owner opens a direct chat with the other student").toBe(true)
    if (!chatId) throw new Error("Direct chat creation returned no chat id")
    const attachmentBytes = syntheticPng(8, 8, [22, 163, 74])
    const messageResponse = await page.request.post(
      `/api/v1/chats/${encodeURIComponent(chatId)}/messages`,
      {
        multipart: {
          content: `R72 private attachment ${marker}`,
          files: { name: "private-attachment.png", mimeType: "image/png", buffer: attachmentBytes },
        },
        headers: await csrfHeaders(page),
      }
    )
    expect(messageResponse.ok(), "the owner sends a real private PNG attachment").toBe(true)
    const attachmentUrl = ((await messageResponse.json()) as ChatMessage).attachments?.[0]?.url
    const privateKey = privateAttachmentKey(attachmentUrl, chatId, origin)
    if (!privateKey || typeof attachmentUrl !== "string") {
      throw new Error("The attachment URL does not map to a private chat_uploads key")
    }
    const memberRead = await page.request.get(attachmentUrl)
    expect(memberRead.status(), "a member reads the attachment through its chat").toBe(200)
    const memberBytes = await memberRead.body()

    for (const path of publicPathsFor(privateKey)) {
      for (const [reader, request] of [
        ["anonymous", anonymous],
        ["member", page.request],
      ] as const) {
        const response = await request.get(path)
        expect(
          refusesPublicRead(response.status()),
          `a public path refuses the private object to the ${reader} reader`
        ).toBe(true)
        expect((await response.body()).equals(memberBytes)).toBe(false)
      }
    }
    const avatarStillPublic = await anonymous.get(ownerImagePath)
    expect(avatarStillPublic.status(), "the avatar on the same route is served").toBe(200)
  } finally {
    try {
      if (otherAvatarMayExist && otherPage) await deleteOwnAvatar(otherPage)
      if (ownerAvatarMayExist) await deleteOwnAvatar(page)
    } finally {
      try {
        await Promise.all(extraContexts.map((context) => context.close()))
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
          for (const student of [other, owner]) {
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
  }
})
