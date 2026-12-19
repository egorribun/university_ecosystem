import { cn } from "@/utils/cn"
import { cva, type VariantProps } from "class-variance-authority"
import type { ComponentPropsWithoutRef, ElementType, ReactNode } from "react"

// A badge keeps its label on one line: a wrapped label broke the pill into a
// two-line blob. A caller with free-length text (a teacher's name) opts back
// in with whitespace-normal. The line height is re-stated after the call-site
// classes in the component: tailwind-merge drops a leading-* that precedes a
// text size, and a call site may pass one (text-sm).
const badgeVariants = cva(
  "inline-flex items-center justify-center gap-1 whitespace-nowrap font-medium tracking-tight transition-colors duration-fast ease-out",
  {
    variants: {
      variant: {
        // A transparent 1px border keeps solid and outline badges the same size.
        solid: "border border-transparent",
        outline: "bg-transparent border",
      },
      tone: {
        default: "",
        primary: "",
        success: "",
        danger: "",
        info: "",
      },
      shape: {
        pill: "rounded-full",
        circle: "rounded-full aspect-square",
      },
      size: {
        xs: "",
        sm: "",
        md: "",
      },
    },
    compoundVariants: [
      // --- Sizing ---
      // The `length:` hint makes these font sizes. A bare `text-(--fs-…)`
      // compiles to `color: var(--fs-…)`, and cn() then dropped it for the
      // tone colour, so every badge inherited its parent's size.
      // Pill shape
      {
        shape: "pill",
        size: "xs",
        class: "min-h-6 px-2 text-(length:--fs-badge)",
      },
      {
        shape: "pill",
        size: "sm",
        class: "min-h-7 px-2.5 text-(length:--fs-badge-sm)",
      },
      {
        shape: "pill",
        size: "md",
        class: "min-h-8 px-3 text-(length:--fs-sm)",
      },
      // Circle shape
      {
        shape: "circle",
        size: "xs",
        class: "h-7 w-7 text-(length:--fs-badge)",
      },
      { shape: "circle", size: "sm", class: "h-8 w-8 text-(length:--fs-sm)" },
      {
        shape: "circle",
        size: "md",
        class: "h-10 w-10 text-(length:--fs-base)",
      },

      // --- Tones & Variants ---
      // Default
      {
        tone: "default",
        variant: "solid",
        class: "bg-(--bg-surface-hover) text-text-primary shadow-none",
      },
      {
        tone: "default",
        variant: "outline",
        class: "border-border-strong text-(--text-secondary)",
      },
      // Primary
      { tone: "primary", variant: "solid", class: "bg-brand text-inverse-text" },
      { tone: "primary", variant: "outline", class: "border-brand text-brand" },
      // Success
      { tone: "success", variant: "solid", class: "bg-success-bg text-success-text" },
      { tone: "success", variant: "outline", class: "border-success-text text-success-text" },
      // Danger
      { tone: "danger", variant: "solid", class: "bg-error-bg text-error-text" },
      { tone: "danger", variant: "outline", class: "border-error-text text-error-text" },
      // Info
      {
        tone: "info",
        variant: "solid",
        class: "bg-brand-subtle text-brand-subtle-text shadow-none",
      },
      { tone: "info", variant: "outline", class: "border-brand text-brand" },
    ],
    defaultVariants: {
      variant: "solid",
      tone: "default",
      shape: "pill",
      size: "sm",
    },
  }
)

type BadgeOwnProps<T extends ElementType> = VariantProps<typeof badgeVariants> & {
  as?: T
  leadingIcon?: ReactNode
  trailingIcon?: ReactNode
  label?: ReactNode
  className?: string
}

export type BadgeProps<T extends ElementType = "span"> = BadgeOwnProps<T> &
  Omit<ComponentPropsWithoutRef<T>, keyof BadgeOwnProps<T>>

// Only an unprefixed leading-* replaces the default: a variant such as
// md:leading-tight leaves the default in force below its breakpoint.
const hasLeadingClass = (className: string | undefined) =>
  className
    ?.split(/\s+/)
    .some((token) => token.startsWith("leading-") || token.startsWith("!leading-")) ?? false

export const Badge = <T extends ElementType = "span">({
  as,
  variant,
  tone,
  shape,
  size,
  leadingIcon,
  trailingIcon,
  className,
  label,
  children,
  ...rest
}: BadgeProps<T>) => {
  const Component = (as ?? "span") as ElementType
  const content = children ?? label
  const isInteractive = as === "button" || as === "a"

  return (
    <Component
      className={cn(
        badgeVariants({ variant, tone, shape, size }),
        isInteractive && "min-h-11 min-w-11",
        className,
        !hasLeadingClass(className) && "leading-none"
      )}
      {...rest}
    >
      {leadingIcon ? <span className="inline-flex items-center">{leadingIcon}</span> : null}
      <span>{content}</span>
      {trailingIcon ? <span className="inline-flex items-center">{trailingIcon}</span> : null}
    </Component>
  )
}

Badge.displayName = "Badge"
