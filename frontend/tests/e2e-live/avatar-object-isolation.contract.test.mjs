import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { spawnSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import process from "node:process"
import { fileURLToPath, URL } from "node:url"
import { inflateSync } from "node:zlib"
import test from "node:test"
import {
  MIN_RANDOM_BITS,
  avatarKeyVerdict,
  avatarObjectKey,
  crc32,
  guessedAvatarKeys,
  hasNoMutationRoute,
  independentRandomParts,
  privateAttachmentKey,
  publicPathsFor,
  refusesPublicRead,
  syntheticPng,
} from "./avatar-object-isolation.decisions.mjs"

const SPEC_FILE = "avatar-object-isolation.live.spec.ts"
const specUrl = new URL(`./${SPEC_FILE}`, import.meta.url)
const repoUrl = new URL("../../../", import.meta.url)
const repoFile = (path) => readFile(new URL(path, repoUrl), "utf8")
const ORIGIN = "https://localhost:30001"

// Avatars are public by design. This acceptance proves the protections around them:
// unguessable keys, owner-only writes, and no private object behind the public paths.

const randomHex = () => randomBytes(16).toString("hex")

test("the generated PNG is a valid single-colour truecolour image", () => {
  assert.equal(crc32(Buffer.from("123456789", "ascii")), 0xcbf43926)
  const png = syntheticPng(3, 2, [37, 99, 235])
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunks = []
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset)
    const type = png.subarray(offset + 4, offset + 8).toString("ascii")
    const data = png.subarray(offset + 8, offset + 8 + length)
    const crc = png.readUInt32BE(offset + 8 + length)
    assert.equal(crc, crc32(png.subarray(offset + 4, offset + 8 + length)), `${type} CRC`)
    chunks.push({ type, data })
    offset += 12 + length
  }
  assert.deepEqual(
    chunks.map(({ type }) => type),
    ["IHDR", "IDAT", "IEND"]
  )
  const header = chunks[0].data
  assert.deepEqual(
    [header.readUInt32BE(0), header.readUInt32BE(4), header[8], header[9], header[10], header[11]],
    [3, 2, 8, 2, 0, 0]
  )
  const pixels = inflateSync(chunks[1].data)
  assert.deepEqual(
    [...pixels],
    [0, 37, 99, 235, 37, 99, 235, 37, 99, 235].concat([0, 37, 99, 235, 37, 99, 235, 37, 99, 235])
  )
  for (const [width, height, rgb] of [
    [0, 1, [0, 0, 0]],
    [65, 1, [0, 0, 0]],
    [1, 1.5, [0, 0, 0]],
    [1, 1, [256, 0, 0]],
    [1, 1, [0, -1, 0]],
  ]) {
    assert.throws(() => syntheticPng(width, height, rgb), RangeError)
  }
})

test("an avatar key is owner-scoped and carries an independent 128-bit random part", () => {
  const userId = randomUUID()
  const token = randomHex()
  const key = `avatars/user_${userId}_avatar_${token}.png`
  assert.equal(avatarObjectKey(`${ORIGIN}/api/v1/img/${key}`, ORIGIN), key)
  assert.equal(avatarObjectKey(`/api/v1/img/${key}`, ORIGIN), key)
  const withUserInfo = new URL(`/api/v1/img/${key}`, ORIGIN)
  withUserInfo.username = "probe"
  for (const url of [
    `${ORIGIN}/api/v1/img/covers/user_${userId}_cover_${token}.png`,
    `${ORIGIN}/storage/uploads/${key}`,
    `${ORIGIN}/api/v1/img/${key}?w=64`,
    withUserInfo.href,
    `${ORIGIN}/api/v1/img/avatars/`,
    null,
    "",
  ]) {
    assert.equal(avatarObjectKey(url, ORIGIN), null, String(url))
  }

  assert.deepEqual(avatarKeyVerdict(key, userId), {
    ownerScoped: true,
    randomHex: token,
    randomBits: 128,
    randomIsNotUserId: true,
  })
  assert.ok(avatarKeyVerdict(key, userId).randomBits >= MIN_RANDOM_BITS)
  assert.equal(avatarKeyVerdict(key, randomUUID()).ownerScoped, false)
  assert.equal(
    avatarKeyVerdict(`avatars/user_${userId}_avatar_${"a".repeat(16)}.png`, userId).randomBits,
    64
  )
  const idAsRandom = `avatars/user_${userId}_avatar_${userId.replaceAll("-", "")}.png`
  assert.equal(avatarKeyVerdict(idAsRandom, userId).randomIsNotUserId, false)
  for (const invalid of [`avatars/${userId}.png`, `avatars/user_${userId}_avatar.png`, null]) {
    assert.equal(avatarKeyVerdict(invalid, userId).ownerScoped, false)
  }

  const guesses = guessedAvatarKeys(key, userId)
  const next = (BigInt(`0x${token}`) + 1n) % (1n << 128n)
  const previous = (BigInt(`0x${token}`) + (1n << 128n) - 1n) % (1n << 128n)
  assert.deepEqual(guesses, [
    `avatars/user_${userId}_avatar.png`,
    `avatars/user_${userId}.png`,
    `avatars/${userId}.png`,
    `avatars/user_${userId}_avatar_${next.toString(16).padStart(32, "0")}.png`,
    `avatars/user_${userId}_avatar_${previous.toString(16).padStart(32, "0")}.png`,
  ])
  assert.ok(!guesses.includes(key))
  const top = `avatars/user_${userId}_avatar_${"f".repeat(32)}.webp`
  assert.equal(
    guessedAvatarKeys(top, userId)[3],
    `avatars/user_${userId}_avatar_${"0".repeat(32)}.webp`
  )
  assert.throws(() => guessedAvatarKeys(key, randomUUID()), TypeError)

  assert.equal(independentRandomParts(token, randomHex()), true)
  assert.equal(independentRandomParts(token, token), false)
  assert.equal(independentRandomParts(token, next.toString(16).padStart(32, "0")), false)
  assert.equal(independentRandomParts("a".repeat(16), "b".repeat(16)), false)
  assert.equal(independentRandomParts(null, token), false)
})

test("a private attachment key comes only from its chat download URL", () => {
  const chatId = randomUUID()
  const filename = `chat_${chatId}_${randomHex()}.png`
  const url = `/api/v1/chats/${chatId}/attachments/${filename}`
  assert.equal(privateAttachmentKey(url, chatId, ORIGIN), `chat_uploads/${filename}`)
  assert.equal(privateAttachmentKey(`${ORIGIN}${url}`, chatId, ORIGIN), `chat_uploads/${filename}`)
  for (const [candidate, candidateChat] of [
    [url, randomUUID()],
    [`/api/v1/events/${chatId}/files/${filename}`, chatId],
    [`/api/v1/chats/${chatId}/attachments/chat_${chatId}_short.png`, chatId],
    [`/api/v1/chats/${chatId}/attachments/../${filename}`, chatId],
    [url, "not-a-chat"],
    [null, chatId],
  ]) {
    assert.equal(privateAttachmentKey(candidate, candidateChat, ORIGIN), null, String(candidate))
  }

  assert.deepEqual(publicPathsFor(`chat_uploads/${filename}`), [
    `/api/v1/img/chat_uploads/${filename}`,
    `/storage/uploads/chat_uploads/${filename}`,
  ])
  for (const status of [403, 404]) assert.equal(refusesPublicRead(status), true)
  for (const status of [200, 206, 304, 401, 500]) assert.equal(refusesPublicRead(status), false)
  for (const status of [404, 405]) assert.equal(hasNoMutationRoute(status), true)
  for (const status of [200, 201, 204, 403, 422]) assert.equal(hasNoMutationRoute(status), false)
})

test("the backend generates, scopes and serves avatar objects as the acceptance assumes", async () => {
  const [files, media, logic, images, attachments, users, caddy, compose] = await Promise.all([
    repoFile("app/utils/files.py"),
    repoFile("app/services/user/media_service.py"),
    repoFile("app/services/user/logic.py"),
    repoFile("app/api/images.py"),
    repoFile("app/services/private_attachments.py"),
    repoFile("app/schemas/users.py"),
    repoFile("services/caddy/Caddyfile"),
    repoFile("docker-compose.live.yml"),
  ])
  // (a) The random part is 16 bytes from the CSPRNG after the owner-scoped prefix.
  assert.match(
    files,
    /def _gen_name\(prefix: str, ext: str\) -> str:\n {4}safe_prefix = normalize_filename_prefix\(prefix\)\n {4}token = secrets\.token_hex\(16\)/u
  )
  assert.match(files, /return f"\{safe_prefix\}_\{token\}\{ext\}"/u)
  assert.match(
    media,
    /async def upload_avatar\(\s*self, user: UserLike, file: UploadFile, \*, locale: str \| None = None\s*\) -> UserDTO:\n {8}user_identity = extract_user_id\(user\)/u
  )
  assert.match(
    media,
    /save_upload\(\s*file, "avatars", f"user_\{user_identity\}_avatar", locale=locale\s*\)/u
  )
  // (b) Deletion only removes keys under the owner's own prefix.
  assert.match(
    logic,
    /if not _is_owned_profile_media_path\(path, owner_id=owner_id, media_kind=media_kind\):\n {8}return False/u
  )
  for (const className of [
    "UserProfileBase",
    "UserPreferencesBase",
    "UserEducationBase",
    "UserAdminUpdate",
  ]) {
    const body = users.match(
      new RegExp(`class ${className}\\([^)]*\\):\\n((?: {4}.*\\n|\\n)+)`, "u")
    )
    assert.ok(body, `${className} is missing`)
    assert.doesNotMatch(body[1], /avatar/u, `${className} must not accept avatar input`)
  }
  // (c) Only reviewed public prefixes reach storage through either public path.
  const publicPrefixes = images.match(/_PUBLIC_S3_IMAGE_PREFIXES = \(([^)]*)\)/u)
  assert.ok(publicPrefixes)
  assert.match(publicPrefixes[1], /"avatars\/"/u)
  assert.doesNotMatch(publicPrefixes[1], /chat_uploads|event_files|quarantine/u)
  assert.match(
    images,
    /if is_private_attachment_path\(normalized_path\) or is_private_static_path\(\s*normalized_path\s*\):\s*raise_not_found/u
  )
  assert.match(attachments, /"chat": "chat_uploads"/u)
  const storagePaths = caddy.match(/path (\/storage\/uploads\/avatars\/\*[^\n]*)/u)
  assert.ok(storagePaths)
  assert.doesNotMatch(storagePaths[1], /chat_uploads|event_files|quarantine/u)
  assert.match(caddy, /respond @non_public_storage 404/u)
  assert.match(compose, /STORAGE_S3_BASE_URL: "\$\{LIVE_BASE_URL:\?required\}\/api\/v1\/img"/u)
})

test("avatar writes exist only as /users/me/avatar", async () => {
  const apiRoot = new URL("app/api/", repoUrl)
  const sources = (await readdir(apiRoot, { recursive: true })).filter((name) =>
    name.endsWith(".py")
  )
  const avatarRoutes = []
  for (const name of sources) {
    const source = await readFile(new URL(name.replaceAll("\\", "/"), apiRoot), "utf8")
    for (const match of source.matchAll(
      /@([a-z_]+)\.(get|post|put|patch|delete|api_route)\(\s*"([^"]*)"/gu
    )) {
      if (match[3].includes("avatar")) avatarRoutes.push([match[1], match[2], match[3]])
    }
  }
  assert.deepEqual(avatarRoutes.sort(), [
    ["users_router", "delete", "/me/avatar"],
    ["users_router", "post", "/me/avatar"],
  ])
  const users = await repoFile("app/api/users.py")
  assert.match(users, /users_router = APIRouter\(prefix="\/users", tags=\["users"\]\)/u)
  // Both handlers act on the session user, never on a user id from the request.
  assert.match(
    users,
    /async def upload_avatar\([\s\S]*?user: UserAuthDTO = Depends\(deps\.get_current_user_auth_dto\),[\s\S]*?service\.upload_avatar\(user, file, locale=locale\)/u
  )
  assert.match(
    users,
    /async def delete_avatar\([\s\S]*?user: UserAuthDTO = Depends\(deps\.get_current_user_auth_dto\),[\s\S]*?service\.delete_avatar\(user\)/u
  )
})

test("the live scenario uses real uploads, synthetic students and complete cleanup", async () => {
  const spec = await readFile(specUrl, "utf8")
  assert.match(spec, /uploadOwnAvatar\(page, syntheticPng\(/u)
  assert.match(spec, /uploadOwnAvatar\(otherStudentPage, syntheticPng\(/u)
  assert.match(spec, /deleteOwnAvatar\(otherStudentPage\)/u)
  assert.match(spec, /request\.post\(`\/api\/v1\/users\/\$\{ownerId\}\/avatar`/u)
  assert.match(spec, /request\.delete\(`\/api\/v1\/users\/\$\{ownerId\}\/avatar`/u)
  assert.match(spec, /for \(const method of \["PUT", "DELETE"\] as const\)/u)
  assert.match(spec, /data: \{ avatar_url: ownerAvatar \}/u)
  assert.equal(spec.match(/await expectOwnerAvatarUnchanged\(/gu)?.length, 3)
  assert.match(spec, /for \(const guess of guessedAvatarKeys\(ownerKey, ownerId\)\)/u)
  assert.match(spec, /independentRandomParts\(ownerVerdict\.randomHex, otherVerdict\.randomHex\)/u)
  assert.match(spec, /for \(const path of publicPathsFor\(privateKey\)\)/u)
  assert.match(spec, /\["anonymous", anonymous\],\s*\["member", page\.request\],/u)
  assert.match(spec, /if \(otherAvatarMayExist && otherPage\) await deleteOwnAvatar\(otherPage\)/u)
  assert.match(spec, /if \(ownerAvatarMayExist\) await deleteOwnAvatar\(page\)/u)
  assert.match(spec, /`\/api\/v1\/chats\/\$\{encodeURIComponent\(chatId\)\}`/u)
  assert.match(spec, /`\/api\/v1\/users\/\$\{encodeURIComponent\(student\.id\)\}`/u)
  assert.doesNotMatch(
    spec,
    /page\.route\(|route\.fulfill\(|routeWebSocket|addInitScript|waitForTimeout|setTimeout\(\(/u
  )
  assert.doesNotMatch(spec, /loginAs\(page, "student"\)|base64/u)
})

test("the live acceptance is collected and marked runnable in both Playwright projects", () => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url))
  const cli = fileURLToPath(new URL("../../node_modules/@playwright/test/cli.js", import.meta.url))
  // Listing loads the real fixtures and config without connecting to a live stand.
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "test",
      "--config=playwright.live.config.ts",
      `tests/e2e-live/${SPEC_FILE}`,
      "--list",
      "--forbid-only",
      "--reporter=json",
    ],
    {
      cwd,
      env: {
        ...process.env,
        TEST_PASSWORD: "p".repeat(24),
        LIVE_MAILPIT_URL: "http://127.0.0.1:25000",
      },
      encoding: "utf8",
      timeout: 30_000,
    }
  )
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  const tests = []
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (spec.file === SPEC_FILE) tests.push(...spec.tests)
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites) walk(suite)
  assert.deepEqual(tests.map((entry) => entry.projectName).sort(), ["desktop", "mobile"])
  for (const entry of tests) {
    assert.equal(entry.expectedStatus, "passed")
    assert.deepEqual(entry.annotations, [])
  }
})
