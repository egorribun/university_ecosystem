import ts from "typescript"

const REGEX_PREV_TOKENS = new Set("=(,:;[!&|?{};\n")

function isHorizontalWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\r"
}

export function stripJsComments(source) {
  const chunks = []
  const templateBraceDepths = []
  let mode = "code"
  let prevNonSpace = ""
  let i = 0
  const len = source.length

  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]

    if (mode === "template") {
      if (ch === "\\" && i + 1 < len) {
        chunks.push(ch, next)
        i += 2
        continue
      }
      if (ch === "`") {
        chunks.push(ch)
        mode = "code"
        prevNonSpace = ch
        i += 1
        continue
      }
      if (ch === "$" && next === "{") {
        chunks.push("${")
        templateBraceDepths.push(0)
        mode = "code"
        prevNonSpace = "{"
        i += 2
        continue
      }
      chunks.push(ch)
      i += 1
      continue
    }

    if (ch === "/" && next === "/") {
      i += 2
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i += 1
      continue
    }

    if (ch === "/" && next === "*") {
      let newlines = 0
      i += 2
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") newlines += 1
        i += 1
      }
      if (i < len) i += 2
      if (newlines > 0) {
        chunks.push("\n".repeat(newlines))
        prevNonSpace = "\n"
      } else {
        chunks.push(" ")
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      const quote = ch
      chunks.push(quote)
      i += 1
      while (i < len) {
        const sc = source[i]
        if (sc === "\\" && i + 1 < len) {
          chunks.push(sc, source[i + 1])
          i += 2
          continue
        }
        chunks.push(sc)
        i += 1
        if (sc === quote) break
      }
      prevNonSpace = quote
      continue
    }

    if (ch === "`") {
      chunks.push(ch)
      mode = "template"
      i += 1
      continue
    }

    if (ch === "/" && (prevNonSpace === "" || REGEX_PREV_TOKENS.has(prevNonSpace))) {
      chunks.push(ch)
      i += 1
      let inCharClass = false
      while (i < len) {
        const rc = source[i]
        if (rc === "\\" && i + 1 < len) {
          chunks.push(rc, source[i + 1])
          i += 2
          continue
        }
        if (rc === "\n" || rc === "\r") break
        if (rc === "[") inCharClass = true
        else if (rc === "]") inCharClass = false
        chunks.push(rc)
        i += 1
        if (!inCharClass && rc === "/") break
      }
      prevNonSpace = "/"
      continue
    }

    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1] += 1
      } else if (ch === "}") {
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop()
          mode = "template"
        } else {
          templateBraceDepths[templateBraceDepths.length - 1] -= 1
        }
      }
    }

    chunks.push(ch)
    if (ch === "\n") prevNonSpace = "\n"
    else if (!isHorizontalWhitespace(ch)) prevNonSpace = ch
    i += 1
  }

  return chunks.join("")
}

export function unwrapParens(node) {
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

export function visitActiveNodes(root, visitor, options = {}) {
  const { ignoreNestedFunctions = false, ignoreFinally = false } = options
  function visit(node) {
    if (ignoreNestedFunctions && ts.isFunctionLike(node) && node !== root) return
    if (ignoreFinally && ts.isTryStatement(node)) {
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

export function findTestCallbackBody(sourceFile, title) {
  let body = null
  visitActiveNodes(sourceFile, (node) => {
    if (body !== null || !ts.isCallExpression(node)) return
    if (!ts.isIdentifier(node.expression) || node.expression.text !== "test") return
    if (node.arguments.length < 2) return
    const firstArg = node.arguments[0]
    const callback = node.arguments[1]
    if (!ts.isStringLiteralLike(firstArg) || firstArg.text !== title) return
    if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
      body = callback.body
    }
  })
  return body
}
