import type { HTMLAttributes, ReactNode } from "react"

type FadeSectionProps = HTMLAttributes<HTMLDivElement> & {
  children: ReactNode
}

/**
 * Thin wrapper that encapsulates the repeated `data-fade` pattern.
 *
 * All native `<div>` attributes (role, id, aria-*, style) are forwarded transparently.
 */
export default function FadeSection({ className, children, ...rest }: FadeSectionProps) {
  return (
    <div data-fade className={className} {...rest}>
      {children}
    </div>
  )
}
