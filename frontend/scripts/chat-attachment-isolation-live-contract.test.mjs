import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import ts from "typescript"

function requireMatch(source, pattern, message) {
  assert.ok(pattern.test(source), message)
}

function collectAstNodes(root) {
  const nodes = []
  const visit = (node) => {
    nodes.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return nodes
}

function getPropertyName(name) {
  if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))) {
    return name.text
  }
  return null
}

function isPropertyChain(node, segments) {
  let current = node
  for (let index = segments.length - 1; index > 0; index -= 1) {
    if (!ts.isPropertyAccessExpression(current) || current.name.text !== segments[index]) {
      return false
    }
    current = current.expression
  }
  return ts.isIdentifier(current) && current.text === segments[0]
}

function isExpectCall(node, matcherName, targetMatches, argsMatch) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === matcherName &&
    ts.isCallExpression(node.expression.expression) &&
    ts.isIdentifier(node.expression.expression.expression) &&
    node.expression.expression.expression.text === "expect" &&
    node.expression.expression.arguments.length >= 1 &&
    targetMatches(node.expression.expression.arguments[0]) &&
    argsMatch(node.arguments)
  )
}

async function readPrivateAttachmentRoute() {
  const source = await readFile(new URL("../../app/api/chat.py", import.meta.url), "utf8")
  const routeStart = source.indexOf("async def download_chat_attachment(")
  assert.notEqual(routeStart, -1, "chat attachment download route must exist")
  const routeEnd = source.indexOf("\n\n@router.", routeStart)
  assert.notEqual(routeEnd, -1, "chat attachment route must end before the next route")
  return source.slice(routeStart, routeEnd)
}

function assertBoundedStorageRead(route) {
  assert.equal(
    (route.match(/\.read_file\(/gu) ?? []).length,
    1,
    "the route must have exactly one storage read, covered by the size and URL guards"
  )
  requireMatch(
    route,
    /if max_size_bytes <= 0 or attachment\.size < 0 or attachment\.size > max_size_bytes:\s*raise_not_found[\s\S]*?\.read_file\(\s*storage_url,\s*max_bytes=attachment\.size\s*\)/u,
    "storage reads must be bounded by the authorized attachment size"
  )
  requireMatch(
    route,
    /parsed_storage_url = urlsplit\(attachment\.url\)\s*storage_url = urlunsplit\(parsed_storage_url\._replace\(query="", fragment=""\)\)\s*data = await _get_storage_backend\(\)\.read_file\(\s*storage_url,\s*max_bytes=attachment\.size\s*\)/u,
    "storage reads must normalize query and fragment without changing the authorized resource"
  )
  requireMatch(
    route,
    /if len\(data\) != attachment\.size:\s*raise_not_found/u,
    "the downloaded body must match its authorized metadata size"
  )
}

test("private attachment route checks membership before storage access", async () => {
  const route = await readPrivateAttachmentRoute()

  const membershipCheck = route.indexOf("membership.scalar_one_or_none()")
  const attachmentLookup = route.indexOf("select(Attachment)")
  const storageRead = route.indexOf(".read_file(")
  assert.ok(membershipCheck >= 0, "route must make a current membership decision")
  assert.ok(
    membershipCheck < attachmentLookup && attachmentLookup < storageRead,
    "membership must be checked before attachment metadata lookup and storage reads"
  )
  requireMatch(
    route,
    /if membership\.scalar_one_or_none\(\) is None:[\s\S]*?raise_forbidden/u,
    "the route must deny users with no current chat membership"
  )
  assertBoundedStorageRead(route)
})

for (const [label, before, after] of [
  [
    "single guarded storage read",
    "max_size_bytes = int(settings.chat_attachment_max_size_bytes)",
    "await _get_storage_backend().read_file(attachment.url)\n    max_size_bytes = int(settings.chat_attachment_max_size_bytes)",
  ],
  ["zero configured limit", "max_size_bytes <= 0", "max_size_bytes < 0"],
  ["negative metadata size", "attachment.size < 0", "False"],
  ["oversized metadata", "attachment.size > max_size_bytes", "False"],
  ["read byte limit", "max_bytes=attachment.size", "max_bytes=None"],
  [
    "normalized read URL",
    "storage_url, max_bytes=attachment.size",
    "attachment.url, max_bytes=attachment.size",
  ],
  ["query removal", 'query=""', "query=parsed_storage_url.query"],
  ["fragment removal", 'fragment=""', "fragment=parsed_storage_url.fragment"],
  ["body length check", "if len(data) != attachment.size:", "if len(data) == attachment.size:"],
]) {
  test("private attachment contract rejects missing " + label, async () => {
    const route = await readPrivateAttachmentRoute()
    assert.ok(route.includes(before), "the mutation must target the current route")
    assert.throws(() => assertBoundedStorageRead(route.replace(before, after)), {
      name: "AssertionError",
    })
  })
}

test("live attachment isolation scenario uses real member and outsider requests with owned cleanup", async () => {
  const spec = await readFile(
    new URL("../tests/e2e-live/chat-attachment-isolation.live.spec.ts", import.meta.url),
    "utf8"
  )
  const sourceFile = ts.createSourceFile(
    "chat-attachment-isolation.live.spec.ts",
    spec,
    ts.ScriptTarget.Latest,
    true
  )
  const nodes = collectAstNodes(sourceFile)

  assert.ok(
    nodes.some((node) => {
      if (
        !ts.isCallExpression(node) ||
        !isPropertyChain(node.expression, ["test", "use"]) ||
        node.arguments.length < 1 ||
        !ts.isObjectLiteralExpression(node.arguments[0])
      ) {
        return false
      }
      const trace = node.arguments[0].properties.find(
        (property) => getPropertyName(property.name) === "trace"
      )
      const screenshot = node.arguments[0].properties.find(
        (property) => getPropertyName(property.name) === "screenshot"
      )
      return (
        trace &&
        ts.isPropertyAssignment(trace) &&
        ts.isStringLiteral(trace.initializer) &&
        trace.initializer.text === "off" &&
        screenshot &&
        ts.isPropertyAssignment(screenshot) &&
        ts.isStringLiteral(screenshot.initializer) &&
        screenshot.initializer.text === "off"
      )
    }),
    "live output must not retain chat payloads"
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "loginAs" &&
        node.arguments.length === 2 &&
        node.arguments[0].getText(sourceFile) === "page" &&
        ts.isStringLiteral(node.arguments[1]) &&
        node.arguments[1].text === "student"
    ),
    "a normal seeded member must upload the file"
  )
  assert.ok(
    nodes.some((node) => isPropertyChain(node, ["GROUP_CHAT_ACCOUNTS", "nonMember"])),
    "the non-member must be a seeded account"
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isCallExpression(node) && isPropertyChain(node.expression, ["browser", "newContext"])
    ),
    "the outsider must have a separate authenticated context"
  )
  assert.ok(
    nodes.some(
      (node) =>
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "setInputFiles"
    ),
    "the attachment must use the real browser upload flow"
  )

  const outsiderDownloadNode = nodes.find(
    (node) =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "outsiderDownload" &&
      node.initializer &&
      ts.isAwaitExpression(node.initializer) &&
      ts.isCallExpression(node.initializer.expression) &&
      isPropertyChain(node.initializer.expression.expression, ["outsiderPage", "request", "get"]) &&
      node.initializer.expression.arguments.length === 1 &&
      node.initializer.expression.arguments[0].getText(sourceFile) === "attachment.url"
  )
  assert.ok(outsiderDownloadNode, "the outsider must request the real attachment API URL")

  const memberDownloadNode = nodes.find(
    (node) =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "memberDownload" &&
      node.initializer &&
      ts.isAwaitExpression(node.initializer) &&
      ts.isCallExpression(node.initializer.expression) &&
      isPropertyChain(node.initializer.expression.expression, ["page", "request", "get"]) &&
      node.initializer.expression.arguments.length === 1 &&
      node.initializer.expression.arguments[0].getText(sourceFile) === "attachment.url"
  )
  assert.ok(memberDownloadNode, "a group member must verify the stored object after denial")

  assert.ok(
    nodes.some((node) =>
      isExpectCall(
        node,
        "toContain",
        (target) =>
          ts.isArrayLiteralExpression(target) &&
          target.elements.length === 2 &&
          ts.isNumericLiteral(target.elements[0]) &&
          target.elements[0].text === "403" &&
          ts.isNumericLiteral(target.elements[1]) &&
          target.elements[1].text === "404",
        (args) =>
          args.length === 1 &&
          ts.isCallExpression(args[0]) &&
          isPropertyChain(args[0].expression, ["outsiderDownload", "status"])
      )
    ),
    "the outsider request must be denied with 403 or 404"
  )
  assert.ok(
    nodes.some((node) =>
      isExpectCall(
        node,
        "toBe",
        (target) =>
          ts.isCallExpression(target) &&
          isPropertyChain(target.expression, ["outsiderBody", "includes"]) &&
          target.arguments.length === 1 &&
          target.arguments[0].getText(sourceFile) === "markerBytes",
        (args) => args.length === 1 && args[0].kind === ts.SyntaxKind.FalseKeyword
      )
    ),
    "no marker bytes may reach the outsider"
  )
  assert.ok(
    nodes.some((node) =>
      isExpectCall(
        node,
        "toBe",
        (target) =>
          ts.isCallExpression(target) &&
          isPropertyChain(target.expression, ["memberDownload", "status"]),
        (args) => args.length === 1 && ts.isNumericLiteral(args[0]) && args[0].text === "200"
      )
    ),
    "the authorized member download must return 200"
  )
  assert.ok(
    nodes.some((node) =>
      isExpectCall(
        node,
        "toBe",
        (target) =>
          ts.isCallExpression(target) &&
          isPropertyChain(target.expression, ["memberBody", "equals"]) &&
          target.arguments.length === 1 &&
          target.arguments[0].getText(sourceFile) === "markerBytes",
        (args) => args.length === 1 && args[0].kind === ts.SyntaxKind.TrueKeyword
      )
    ),
    "the authorized member must retrieve the exact uploaded bytes"
  )

  assert.ok(
    outsiderDownloadNode.getStart(sourceFile) < memberDownloadNode.getStart(sourceFile),
    "outsider denial must precede authorized retrieval"
  )

  assert.ok(
    nodes.some(
      (node) =>
        ts.isTryStatement(node) &&
        node.finallyBlock &&
        collectAstNodes(node.finallyBlock).some(
          (inner) =>
            ts.isCallExpression(inner) &&
            ts.isIdentifier(inner.expression) &&
            inner.expression.text === "cleanupOwnedGroup"
        )
    ),
    "created resources must be cleaned in finally"
  )

  const exactOwnedGroupFn = nodes.find(
    (node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === "expectExactOwnedGroup" && node.body
  )
  assert.ok(exactOwnedGroupFn, "expectExactOwnedGroup helper must exist")
  const exactGroupNodes = collectAstNodes(exactOwnedGroupFn)
  assert.ok(
    exactGroupNodes.some(
      (node) => ts.isPropertyAccessExpression(node) && node.name.text === "created_by"
    ) &&
      exactGroupNodes.some(
        (node) => ts.isPropertyAccessExpression(node) && node.name.text === "participants"
      ),
    "cleanup must validate the creator and exact participant set"
  )

  const adminPreflightNode = nodes.find(
    (node) =>
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "loginAs" &&
      node.arguments.length === 2 &&
      node.arguments[0].getText(sourceFile) === "cleanupPage" &&
      ts.isStringLiteral(node.arguments[1]) &&
      node.arguments[1].text === "admin"
  )
  const firstResourceCreateNode = nodes.find(
    (node) =>
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "createOwnedGroup" &&
      node.arguments.length >= 1 &&
      node.arguments[0].getText(sourceFile) === "page"
  )
  assert.ok(
    adminPreflightNode &&
      firstResourceCreateNode &&
      adminPreflightNode.getStart(sourceFile) < firstResourceCreateNode.getStart(sourceFile),
    "admin cleanup preflight must precede group creation"
  )

  assert.equal(
    nodes.some(
      (node) =>
        (ts.isIdentifier(node) && node.text === "routeWebSocket") ||
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(node.left) &&
          node.left.text === "WebSocket" &&
          ts.isNewExpression(node.right) &&
          ts.isIdentifier(node.right.expression) &&
          node.right.expression.text === "Mock") ||
        (ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "delete_file")
    ),
    false,
    "the scenario must use real transport and supported cleanup"
  )

  const cleanupFn = nodes.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "cleanupOwnedGroup" && node.body
  )
  assert.ok(cleanupFn, "cleanup helper must be a bounded function")
  const cleanupNodes = collectAstNodes(cleanupFn)
  assert.ok(
    cleanupNodes.some(
      (node) =>
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "ownerSnapshotResponse"
    ),
    "cleanup must first verify the owned chat"
  )
  assert.ok(
    cleanupNodes.some(
      (node) =>
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "expectExactOwnedGroup" &&
        node.arguments.length >= 1 &&
        node.arguments[0].getText(sourceFile) === "ownerSnapshot"
    ),
    "cleanup must refuse a chat with unexpected ownership or members"
  )
  assert.ok(
    cleanupNodes.some(
      (node) =>
        ts.isCallExpression(node) && isPropertyChain(node.expression, ["cleanupPage", "evaluate"])
    ),
    "cleanup must use the authenticated application API"
  )
  assert.ok(
    cleanupNodes.some((node) => ts.isIdentifier(node) && node.text === "chatId"),
    "cleanup must delete only the verified chat id"
  )
  assert.equal(
    cleanupNodes.some(
      (node) =>
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "get" &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === "request" &&
        node.arguments.length === 1 &&
        node.arguments[0].getText(sourceFile) === "attachment.url"
    ),
    false,
    "the cleanup admin must not fetch the private attachment"
  )
})
