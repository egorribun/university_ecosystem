/**
 * Thin bar shown while a list refreshes in the background. It takes no height:
 * a bar in the flow moved the whole list down when the refresh started and up
 * again when it ended. It sits in the gap above the list.
 */
export function RefetchBar() {
  return (
    <div className="relative h-0" aria-hidden="true">
      <div className="absolute inset-x-0 -top-3 h-0.5 rounded-full bg-brand/[calc(var(--opacity-medium)*100%)] animate-pulse" />
    </div>
  )
}
