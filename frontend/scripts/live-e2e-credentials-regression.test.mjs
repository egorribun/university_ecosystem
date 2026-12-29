import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import test from "node:test"
import ts from "typescript"
import { requireLiveAdminPassword, resolveLiveRolePassword } from "./live-e2e-credentials.mjs"

const fixtureUrl = new URL("../tests/e2e-live/fixtures.ts", import.meta.url)
const redirectSpecUrl = new URL(
  "../tests/e2e-live/auth-safe-redirect.live.spec.ts",
  import.meta.url
)
const fallbackPassword = randomUUID()
const ownerPassword = randomUUID()

test("owned student login selects the per-run seeded password without exposing it", () => {
  const actualMatchesRuntime =
    resolveLiveRolePassword("student", fallbackPassword, true, {
      TEST_PASSWORD: ownerPassword,
    }) === ownerPassword
  assert.equal(actualMatchesRuntime, true)
})

test("standalone student and seeded teacher preserve their fallback passwords", () => {
  const standaloneStudentMatchesFallback =
    resolveLiveRolePassword("student", fallbackPassword, false, {
      TEST_PASSWORD: ownerPassword,
    }) === fallbackPassword
  const ownedTeacherMatchesFallback =
    resolveLiveRolePassword("teacher", fallbackPassword, true, {
      TEST_PASSWORD: ownerPassword,
    }) === fallbackPassword
  assert.equal(standaloneStudentMatchesFallback, true)
  assert.equal(ownedTeacherMatchesFallback, true)
})

test("owned student resolution fails closed for missing or blank injected passwords", () => {
  assert.throws(
    () => resolveLiveRolePassword("student", fallbackPassword, true, {}),
    /TEST_PASSWORD/u
  )
  assert.throws(
    () =>
      resolveLiveRolePassword("student", fallbackPassword, true, {
        TEST_PASSWORD: " \t ",
      }),
    /TEST_PASSWORD/u
  )
})

test("admin runtime-password contract remains unchanged", () => {
  const adminMatchesInjectedPassword =
    requireLiveAdminPassword({ TEST_PASSWORD: ownerPassword }) === ownerPassword
  assert.equal(adminMatchesInjectedPassword, true)
  assert.throws(() => requireLiveAdminPassword({}), /TEST_PASSWORD/u)
})

function unwrapTypeWrapper(node) {
  let current = node
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function getPropertyName(name) {
  if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))) {
    return name.text
  }
  return null
}

function findRolesObject(sourceText, fileName) {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true)
  let rolesInitializer
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === "ROLES") {
        rolesInitializer = declaration.initializer
      }
    }
  }
  assert.ok(rolesInitializer, "ROLES declaration must exist in fixtures.ts")
  const rolesObject = unwrapTypeWrapper(rolesInitializer)
  assert.ok(ts.isObjectLiteralExpression(rolesObject), "ROLES must be an object literal")
  return rolesObject
}

function getSingleObjectProperty(objectLiteral, propertyName, context) {
  const matches = objectLiteral.properties.filter(
    (property) => getPropertyName(property.name) === propertyName
  )
  assert.equal(matches.length, 1, `${context} must define exactly one ${propertyName} property`)
  assert.ok(
    ts.isPropertyAssignment(matches[0]),
    `${context}.${propertyName} must be a property assignment`
  )
  return matches[0]
}

test("fixture uses owner scope for role resolution and retains the standalone student fallback", async () => {
  const fixture = await readFile(fixtureUrl, "utf8")
  assert.match(
    fixture,
    /export function loginPasswordForRole\(role: Role\): string \{\s*return resolveLiveRolePassword\(\s*role,\s*ROLES\[role\]\.password,\s*activeOwnedSessionScope !== undefined,?\s*\)\s*\}/u,
    "the student resolver must use the fallback only outside owned-session scope"
  )
  assert.match(fixture, /ROLES\[role\]\.email,\s*loginPasswordForRole\(role\),/u)

  const rolesObject = findRolesObject(fixture, "fixtures.ts")
  const studentObject = unwrapTypeWrapper(
    getSingleObjectProperty(rolesObject, "student", "ROLES").initializer
  )
  assert.ok(ts.isObjectLiteralExpression(studentObject), "ROLES.student must be an object literal")
  assert.ok(
    ts.isStringLiteral(getSingleObjectProperty(studentObject, "email", "ROLES.student").initializer)
  )
  assert.ok(
    ts.isStringLiteral(
      getSingleObjectProperty(studentObject, "password", "ROLES.student").initializer
    )
  )

  const adminObject = unwrapTypeWrapper(
    getSingleObjectProperty(rolesObject, "admin", "ROLES").initializer
  )
  assert.ok(ts.isObjectLiteralExpression(adminObject), "ROLES.admin must be an object literal")
  const adminPassword = getSingleObjectProperty(adminObject, "password", "ROLES.admin").initializer
  assert.ok(
    ts.isCallExpression(adminPassword) &&
      ts.isIdentifier(adminPassword.expression) &&
      adminPassword.expression.text === "requireLiveAdminPassword" &&
      adminPassword.arguments.length === 0,
    "ROLES.admin.password must be strictly requireLiveAdminPassword() with no arguments or fallback"
  )
})

test("the direct redirect-login flow uses the same owned student password resolver", async () => {
  const redirectSpec = await readFile(redirectSpecUrl, "utf8")
  assert.match(redirectSpec, /import \{[^}]*loginPasswordForRole[^}]*\} from "\.\/fixtures"/u)
  assert.match(redirectSpec, /fill\(loginPasswordForRole\("student"\)\)/u)
  assert.doesNotMatch(redirectSpec, /ROLES\.student\.password/u)
})
