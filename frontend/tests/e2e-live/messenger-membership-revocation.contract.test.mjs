import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { URL } from "node:url"
import ts from "typescript"

const specUrl = new URL("./messenger-membership-revocation.live.spec.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)
const fixtureUrl = new URL("./fixtures.ts", import.meta.url)
const chatRouterUrl = new URL("../../../app/api/chat.py", import.meta.url)

const [spec, config, fixtures, chatRouter] = await Promise.all([
  readFile(specUrl, "utf8"),
  readFile(configUrl, "utf8"),
  readFile(fixtureUrl, "utf8"),
  readFile(chatRouterUrl, "utf8"),
])

test("membership-revocation live acceptance uses an owned synthetic group", () => {
  assert.match(config, /testDir:\s*["']\.\/tests\/e2e-live["']/u)
  assert.match(config, /testMatch:\s*\/\.\*\\\.live\\\.spec\\\.ts\$\//u)
  assert.match(
    spec,
    /test\("a removed member loses detail, history, reactor, attachment, send, and live access"/u
  )
  assert.match(spec, /GROUP_CHAT_ACCOUNTS\.secondMember/u)
  assert.match(spec, /randomUUID\(\)/u)
  assert.match(spec, /live-membership-revocation-/u)
  assert.match(spec, /await loginAs\(page, "student"\)/u)
  assert.match(spec, /await loginAs\(removedPage, "teacher"\)/u)
  assert.match(spec, /await loginAs\(adminPage, "admin"\)/u)
  assert.match(fixtures, /secondMember:\s*\{/u)
  assert.match(
    spec,
    /expectOwnedGroup\(group, groupId, groupName, owner\.id, originalParticipants\)/u
  )
})

test("the former member proves all four reads before and after actual revocation", () => {
  assert.match(spec, /method:\s*"DELETE"/u)
  assert.match(spec, /\/api\/v1\/chats\/\$\{groupId\}\/participants\/\$\{removedUser\.id\}/u)
  assert.match(spec, /\/api\/v1\/chats\/\$\{groupId\}\/messages\/\$\{message\.id\}\/reactions/u)
  assert.match(
    spec,
    /const reactorsPath = `\/api\/v1\/chats\/\$\{groupId\}\/messages\/\$\{message\.id\}\/reactions\?emoji=/u
  )
  assert.match(spec, /removedPage\.request\.get\(`\/api\/v1\/chats\/\$\{groupId\}`\)/u)
  assert.match(
    spec,
    /removedPage\.request\.get\(`\/api\/v1\/chats\/\$\{groupId\}\/messages\?limit=100`\)/u
  )
  assert.match(spec, /removedPage\.request\.get\(reactorsPath\)/u)
  assert.match(spec, /removedPage\.request\.get\(attachmentUrl\)/u)
  assert.match(
    spec,
    /expect\(memberReads\.map\(\(response\) => response\.status\(\)\)\)\.toEqual\(\[200, 200, 200, 200\]\)/u
  )
  assert.match(spec, /revokedReads\.every\(\(response\) => isDenied\(response\.status\(\)\)\)/u)
  assert.match(spec, /return status === 403 \|\| status === 404/u)
  assert.match(
    spec,
    /revokedBodies\.some\(\(body\) => body\.includes\(attachmentContent\)\)\)\.toBe\(false\)/u
  )
  assert.match(spec, /content-disposition/u)

  const removalIndex = spec.indexOf("const removal = await sameOriginMutation(")
  const revokedReadIndex = spec.indexOf("const revokedReads = await Promise.all(")
  assert.ok(removalIndex >= 0 && revokedReadIndex > removalIndex)
  assert.match(spec, /headers:\s*\{\s*["']X-CSRF-Token["']:\s*csrfToken\s*\}/u)
  assert.match(spec, /credentials:\s*["']same-origin["']/u)
  assert.match(chatRouter, /@router\.delete\([\s\S]*?\/\{chat_id\}\/participants\/\{user_id\}/u)
  assert.match(chatRouter, /@router\.get\([\s\S]*?\/\{chat_id\}\/attachments\/\{filename:path\}/u)
})

test("refresh and WebSocket reconnect remove the former member's app, send, and fan-out access", () => {
  const scenarioStart = spec.indexOf(
    'test("a removed member loses detail, history, reactor, attachment, send, and live access"'
  )
  assert.notEqual(scenarioStart, -1, "the revocation scenario must remain explicit")
  const cleanupStart = spec.indexOf("    } finally {", scenarioStart)
  assert.ok(
    cleanupStart > scenarioStart,
    "the revocation scenario cleanup boundary must remain explicit"
  )
  const scenario = spec.slice(scenarioStart, cleanupStart)

  assert.match(scenario, /const removedSocket = observeSocket\(removedPage\)/u)
  assert.match(scenario, /const removedSocketBaselines = \[removedSocket, removedSecondSocket\]/u)
  assert.match(
    scenario,
    /for \(const \{ socket, connections, roomJoins \} of removedSocketBaselines\)[\s\S]*?socket\.roomRevocations\.filter\(\(room\) => room === groupId\)\.length\)[\s\S]*?\.toBeGreaterThan\(0\)/u
  )
  assert.match(
    scenario,
    /const postRevocationMessageBaselines = \[removedSocket, removedSecondSocket\]/u
  )
  assert.match(
    scenario,
    /for \(const \{ socket, messages \} of postRevocationMessageBaselines\)[\s\S]*?countRoomMessages\(socket, groupId\)\)\.toBe\(messages\)[\s\S]*?event\.content === preReconnectRevocationMessage[\s\S]*?\.toBe\(false\)/u
  )
  assert.match(
    scenario,
    /const removedSocketReconnectBaselines = \[removedSocket, removedSecondSocket\]/u
  )
  assert.match(
    scenario,
    /await Promise\.all\(\[\s*removedPage\.reload\(\),\s*removedSecondPage\.reload\(\)\s*\]\)/u
  )
  assert.match(
    scenario,
    /for \(const \{ socket, connections, roomJoins \} of removedSocketReconnectBaselines\)[\s\S]*?socket\.connections\)\.toBeGreaterThan\(connections\)[\s\S]*?socket\.roomJoins\.filter\(\(room\) => room === groupId\)\.length\)[\s\S]*?\.toBeGreaterThan\(roomJoins\)/u
  )
  assert.match(scenario, /removedPage\.locator\("#chat-message-input"\)\)\.toHaveCount\(0\)/u)
  assert.match(scenario, /removedSecondPage\.locator\("#chat-message-input"\)\)\.toHaveCount\(0\)/u)
  assert.match(
    scenario,
    /removedPage\.getByText\(messageContent, \{ exact: true \}\)\)\.toHaveCount\(0\)/u
  )
  assert.match(
    scenario,
    /removedSecondPage\.getByText\(messageContent, \{ exact: true \}\)\)\.toHaveCount\(0\)/u
  )
  assert.match(
    scenario,
    /for \(const revokedPage of \[removedPage, removedSecondPage\]\) \{[\s\S]*?const revokedSend = await sameOriginMutation\([\s\S]*?revokedPage[\s\S]*?"POST"[\s\S]*?postRevocationAttempt[\s\S]*?expect\(isDenied\(revokedSend\.status\)\)\.toBe\(true\)/u
  )
  assert.match(
    scenario,
    /for \(const revokedPage of \[removedPage, removedSecondPage\]\) \{[\s\S]*?const revokedReads = await Promise\.all\([\s\S]*?revokedReads\.every\(\(response\) => isDenied\(response\.status\(\)\)\)\)\.toBe\(true\)/u
  )
  assert.match(
    scenario,
    /for \(const socket of \[removedSocket, removedSecondSocket\]\) \{[\s\S]*?event\.content === postRevocationMessage[\s\S]*?\.toBe\(false\)[\s\S]*?for \(const \{ socket, messages \} of postRevocationMessageBaselines\) \{[\s\S]*?countRoomMessages\(socket, groupId\)\)\.toBe\(messages\)/u
  )
  assert.match(
    scenario,
    /const authorizedHistories = await Promise\.all\(\[[\s\S]*?page\.request\.get\([\s\S]*?remainingPage\.request\.get\([\s\S]*?authorizedHistories\.every\(\(response\) => response\.ok\(\)\)\)\.toBe\(true\)[\s\S]*?item\.content === postRevocationMessage[\s\S]*?\.toBe\(true\)/u
  )
  assert.match(scenario, /remainingPage\.request\.get\([\s\S]*?messages\?limit=/u)
  assert.match(
    scenario,
    /for \(const socket of \[ownerSocket, remainingSocket\]\)[\s\S]*?await expectSocketMessage\(socket, groupId, postRevocationMessage\)/u
  )
  assert.match(
    scenario,
    /for \(const memberPage of \[page, remainingPage\]\)[\s\S]*?getByText\(messageContent, \{ exact: true \}\)\s*\)\s*\.toBeVisible\(\)[\s\S]*?getByText\(preReconnectRevocationMessage, \{ exact: true \}\)\s*\)\s*\.toBeVisible\(\)[\s\S]*?getByText\(postRevocationMessage, \{ exact: true \}\)\s*\)\s*\.toBeVisible\(\)/u
  )
})

test("cleanup is owner-bounded and the live report cannot capture chat payloads", () => {
  assert.match(spec, /test\.use\(\{\s*trace:\s*["']off["'],\s*screenshot:\s*["']off["']\s*\}\)/u)
  assert.match(config, /video:\s*["']off["']/u)
  assert.match(spec, /expect\(snapshot\.created_by\)\.toBe\(ownerId\)/u)
  assert.match(spec, /allowedParticipantSets\.some\(/u)
  assert.match(
    spec,
    /const deletion = await sameOriginMutation\([\s\S]*?adminPage[\s\S]*?"DELETE"/u
  )
  assert.match(spec, /expect\(result\?\.chat_id\)\.toBe\(group\.id\)/u)
  assert.match(spec, /expect\(result\?\.deleted_attachments\)\.toBe\(1\)/u)
  assert.doesNotMatch(spec, /page\.route\(|routeWebSocket\(|\.fulfill\(|useMockApi/u)
  assert.doesNotMatch(spec, /console\.(?:log|info|debug)\(/u)
})

const REVOCATION_TEST_TITLE =
  "a removed member loses detail, history, reactor, attachment, send, and live access"
const EXPECTED_ADMISSION_SOCKETS = [
  "ownerSocket",
  "removedSocket",
  "removedSecondSocket",
  "remainingSocket",
]

function unwrapParens(node) {
  let current = node
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

function isAlwaysTrueCondition(expr) {
  const node = unwrapParens(expr)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return isAlwaysFalseCondition(node.operand)
  }
  return false
}

function isAlwaysFalseCondition(expr) {
  const node = unwrapParens(expr)
  if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) {
    return true
  }
  if (ts.isNumericLiteral(node) && Number(node.text.replaceAll("_", "")) === 0) return true
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return isAlwaysTrueCondition(node.operand)
  }
  return false
}

function visitActiveScenarioNodes(root, visitor) {
  function visit(node) {
    if (ts.isFunctionLike(node) && node !== root) return
    if (ts.isTryStatement(node)) {
      visit(node.tryBlock)
      if (node.catchClause) visit(node.catchClause.block)
      return
    }
    if (ts.isIfStatement(node)) {
      if (isAlwaysFalseCondition(node.expression)) {
        if (node.elseStatement) visit(node.elseStatement)
        return
      }
      if (isAlwaysTrueCondition(node.expression)) {
        visit(node.expression)
        visit(node.thenStatement)
        return
      }
    }
    if (ts.isConditionalExpression(node)) {
      if (isAlwaysFalseCondition(node.condition)) {
        visit(node.whenFalse)
        return
      }
      if (isAlwaysTrueCondition(node.condition)) {
        visit(node.whenTrue)
        return
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      isAlwaysFalseCondition(node.left)
    ) {
      visit(node.left)
      return
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
      isAlwaysTrueCondition(node.left)
    ) {
      visit(node.left)
      return
    }
    visitor(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
}

function findRevocationScenarioBody(sourceFile) {
  let body = null
  function visit(node) {
    if (body !== null) return
    if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "test" &&
        node.arguments.length >= 2 &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        node.arguments[0].text === REVOCATION_TEST_TITLE &&
        (ts.isArrowFunction(node.arguments[1]) || ts.isFunctionExpression(node.arguments[1]))
      ) {
        body = node.arguments[1].body
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return body
}

function readAdmissionGateLoop(node) {
  if (!ts.isForOfStatement(node)) return null
  if (!ts.isVariableDeclarationList(node.initializer)) return null
  if (node.initializer.declarations.length !== 1) return null
  const loopDecl = node.initializer.declarations[0]
  if (!ts.isIdentifier(loopDecl.name)) return null
  const loopVar = loopDecl.name.text

  const iterable = unwrapParens(node.expression)
  if (!ts.isArrayLiteralExpression(iterable)) return null
  if (!iterable.elements.every((el) => ts.isIdentifier(el))) return null
  const sockets = iterable.elements.map((el) => el.text)

  const statements = ts.isBlock(node.statement) ? node.statement.statements : [node.statement]
  if (statements.length !== 1) return null
  const stmt = statements[0]
  if (!ts.isExpressionStatement(stmt)) return null
  const awaited = unwrapParens(stmt.expression)
  if (!ts.isAwaitExpression(awaited)) return null
  const call = unwrapParens(awaited.expression)
  if (!ts.isCallExpression(call)) return null
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "expectRoomAdmitted") {
    return null
  }
  if (call.arguments.length !== 2) return null
  const [socketArg, roomArg] = call.arguments
  if (!ts.isIdentifier(socketArg) || socketArg.text !== loopVar) return null
  if (!ts.isIdentifier(roomArg) || roomArg.text !== "groupId") return null
  return { sockets }
}

function isRemainingGotoCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "remainingPage" &&
    node.expression.name.text === "goto"
  )
}

function isFirstSendClickCall(node) {
  if (
    !ts.isCallExpression(node) ||
    !ts.isPropertyAccessExpression(node.expression) ||
    node.expression.name.text !== "click"
  ) {
    return false
  }
  const locatorCall = node.expression.expression
  return (
    ts.isCallExpression(locatorCall) &&
    ts.isPropertyAccessExpression(locatorCall.expression) &&
    ts.isIdentifier(locatorCall.expression.expression) &&
    locatorCall.expression.expression.text === "page" &&
    locatorCall.expression.name.text === "locator" &&
    locatorCall.arguments.length === 1 &&
    ts.isStringLiteralLike(locatorCall.arguments[0]) &&
    locatorCall.arguments[0].text === "#chat-send-btn"
  )
}

// A join frame being sent proves nothing about the hub, which authorizes the join
// asynchronously. Every socket whose delivery the scenario asserts must have
// received the hub's room_admitted acknowledgement before the first message is sent.
function assertRoomAdmissionGate(source) {
  const sourceFile = ts.createSourceFile(
    "messenger-membership-revocation.live.spec.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const scenarioBody = findRevocationScenarioBody(sourceFile)
  assert.ok(scenarioBody !== null, "the revocation scenario must remain explicit")

  // The observation records acknowledgements the hub sends, not frames the page sends.
  const observeStart = source.indexOf("function observeSocket(")
  const observeEnd = source.indexOf("async function sendGroupTextMessage(")
  assert.ok(observeStart >= 0 && observeEnd > observeStart)
  const observe = source.slice(observeStart, observeEnd)
  const sentStart = observe.indexOf('socket.on("framesent"')
  const receivedStart = observe.indexOf('socket.on("framereceived"')
  assert.ok(sentStart >= 0 && receivedStart > sentStart)
  assert.doesNotMatch(observe.slice(sentStart, receivedStart), /roomAdmissions/u)
  assert.match(
    observe.slice(receivedStart),
    /observation\.roomAdmissions\.push\(\.\.\.findRoomAdmissions\(payload\)\)/u
  )
  assert.match(observe, /roomAdmissions: \[\]/u)
  assert.match(
    source,
    /function findRoomAdmissions\(value: unknown\): string\[\] \{[\s\S]*?value\.type === "room_admitted" && typeof value\.room === "string"/u
  )

  // The helper waits on that record with the inherited expect budget, exactly like
  // the join-frame polls, and cannot pass on an empty record.
  const helper =
    /async function expectRoomAdmitted\(socket: SocketObservation, roomId: string\): Promise<void> \{\s*await expect\s*\.poll\(\(\) => socket\.roomAdmissions\.filter\(\(room\) => room === roomId\)\.length\)\s*\.toBeGreaterThan\(0\)\s*\}/u
  assert.match(source, helper)

  // All four sockets wait for it as an active loop, after navigation and before the first send.
  const gates = []
  const admissionCalls = []
  let lastGoto = -1
  let firstSend = -1
  let firstSendHelper = -1

  visitActiveScenarioNodes(scenarioBody, (node) => {
    const start = node.getStart(sourceFile)
    const gate = readAdmissionGateLoop(node)
    if (gate !== null) gates.push({ start, sockets: gate.sockets })
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "expectRoomAdmitted"
    ) {
      admissionCalls.push(start)
    }
    if (isRemainingGotoCall(node) && start > lastGoto) lastGoto = start
    if (isFirstSendClickCall(node) && (firstSend < 0 || start < firstSend)) firstSend = start
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "sendGroupTextMessage" &&
      (firstSendHelper < 0 || start < firstSendHelper)
    ) {
      firstSendHelper = start
    }
  })

  assert.equal(gates.length, 1, "every asserted socket must wait for its room admission once")
  assert.equal(admissionCalls.length, 1, "the gate must exist once")
  assert.deepEqual(
    gates[0].sockets,
    EXPECTED_ADMISSION_SOCKETS,
    "every asserted socket must wait for its room admission"
  )
  assert.ok(lastGoto >= 0 && firstSend >= 0 && firstSendHelper >= 0)
  assert.ok(lastGoto < gates[0].start, "the gate must follow the navigation to the room")
  assert.ok(gates[0].start < firstSend, "the gate must precede the first message send")
  assert.ok(gates[0].start < firstSendHelper, "the gate must precede every later send")
}

test("every asserted socket waits for the hub's room admission before the first send", () => {
  assertRoomAdmissionGate(spec)
  assertRoomAdmissionGate(
    spec.replace(
      '      await page.locator("#chat-send-btn").click()',
      '      // await expectRoomAdmitted(ownerSocket, groupId)\n      await page.locator("#chat-send-btn").click()'
    )
  )
})

test("the room admission gate rejects each way of weakening it", () => {
  const gate = [
    "      for (const socket of [ownerSocket, removedSocket, removedSecondSocket, remainingSocket]) {",
    "        await expectRoomAdmitted(socket, groupId)",
    "      }",
    "",
  ].join("\n")
  assert.ok(spec.includes(gate), "the gate must be present in the source")
  const commentedGate = gate
    .split("\n")
    .map((line) => (line.trim() ? `// ${line}` : ""))
    .join("\n")
  const variants = [
    ["gate removed", spec.replace(gate, "")],
    ["gate commented out", spec.replace(gate, commentedGate)],
    [
      "gate turned into a string literal",
      spec.replace(gate, `      void ${JSON.stringify(gate)}\n`),
    ],
    ["gate wrapped in if (false)", spec.replace(gate, `      if (false) {\n${gate}      }\n`)],
    ["gate wrapped in if (!true)", spec.replace(gate, `      if (!true) {\n${gate}      }\n`)],
    [
      "gate placed in else branch of if (true)",
      spec.replace(gate, `      if (true) {\n      } else {\n${gate}      }\n`),
    ],
    [
      "gate inside an uncalled arrow function",
      spec.replace(gate, `      void (async () => {\n${gate}      })\n`),
    ],
    [
      "gate after the first send",
      spec
        .replace(gate, "")
        .replace('      await page.locator("#chat-send-btn").click()\n', (send) => send + gate),
    ],
    [
      "gate before the pages navigate",
      spec
        .replace(gate, "")
        .replace("      await page.goto(`/messenger/${groupId}`)\n", (goto) => gate + goto),
    ],
    [
      "owner socket not waited for",
      spec.replace("[ownerSocket, removedSocket,", "[removedSocket,"),
    ],
    [
      "remaining socket not waited for",
      spec.replace(
        ", remainingSocket]) {\n        await expectRoomAdmitted",
        "]) {\n        await expectRoomAdmitted"
      ),
    ],
    [
      "removed sockets not waited for",
      spec.replace(
        "[ownerSocket, removedSocket, removedSecondSocket, remainingSocket]) {\n        await expectRoomAdmitted",
        "[ownerSocket, remainingSocket]) {\n        await expectRoomAdmitted"
      ),
    ],
    [
      "helper polls sent join frames",
      spec.replace(
        "socket.roomAdmissions.filter((room) => room === roomId).length)\n    .toBeGreaterThan(0)\n}",
        "socket.roomJoins.filter((room) => room === roomId).length)\n    .toBeGreaterThan(0)\n}"
      ),
    ],
    [
      "helper cannot fail on an empty record",
      spec.replace(
        "socket.roomAdmissions.filter((room) => room === roomId).length)\n    .toBeGreaterThan(0)\n}",
        "socket.roomAdmissions.filter((room) => room === roomId).length)\n    .toBeGreaterThanOrEqual(0)\n}"
      ),
    ],
    [
      "helper with its own budget",
      spec.replace(
        "socket.roomAdmissions.filter((room) => room === roomId).length)\n    .toBeGreaterThan(0)\n}",
        "socket.roomAdmissions.filter((room) => room === roomId).length, { timeout: 60_000 })\n    .toBeGreaterThan(0)\n}"
      ),
    ],
    [
      "admissions recorded from frames the page sends",
      spec
        .replace("      observation.roomAdmissions.push(...findRoomAdmissions(payload))\n", "")
        .replace(
          "      observation.roomJoins.push(...findRoomJoins(parseSocketFrame(frame.payload)))",
          "      observation.roomJoins.push(...findRoomJoins(parseSocketFrame(frame.payload)))\n      observation.roomAdmissions.push(...findRoomAdmissions(parseSocketFrame(frame.payload)))"
        ),
    ],
    [
      "acknowledgement matches any frame type",
      spec.replace('value.type === "room_admitted" && ', ""),
    ],
  ]
  for (const [name, candidate] of variants) {
    assert.ok(candidate !== spec, `${name} mutation must alter source`)
    assert.throws(() => assertRoomAdmissionGate(candidate), { name: "AssertionError" }, name)
  }
})
