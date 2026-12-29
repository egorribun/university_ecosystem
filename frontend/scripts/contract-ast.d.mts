import type ts from "typescript"

export function stripJsComments(source: string): string
export function unwrapParens(node: ts.Expression): ts.Expression
export function visitActiveNodes(
  root: ts.Node,
  visitor: (node: ts.Node) => void,
  options?: { ignoreNestedFunctions?: boolean; ignoreFinally?: boolean }
): void
export function findTestCallbackBody(sourceFile: ts.SourceFile, title: string): ts.Node | null
