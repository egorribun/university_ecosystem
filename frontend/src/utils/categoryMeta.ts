export type CategoryMetaRule<T extends string> = {
  id: T
  labelKey: string
  color: string
}

/** Resolve display metadata for a category with an explicit fallback rule. */
export function resolveCategoryMeta<T extends string>(
  category: T,
  rules: readonly CategoryMetaRule<T>[],
  fallback: CategoryMetaRule<T>
): { labelKey: string; color: string } {
  const rule = rules.find((r) => r.id === category) ?? fallback
  return { labelKey: rule.labelKey, color: rule.color }
}
