/**
 * The entries of `values` that differ from what a form opened with. A save that
 * sends only these leaves every other field as the server has it now, which may
 * be newer than the form.
 */
export function changedFields<Values extends object>(
  values: Values,
  opened: Values
): Partial<Values> {
  return Object.fromEntries(
    Object.entries(values).filter(([key, value]) => value !== opened[key as keyof Values])
  ) as Partial<Values>
}
