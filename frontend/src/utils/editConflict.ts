import { isAxiosError } from "axios"

import { changedFields } from "@/utils/changedFields"

/**
 * The precondition of a save made from `version` (see docs/api/README.md).
 * A record read without a version is saved without one.
 */
export function ifMatch(version: string | null | undefined): Record<string, string> {
  return version ? { "If-Match": `"${version}"` } : {}
}

/** The server refused a save because the record changed after its version. */
export function isEditConflict(error: unknown): boolean {
  return isAxiosError(error) && error.response?.status === 412
}

/**
 * `latest` with the person's own changes on top: the fields of `draft` that
 * differ from what the form `opened` with, compared as `shown` presents them.
 */
export function rebaseOnto<Values extends object>(
  draft: Values,
  opened: Values,
  latest: Values,
  shown: (values: Values) => Values = (values) => values
): Values {
  const rebased = { ...latest }
  for (const field of Object.keys(changedFields(shown(draft), shown(opened)))) {
    rebased[field as keyof Values] = draft[field as keyof Values]
  }
  return rebased
}
