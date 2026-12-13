import filterValues from "./auditFilterOptions.json"

// The values the audit endpoint accepts for its two filters; it answers 400 for
// anything else. The endpoint keeps both parameters plain strings in OpenAPI, so
// this file is their source on the client and tests/test_admin_audit_closure.py
// fails when it drifts from the backend allowlists.
export const AUDIT_RESOURCE_TYPES: readonly string[] = filterValues.resource_types
export const AUDIT_ACTIONS: readonly string[] = filterValues.actions
