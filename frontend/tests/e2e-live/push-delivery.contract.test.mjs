import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { URL } from "node:url"
import { runInNewContext } from "node:vm"
import test from "node:test"

import {
  REPLY_ENTRY_PINS,
  assertChatNotificationPins,
  assertChatNotificationPinsRejectDrift,
} from "./chat-notification-pins.mjs"

const specUrl = new URL("./push-delivery.live.spec.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)
const serviceWorkerUrl = new URL("../../src/sw/push.ts", import.meta.url)
const chatNotificationUrl = new URL(
  "../../../app/services/chat/notification_service.py",
  import.meta.url
)
const chatNotificationKeysUrl = new URL(
  "../../../app/core/chat_notification_keys.py",
  import.meta.url
)
const deliveryUrl = new URL("../../../app/services/notifications/delivery.py", import.meta.url)
const notificationContractUrl = new URL(
  "../../../app/core/notification_contract.py",
  import.meta.url
)
const notificationSchemaUrl = new URL(
  "../../../app/schemas/notification_delivery.py",
  import.meta.url
)
const notificationsApiUrl = new URL("../../../app/api/notifications.py", import.meta.url)
const notificationHelpersUrl = new URL("../../src/push/notification-helpers.ts", import.meta.url)
const liveComposeUrl = new URL("../../../docker-compose.live.yml", import.meta.url)

test("live Chromium proves post-action permission and real service-worker Web Push delivery", async () => {
  let spec
  try {
    spec = await readFile(specUrl, "utf8")
  } catch {
    assert.fail("the live push delivery acceptance scenario must exist")
  }

  const [
    config,
    serviceWorker,
    chatNotification,
    chatNotificationKeys,
    delivery,
    notificationContract,
    notificationSchema,
    notificationsApi,
    notificationHelpers,
    liveCompose,
  ] = await Promise.all([
    readFile(configUrl, "utf8"),
    readFile(serviceWorkerUrl, "utf8"),
    readFile(chatNotificationUrl, "utf8"),
    readFile(chatNotificationKeysUrl, "utf8"),
    readFile(deliveryUrl, "utf8"),
    readFile(notificationContractUrl, "utf8"),
    readFile(notificationSchemaUrl, "utf8"),
    readFile(notificationsApiUrl, "utf8"),
    readFile(notificationHelpersUrl, "utf8"),
    readFile(liveComposeUrl, "utf8"),
  ])

  assert.match(spec, /permission is requested only after the explicit settings action/u)
  assert.match(spec, /chat message reaches Chromium through its real push subscription/u)
  const chromiumChannelSetup = spec.indexOf('test.use({ channel: "chromium" })')
  const firstNativePushTest = spec.indexOf(
    'test("permission is requested only after the explicit settings action"'
  )
  assert.ok(
    chromiumChannelSetup >= 0 && chromiumChannelSetup < firstNativePushTest,
    "native push scenarios select full Chromium locally before declaring tests"
  )
  assert.doesNotMatch(
    config,
    /channel:\s*["']chromium["']/u,
    "full Chromium remains scoped to the native push spec"
  )
  assert.match(
    spec,
    /test\.use\(\{ nativePushChannel: "chrome" \}\)/u,
    "the push-subscribing recipient runs in persistent branded Google Chrome"
  )
  assert.doesNotMatch(spec, /nativePushChannel: "chromium"/u)
  assert.doesNotMatch(
    spec,
    /browser\.newContext\([\s\S]{0,400}?pushManager\.subscribe/u,
    "no off-the-record context may subscribe to Web Push"
  )
  assert.match(spec, /browserName !== "chromium"/u)
  assert.match(spec, /navigator\.userActivation\.isActive/u)
  assert.match(spec, /Notification\.requestPermission/u)
  assert.match(spec, /registration\.pushManager\.getSubscription\(\)/u)
  assert.match(spec, /registration\.getNotifications\(\)/u)
  assert.match(spec, /interface NotificationRow[\s\S]*?read: boolean/u)
  assert.match(
    spec,
    /interface NotificationListResponse[\s\S]*?has_more: boolean[\s\S]*?next_cursor: string \| null/u,
    "notification cleanup consumes the API's cursor-page contract"
  )
  assert.match(notificationsApi, /has_more=has_more,[\s\S]*?next_cursor=next_cursor/u)
  assert.match(spec, /persistedNotification\?\.read[\s\S]*?\.toBe\(false\)/u)
  assert.match(spec, /notification\.tag[\s\S]*?expectedNotificationId/u)
  assert.match(spec, /data\.notificationId[\s\S]*?expectedNotificationId/u)
  assert.match(spec, /notificationsWithTag[\s\S]*?\.toHaveLength\(\s*1\s*\)/u)
  assert.match(spec, /await page\.context\(\)\.grantPermissions\(\["notifications"\]/u)
  assert.match(spec, /await stubBreachedPasswordLookup\(page\)/u)
  assert.match(
    spec,
    /const installPermissionAudit = async[\s\S]*?page\.addInitScript\([\s\S]*?nativeRequestPermission\.apply/u
  )
  assert.match(spec, /loginAs\(senderPage, "student"\)/u)
  assert.match(spec, /getByRole\("button", \{ name: "Новый чат", exact: true \}\)/u)
  assert.match(spec, /\/api\/v1\/chats/u)
  assert.match(spec, /\/api\/v1\/chats\/\$\{chatId\}\/messages/u)
  assert.match(spec, /await expect\.poll\([\s\S]*?getNotifications\(\)[\s\S]*?message/u)
  assert.match(spec, /\/api\/v1\/push\/unsubscribe/u)
  assert.match(spec, /subscription\.unsubscribe\(\)/u)
  assert.match(spec, /interface PushSubscriptionReceipt[\s\S]*?endpoint\?: unknown/u)
  assert.match(spec, /let subscriptionEndpoint: string \| null = null/u)
  assert.match(
    spec,
    /subscription\?\.endpoint \?\? fallbackEndpoint/u,
    "cleanup must use the captured server endpoint if browser subscription state disappeared"
  )
  assert.match(
    spec,
    /const endpoint = subscription\?\.endpoint \?\? fallbackEndpoint\s+if \(!endpoint\) return \{ cleaned: false, row: null \}/u,
    "cleanup must fail closed when an attempted subscription has no deletable endpoint"
  )
  assert.match(
    spec,
    /if \(!csrfCookie\) \{\s*if \(subscription\) await subscription\.unsubscribe\(\)/u,
    "cleanup must fail closed without dereferencing an absent browser subscription"
  )
  assert.match(
    spec,
    /unsubscribeOnlyNativeSubscription\(page, subscriptionEndpoint\)/u,
    "failure cleanup must revoke only the exact endpoint created by this test"
  )
  assert.match(
    spec,
    /subscribed\.endpoint\s*===\s*subscriptionEndpoint[\s\S]*?toBe\(true\)/u,
    "the stored server binding must match the native browser endpoint"
  )
  assert.doesNotMatch(spec, /expect\(\s*subscribed\.endpoint\s*[,)]/u)
  assert.match(spec, /const deleteOnlyTestChat/u)
  assert.match(spec, /const deleteOnlyCreatedAccount/u)
  assert.match(spec, /entry\.email === email && entry\.full_name === fullName/u)
  assert.match(
    spec,
    /const listNotifications = async[\s\S]*?query\.set\("cursor", cursor\)/u,
    "notification reads can advance with the server-provided cursor"
  )
  assert.match(
    spec,
    /const listNotificationIdsMatching = async[\s\S]*?while \(true\)[\s\S]*?notificationPage\.has_more[\s\S]*?notificationPage\.next_cursor/u,
    "shared notification traversal walks all pages and rejects incomplete cursors"
  )
  assert.match(
    spec,
    /const listTestGroupNotificationIds = \(page: Page, path: string\)[\s\S]*?listNotificationIdsMatching/u,
    "group cleanup keeps its chat-path and message/reply filter on shared pagination"
  )
  assert.match(
    spec,
    /const findOnlyTestMessageNotificationId = async[\s\S]*?item\.type === "chat\.message" && item\.url === path && item\.body === message[\s\S]*?matches\.length > 1/u,
    "DM fallback requires the exact chat path, unique body, and chat.message type"
  )
  const directMessageCleanupStart = spec.indexOf("const deleteOnlyTestNotification")
  const directMessageCleanupEnd = spec.indexOf(
    "\n\nconst unsubscribeOnlyNativeSubscription",
    directMessageCleanupStart
  )
  const directMessageCleanup = spec.slice(directMessageCleanupStart, directMessageCleanupEnd)
  assert.match(
    directMessageCleanup,
    /if \(!notificationId\)[\s\S]*?findOnlyTestMessageNotificationId\(page, path, message\)[\s\S]*?if \(!notificationId\) return[\s\S]*?method: "DELETE"[\s\S]*?"X-CSRF-Token"/u,
    "DM cleanup deletes only the unique fallback ID with the owner page CSRF token"
  )
  assert.doesNotMatch(
    directMessageCleanup,
    /for \([^)]*notificationId of|DELETE[^\n]*notifications\/?\*|deleteAll/u,
    "DM cleanup never bulk-deletes shared-chat notifications"
  )
  const groupCleanupStart = spec.indexOf("const deleteOnlyTestGroupNotifications")
  const groupCleanupEnd = spec.indexOf("const listNotifications", groupCleanupStart)
  const groupCleanupFlow = spec.slice(groupCleanupStart, groupCleanupEnd)
  const collectGroupNotificationIds = groupCleanupFlow.indexOf(
    "const notificationIds = await listTestGroupNotificationIds(page, path)"
  )
  const deleteGroupNotifications = groupCleanupFlow.indexOf(
    "for (const notificationId of notificationIds)"
  )
  const verifyGroupNotifications = groupCleanupFlow.indexOf(
    "await listTestGroupNotificationIds(page, path)",
    deleteGroupNotifications
  )
  assert.ok(
    collectGroupNotificationIds >= 0 &&
      collectGroupNotificationIds < deleteGroupNotifications &&
      verifyGroupNotifications > deleteGroupNotifications,
    "cleanup snapshots all matching IDs before deleting and verifies none remain afterward"
  )
  const groupPaginationStart = spec.indexOf(
    "const listTestGroupNotificationIds = (page: Page, path: string)"
  )
  const groupPaginationEnd = spec.indexOf(
    "\n\nconst findOnlyTestMessageNotificationId",
    groupPaginationStart
  )
  const groupPaginationHelper = spec.slice(groupPaginationStart, groupPaginationEnd)
  assert.match(
    groupPaginationHelper,
    /item\.url === path[\s\S]*?item\.type === "chat\.message" \|\| item\.type === "chat\.reply"/u,
    "group pagination only targets chat-specific message and reply notifications"
  )
  assert.match(config, /name: "desktop"/u)
  assert.match(config, /name: "mobile"/u)
  assert.match(serviceWorker, /self\.addEventListener\("push"/u)
  assert.match(serviceWorker, /self\.registration\.showNotification\(title, options\)/u)
  assert.match(notificationHelpers, /tag: payload\.tag/u)
  assert.match(delivery, /payload_for_subscription\["tag"\] = str\(notification_id\)/u)
  assert.match(notificationContract, /"notificationId": str\(notification_id\)/u)
  assert.match(notificationSchema, /class NotificationOut[\s\S]*?read: bool/u)
  assert.match(chatNotification, /topic="chat\.message\.created"/u)
  assert.match(chatNotification, /push_via_outbox_only=True/u)
  assert.match(delivery, /webpush_module\._send_push_async\(subscription, prepared\)/u)
  assert.match(liveCompose, /VAPID_PRIVATE_KEY: \$\{LIVE_VAPID_PRIVATE_KEY/u)

  const permissionFlowStart = spec.indexOf(
    'test("permission is requested only after the explicit settings action'
  )
  const deliveryFlowStart = spec.indexOf(
    'test("chat message reaches Chromium through its real push subscription'
  )
  assert.ok(permissionFlowStart >= 0 && deliveryFlowStart > permissionFlowStart)
  const permissionFlow = spec.slice(permissionFlowStart, deliveryFlowStart)
  assert.match(permissionFlow, /Notification\.permission[\s\S]*?"default"/u)
  assert.match(permissionFlow, /await installPermissionAudit\(page\)/u)
  assert.match(permissionFlow, /requestsBeforeAction[\s\S]*?\.toHaveLength\(0\)/u)
  assert.match(
    permissionFlow,
    /pushSwitch\.click\(\)[\s\S]*?requestsAfterAction\[0\]\?\.isActive[\s\S]*?\.toBe\(\s*true\s*\)/u
  )
  assert.doesNotMatch(
    permissionFlow,
    /grantPermissions|page\.route|PushManager\.prototype|vi\.mock/u
  )

  assert.doesNotMatch(
    spec,
    /routeWebSocket|PushManager\.prototype|ServiceWorkerRegistration\.prototype|vi\.mock/u
  )
  assert.doesNotMatch(spec, /\/api\/v1\/push\/send|\/api\/v1\/notifications\/broadcast/u)
  assert.match(
    spec,
    /const subscribePromise = page\.waitForResponse\([\s\S]*?\/api\/v1\/push\/subscribe/u
  )
  assert.match(spec, /deleteOnlyCreatedAccount\(adminPage, email, fullName\)/u)

  assert.match(
    chatNotification,
    /if chat_type != "group":\s*return sender_name, body_preview\s*title = chat_name or translate\(\s*"notifications\.chat\.unnamed_group"[\s\S]*?f"\{sender_name\}: \{body_preview\}"/u
  )
  // The reply entry's type, key and link come from the module the deletion paths
  // also read, and its site keeps the topic and outbox-only push.
  assertChatNotificationPins(REPLY_ENTRY_PINS, {
    keys: chatNotificationKeys,
    producer: chatNotification,
  })
  assert.match(notificationContract, /"chat\.": "chat\.message\.created"/u)
  assert.match(notificationsApi, /topic = infer_notification_topic\(type_raw\)/u)
  assert.match(notificationSchema, /topic: SanitizedInput/u)

  const groupReplyStart = spec.indexOf(
    'test("quoted group author gets one chat.reply push with group context and no generic duplicate'
  )
  assert.ok(groupReplyStart >= 0, "the real group-reply Web Push scenario must be registered")
  const groupReplyFlow = spec.slice(groupReplyStart)
  assert.match(groupReplyFlow, /getByRole\("tab", \{ name: "Группа", exact: true \}\)/u)
  assert.match(groupReplyFlow, /participantIds[\s\S]*?expectedMemberIds = participantIds/u)
  assert.match(groupReplyFlow, /new Set\(participantIds\)/u)
  const responseGroupId = groupReplyFlow.indexOf("chatId = group.id")
  assert.ok(
    responseGroupId >= 0,
    "the candidate ID is captured only after validating the create response"
  )
  for (const identityCheck of [
    'if (typeof group.id !== "string"',
    'expect(group.chat_type).toBe("group")',
    "expect(group.name).toBe(groupName)",
    "expect(group.created_by).toBe(owner.id)",
    "expect(group.participants).toHaveLength(3)",
    "expect(new Set(group.participants.map((participant) => participant.id)))",
  ]) {
    const checkIndex = groupReplyFlow.indexOf(identityCheck)
    assert.ok(
      checkIndex >= 0 && checkIndex < responseGroupId,
      `group identity check precedes cleanup ID capture: ${identityCheck}`
    )
  }
  assert.match(
    spec,
    /const findOnlyOwnedGroup = async[\s\S]*?expect\(group\.participants\)\.toHaveLength\(expectedMemberIds\.length\)[\s\S]*?new Set\(expectedMemberIds\)/u,
    "cleanup ownership requires exact participant count and membership"
  )
  const cleanupStart = groupReplyFlow.indexOf("const cleanupGroup:")
  const cleanupRevalidation = groupReplyFlow.indexOf("findOnlyOwnedGroup(", cleanupStart)
  const cleanupNotifications = groupReplyFlow.lastIndexOf(
    "deleteOnlyTestGroupNotifications(memberPage, ownedCleanupGroupId)"
  )
  const cleanupChat = groupReplyFlow.lastIndexOf(
    "deleteOnlyTestChat(adminPage!, ownedCleanupGroupId)"
  )
  assert.ok(
    cleanupRevalidation >= 0 &&
      cleanupRevalidation < cleanupNotifications &&
      cleanupRevalidation < cleanupChat,
    "cleanup re-resolves the unique owner-controlled group before deleting notifications or the chat"
  )
  assert.match(groupReplyFlow, /if \(chatId && resolvedGroupId !== chatId\)/u)
  assert.match(groupReplyFlow, /reply_to\?\.id[\s\S]*?quotedMessageId/u)
  assert.match(groupReplyFlow, /quotedAuthorReplies[\s\S]*?toHaveLength\(1\)/u)
  assert.match(groupReplyFlow, /quotedAuthorGenericReplies[\s\S]*?toHaveLength\(0\)/u)
  // Reading an open chat marks the reader's bell entries for it read, so the
  // quoted author must leave the chat before the reply is sent. Otherwise the
  // "remains unread" assertion races the entry's commit.
  const ownerSeesQuoted = groupReplyFlow.indexOf(
    "await expect(ownerLog.getByText(quotedText, { exact: true })).toBeVisible()"
  )
  const quotedAuthorLeavesChat = groupReplyFlow.indexOf(
    'await page.goto("/settings?tab=3")',
    ownerSeesQuoted
  )
  const replyArmed = groupReplyFlow.indexOf('recipientObservation.arm("reply"')
  assert.ok(
    ownerSeesQuoted >= 0 &&
      quotedAuthorLeavesChat > ownerSeesQuoted &&
      replyArmed > quotedAuthorLeavesChat,
    "the quoted author leaves the chat before the reply that must stay unread is sent"
  )
  const finalGenericStart = groupReplyFlow.indexOf("const thirdMemberNotifications =")
  const thirdReplyStart = groupReplyFlow.indexOf(
    "const thirdMemberReplyNotifications",
    finalGenericStart
  )
  assert.ok(finalGenericStart >= 0 && thirdReplyStart > finalGenericStart)
  const finalGenericAssertions = groupReplyFlow.slice(finalGenericStart, thirdReplyStart)
  assert.match(
    finalGenericAssertions,
    /const thirdMemberGenericNotifications = thirdMemberNotifications\.filter\([\s\S]*?item\.type === "chat\.message"[\s\S]*?item\.url === chatPath[\s\S]*?item\.body === expectedReplyBody/u
  )
  assert.match(
    finalGenericAssertions,
    /expect\(\s*thirdMemberGenericNotifications[\s\S]*?toHaveLength\(1\)/u,
    "the final read after the poll still has exactly one generic notification"
  )
  const thirdReplyFilterEnd = groupReplyFlow.indexOf("    expect(", thirdReplyStart)
  assert.ok(thirdReplyFilterEnd > thirdReplyStart)
  const thirdReplyFilter = groupReplyFlow.slice(thirdReplyStart, thirdReplyFilterEnd)
  assert.match(
    thirdReplyFilter,
    /item\.type === "chat\.reply" && item\.url === chatPath/u,
    "the third-member exclusion scans every reply notification for the chat"
  )
  assert.doesNotMatch(
    thirdReplyFilter,
    /item\.(?:title|body)/u,
    "reply exclusion cannot hide notifications with unexpected title or body"
  )
  assert.match(
    groupReplyFlow.slice(thirdReplyFilterEnd),
    /thirdMemberReplyNotifications[\s\S]*?toHaveLength\(0\)/u,
    "the third member must not receive a reply-specific notification"
  )
  assert.match(groupReplyFlow, /inAppReply\?\.topic[\s\S]*?chat\.message\.created/u)
  assert.match(groupReplyFlow, /nativeReply\?\.notificationId[\s\S]*?expectedNotificationId/u)
  assert.match(groupReplyFlow, /nativeReply\?\.topic[\s\S]*?chat\.message\.created/u)
  assert.match(groupReplyFlow, /nativeReply\?\.repliedToMessageId[\s\S]*?quotedMessageId/u)
  assert.match(groupReplyFlow, /nativeReply\?\.replyingMessageId[\s\S]*?replyMessageId/u)
  assert.match(
    groupReplyFlow,
    /deleteOnlyTestGroupNotifications\(memberPage, ownedCleanupGroupId\)/u
  )
  assert.match(groupReplyFlow, /deleteOnlyTestChat\(adminPage!, ownedCleanupGroupId\)/u)
  assert.doesNotMatch(
    groupReplyFlow,
    /routeWebSocket|PushManager\.prototype|ServiceWorkerRegistration\.prototype|vi\.mock/u
  )
})

test("notification cleanup traverses all pages and keeps the DM fallback unique", async () => {
  const spec = await readFile(specUrl, "utf8")
  const helperStart = spec.indexOf("const listNotificationIdsMatching = async")
  const helperEnd = spec.indexOf("\n\nconst deleteOnlyTestNotification", helperStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "shared pagination helpers are present")

  const typescriptModule = await import("typescript")
  const typescript = typescriptModule.default ?? typescriptModule
  const compiled = typescript.transpileModule(spec.slice(helperStart, helperEnd), {
    compilerOptions: {
      target: typescript.ScriptTarget.ES2022,
      module: typescript.ModuleKind.None,
    },
  })
  const path = "/messenger/owned-chat"
  const calls = []
  const pages = new Map([
    [
      null,
      {
        items: [
          { id: "owned-group-message", url: path, type: "chat.message", body: "group body" },
          {
            id: "other-chat-same-body",
            url: "/messenger/other",
            type: "chat.message",
            body: "dm body",
          },
          { id: "same-chat-reply", url: path, type: "chat.reply", body: "dm body" },
          { id: "same-chat-other-body", url: path, type: "chat.message", body: "other body" },
        ],
        has_more: true,
        next_cursor: "cursor-1",
      },
    ],
    [
      "cursor-1",
      {
        items: [
          { id: "owned-group-reply", url: path, type: "chat.reply", body: "reply body" },
          { id: "dm-match-on-later-page", url: path, type: "chat.message", body: "dm body" },
          { id: "unrelated-type", url: path, type: "system", body: "dm body" },
        ],
        has_more: false,
        next_cursor: null,
      },
    ],
  ])
  const helpersFor = (listNotifications) =>
    runInNewContext(
      `${compiled.outputText}\n({ listTestGroupNotificationIds, findOnlyTestMessageNotificationId })`,
      { listNotifications }
    )
  const listNotifications = async (_page, cursor) => {
    calls.push(cursor)
    assert.ok(pages.has(cursor), "the helper requests only known continuation pages")
    return pages.get(cursor)
  }
  const helpers = helpersFor(listNotifications)

  assert.deepEqual(Array.from(await helpers.listTestGroupNotificationIds({}, path)), [
    "owned-group-message",
    "same-chat-reply",
    "same-chat-other-body",
    "owned-group-reply",
    "dm-match-on-later-page",
  ])
  assert.deepEqual(calls, [null, "cursor-1"])

  calls.length = 0
  assert.equal(
    await helpers.findOnlyTestMessageNotificationId({}, path, "dm body"),
    "dm-match-on-later-page"
  )
  assert.deepEqual(calls, [null, "cursor-1"])

  const duplicate = helpersFor(async (_page, cursor) => ({
    items: [
      {
        id: cursor ? "duplicate-two" : "duplicate-one",
        url: path,
        type: "chat.message",
        body: "dm body",
      },
    ],
    has_more: cursor === null,
    next_cursor: cursor === null ? "cursor-1" : null,
  }))
  await assert.rejects(
    () => duplicate.findOnlyTestMessageNotificationId({}, path, "dm body"),
    /multiple exact message notifications/u,
    "ambiguous cleanup fails closed instead of deleting multiple shared-chat notifications"
  )

  const incompletePage = helpersFor(async () => ({ items: [], next_cursor: null }))
  await assert.rejects(
    () => incompletePage.findOnlyTestMessageNotificationId({}, path, "dm body"),
    /omitted its continuation flag/u,
    "cleanup fails closed when a page omits has_more"
  )

  const brokenCursor = helpersFor(async (_page, cursor) => ({
    items: [],
    has_more: true,
    next_cursor: cursor ?? "repeat",
  }))
  await assert.rejects(
    () => brokenCursor.findOnlyTestMessageNotificationId({}, path, "dm body"),
    /invalid continuation cursor/u,
    "a repeated cursor fails closed instead of looping or leaving notifications behind"
  )

  const noMatch = helpersFor(async () => ({
    items: [],
    has_more: false,
    next_cursor: null,
  }))
  assert.equal(await noMatch.findOnlyTestMessageNotificationId({}, path, "missing"), null)
})

// Execute the real permission scenario with browser boundaries replaced, so these
// tests cover its ownership/error lifecycle without launching a browser.
async function permissionScenarioHarness() {
  const spec = await readFile(specUrl, "utf8")
  const { default: ts } = await import("typescript")
  const { expect: playwrightExpect } = await import("@playwright/test")
  const ast = ts.createSourceFile("spec.ts", spec, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const declaration = ast.statements.find(
    (statement) =>
      ts.isExpressionStatement(statement) &&
      ts.isCallExpression(statement.expression) &&
      statement.expression.expression.getText(ast) === "test" &&
      statement.expression.arguments[0]?.text ===
        "permission is requested only after the explicit settings action"
  )
  assert.ok(declaration, "the exact live permission scenario remains present")
  const callback = declaration.expression.arguments[1]
  const compiled = ts.transpileModule(`const scenario = ${callback.getText(ast)}; scenario`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText

  return async (failures = {}, setupStage = "body") => {
    const events = []
    const cleanupCalls = []
    const failPrimary = (stage) => {
      if (stage === setupStage && Object.hasOwn(failures, "primary")) throw failures.primary
    }
    let clicked = false
    const pushSwitch = {
      click: async () => {
        clicked = true
      },
    }
    const expect = (value, ...rest) =>
      value === pushSwitch
        ? { toBeVisible: async () => {}, not: { toBeChecked: async () => {} } }
        : playwrightExpect(value, ...rest)
    expect.poll = playwrightExpect.poll
    const page = {
      evaluate: async () => {
        failPrimary("body")
        return { supported: true, permission: "default", hasSubscription: false }
      },
      on: () => {},
      goto: async () => {},
      getByRole: () => pushSwitch,
    }
    const adminPage = {}
    const adminContext = {
      newPage: async () => {
        events.push("new-page")
        failPrimary("new-page")
        return adminPage
      },
      close: async () => {
        events.push("close")
        if (Object.hasOwn(failures, "close")) throw failures.close
      },
    }
    const scenario = runInNewContext(compiled, {
      AggregateError,
      process: { env: { LIVE_BASE_URL: "https://localhost:41799" } },
      randomUUID: () => "unit-identity",
      freshPassword: () => "unused-by-unit-probe",
      test: { skip: (condition) => assert.equal(condition, false) },
      expect,
      loginAs: async (candidate, role) => {
        assert.equal(candidate, adminPage)
        assert.equal(role, "admin")
        failPrimary("login")
      },
      installPermissionAudit: async () => {},
      registerSyntheticAccount: async (_page, _name, _email, _password, attempted) => {
        events.push("register")
        attempted()
        failPrimary("registration")
      },
      expandPushAccordion: async () => {},
      readPermissionAudit: async () => (clicked ? [{ isActive: true }] : []),
      deleteOnlyCreatedAccount: async (...args) => {
        events.push("cleanup")
        cleanupCalls.push(args)
        if (Object.hasOwn(failures, "cleanup")) throw failures.cleanup
      },
    })
    let rejected = false
    let error
    try {
      await scenario(
        {
          page,
          browserName: "chromium",
          browser: {
            newContext: async () => {
              events.push("new-context")
              failPrimary("new-context")
              return adminContext
            },
          },
        },
        { project: { name: "mobile" } }
      )
    } catch (caught) {
      rejected = true
      error = caught
    }
    for (const args of cleanupCalls) {
      assert.deepEqual(
        args,
        [
          adminPage,
          "live-push-permission-mobile-unit-identity@university.dev",
          "Live Push Permission mobile unit-identity",
        ],
        "cleanup remains limited to this scenario's exact generated account"
      )
    }
    return { events, cleanupCalls, rejected, error }
  }
}

test("permission lifecycle attempts cleanup and close independently in every failure combination", async () => {
  const run = await permissionScenarioHarness()
  const names = ["primary", "cleanup", "close"]
  for (let mask = 0; mask < 8; mask++) {
    const failures = Object.fromEntries(
      names.flatMap((name, index) =>
        mask & (1 << index) ? [[name, new Error(`${name} sentinel`)]] : []
      )
    )
    const result = await run(failures)
    assert.deepEqual(result.events, ["new-context", "new-page", "register", "cleanup", "close"])
    const expected = names
      .filter((name) => Object.hasOwn(failures, name))
      .map((name) => failures[name])
    assert.equal(result.rejected, expected.length > 0)
    if (expected.length === 1) assert.equal(result.error, expected[0])
    if (expected.length > 1) {
      assert.ok(result.error instanceof AggregateError)
      assert.deepEqual(Array.from(result.error.errors), expected)
      expected.forEach((failure, index) => assert.equal(result.error.errors[index], failure))
    }
  }
})

test("permission lifecycle preserves falsy single failures and ordered aggregate members", async () => {
  const run = await permissionScenarioHarness()
  for (const value of [undefined, null, false, 0]) {
    for (const stage of ["primary", "cleanup", "close"]) {
      const result = await run({ [stage]: value })
      assert.equal(result.rejected, true)
      assert.equal(result.error, value)
      assert.equal(result.events.at(-1), "close")
    }
    const result = await run({ primary: value, cleanup: value, close: value })
    assert.equal(result.rejected, true)
    assert.ok(result.error instanceof AggregateError)
    assert.deepEqual(Array.from(result.error.errors), [value, value, value])
  }
})

test("permission setup failures never delete an unattempted account and close only owned context", async () => {
  const run = await permissionScenarioHarness()
  for (const stage of ["new-context", "new-page", "login"]) {
    for (const primary of [new Error("setup sentinel"), undefined]) {
      const result = await run({ primary }, stage)
      assert.equal(result.rejected, true)
      assert.equal(result.error, primary)
      assert.equal(result.cleanupCalls.length, 0)
      assert.equal(result.events.includes("close"), stage !== "new-context")
    }
  }
  for (const stage of ["new-page", "login"]) {
    const primary = new Error("setup sentinel")
    const close = new Error("close sentinel")
    const result = await run({ primary, close }, stage)
    assert.equal(result.cleanupCalls.length, 0)
    assert.ok(result.error instanceof AggregateError)
    assert.deepEqual(Array.from(result.error.errors), [primary, close])
    assert.equal(result.error.errors[0], primary)
    assert.equal(result.error.errors[1], close)
  }
  for (const primary of [new Error("registration result lost"), undefined, null, false, 0]) {
    const result = await run({ primary }, "registration")
    assert.equal(result.rejected, true)
    assert.equal(result.error, primary)
    assert.equal(result.cleanupCalls.length, 1)
    assert.equal(result.events.at(-1), "close")
  }
})

test("the chat reply pins reject a drifted key module or producer", async () => {
  const [keys, producer] = await Promise.all([
    readFile(chatNotificationKeysUrl, "utf8"),
    readFile(chatNotificationUrl, "utf8"),
  ])
  assertChatNotificationPinsRejectDrift(REPLY_ENTRY_PINS, { keys, producer })
})
