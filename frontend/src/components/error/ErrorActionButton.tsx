import type { ReactNode } from "react"

/*
 * The application shell renders the error fallbacks, so whatever they import
 * is preloaded on every page. The shared `Button` is also used by most lazy
 * routes; importing it here made the bundler emit Button as a separate chunk
 * in the initial preload graph. These are the exact class lists `Button`
 * renders for `variant="solid" | "outline"` at its default `md` size, and
 * ErrorActionButton.test.tsx pins the markup to `Button` itself.
 */
const BASE_CLASS =
  "group/button relative inline-flex items-center justify-center gap-2 overflow-hidden rounded-lg font-medium transition-colors duration-fast focus-ring-premium no-underline hover:no-underline focus-visible:no-underline motion-reduce:transition-none"
const MD_SIZE_CLASS = "min-h-12 px-5 py-2.5 text-(length:--fs-base)"
const VARIANT_CLASS = {
  solid:
    "bg-brand-solid text-on-brand hover:bg-brand-solid-hover disabled:bg-(--bg-disabled) disabled:text-(--text-disabled) aria-disabled:bg-(--bg-disabled) aria-disabled:text-(--text-disabled)",
  outline:
    "border border-border-subtle text-text-primary bg-transparent hover:border-border-strong hover:bg-(--bg-surface-hover) disabled:border-(--border-subtle) disabled:text-(--text-tertiary) aria-disabled:border-(--border-subtle) aria-disabled:text-(--text-tertiary)",
} as const

interface ErrorActionButtonProps {
  variant: keyof typeof VARIANT_CLASS
  onClick: () => void
  children: ReactNode
}

/** A fallback action that looks and behaves like `<Button type="button">`. */
export function ErrorActionButton({ variant, onClick, children }: ErrorActionButtonProps) {
  return (
    <button
      type="button"
      className={`${BASE_CLASS} ${VARIANT_CLASS[variant]} ${MD_SIZE_CLASS}`}
      onClick={onClick}
      data-haptic="light"
    >
      <span className="relative inline-flex min-w-0 items-center gap-2">{children}</span>
    </button>
  )
}
