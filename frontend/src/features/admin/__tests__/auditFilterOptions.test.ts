import { describe, expect, it } from "vitest"

import { AUDIT_ACTIONS, AUDIT_RESOURCE_TYPES } from "../auditFilterOptions"
import filterValues from "../auditFilterOptions.json"

describe("audit filter options", () => {
  it.each([
    ["resource types", AUDIT_RESOURCE_TYPES, filterValues.resource_types],
    ["actions", AUDIT_ACTIONS, filterValues.actions],
  ] as const)(
    "expose the committed %s list, sorted and without duplicates",
    (_name, values, source) => {
      expect(values).toEqual(source)
      expect(values.length).toBeGreaterThan(0)
      expect(new Set(values).size).toBe(values.length)
      expect([...values].sort()).toEqual(values)
    }
  )

  it("restricts filter options to the emitted values", () => {
    expect(AUDIT_RESOURCE_TYPES).toEqual(["profile"])
    expect(AUDIT_ACTIONS).toEqual(["delete", "export", "read"])
  })
})
