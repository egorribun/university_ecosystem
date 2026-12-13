import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { AUDIT_ACTIONS, AUDIT_RESOURCE_TYPES } from "../auditFilterOptions"

type Parameter = { name: string; schema: { enum?: string[] } }

const auditParameters = (): Parameter[] => {
  const spec = JSON.parse(
    readFileSync(join(import.meta.dirname, "../../../../openapi.json"), "utf8")
  ) as { paths: Record<string, { get: { parameters: Parameter[] } }> }
  return spec.paths["/api/v1/admin/audit"]!.get.parameters
}

describe("audit filter options", () => {
  it.each([
    ["resource_type", AUDIT_RESOURCE_TYPES],
    ["action", AUDIT_ACTIONS],
  ] as const)("list exactly the values the API publishes for %s", (name, values) => {
    const published = auditParameters().find((parameter) => parameter.name === name)

    expect(published?.schema.enum).toBeDefined()
    expect([...values].sort()).toEqual([...published!.schema.enum!].sort())
  })
})
