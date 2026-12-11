import {
  forwardRef,
  type ElementType,
  type ReactElement,
  type ReactNode,
  type MouseEvent,
} from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/utils/cn"
import type { PolymorphicComponentProps, PolymorphicRef } from "@/types/polymorphic"

const buttonVariants = cva(
  "group/button relative inline-flex items-center justify-center gap-2 overflow-hidden rounded-lg font-medium text-base transition-colors duration-fast focus-ring-premium no-underline hover:no-underline focus-visible:no-underline motion-reduce:transition-none",
  {
    variants: {
      variant: {
        // A loading button stays focusable, so it is aria-disabled rather
        // than disabled; both states share the disabled look.
        solid: cn(
          "bg-brand-solid text-on-brand",
          "hover:bg-brand-solid-hover",
          "disabled:bg-(--bg-disabled) disabled:text-(--text-disabled)",
          "aria-disabled:bg-(--bg-disabled) aria-disabled:text-(--text-disabled)"
        ),
        outline: cn(
          "border border-border-subtle text-text-primary bg-transparent",
          "hover:border-border-strong hover:bg-(--bg-surface-hover)",
          "disabled:border-(--border-subtle) disabled:text-(--text-tertiary)",
          "aria-disabled:border-(--border-subtle) aria-disabled:text-(--text-tertiary)"
        ),
        ghost: cn(
          "bg-transparent text-(--text-secondary)",
          "hover:bg-(--bg-surface-hover) hover:text-text-primary",
          "active:bg-(--bg-surface-hover)",
          "disabled:text-(--text-tertiary)",
          "aria-disabled:text-(--text-tertiary)"
        ),
      },
      size: {
        sm: "min-h-11 min-w-11 px-3 py-2 text-(length:--fs-sm)",
        md: "min-h-12 px-5 py-2.5 text-(length:--fs-base)",
        lg: "min-h-14 px-7 py-3 text-(length:--fs-lg)",
        icon: "h-11 w-11 min-h-11 min-w-11 p-0 rounded-lg",
      },
      fullWidth: {
        true: "w-full",
        false: "",
      },
    },
    defaultVariants: {
      variant: "solid",
      size: "md",
      fullWidth: false,
    },
  }
)

type ButtonOwnProps = VariantProps<typeof buttonVariants> & {
  loading?: boolean
  leadingIcon?: ReactNode
  trailingIcon?: ReactNode
  className?: string
  disabled?: boolean
  haptics?: boolean | "light" | "medium" | "heavy" | "success" | "warning" | "error"
}

export type ButtonProps<T extends ElementType = "button"> = PolymorphicComponentProps<
  T,
  ButtonOwnProps
>

const ButtonBase = <T extends ElementType = "button">(
  {
    as,
    variant,
    size,
    fullWidth,
    loading = false,
    leadingIcon,
    trailingIcon,
    className,
    children,
    ...rest
  }: ButtonProps<T>,
  ref: PolymorphicRef<T>
) => {
  const {
    disabled,
    haptics = true,
    onClick,
    ...otherProps
  } = rest as typeof rest & {
    disabled?: boolean
    onClick?: (e: MouseEvent) => void
  }

  const Component = (as ?? "button") as ElementType
  const isButtonElement = typeof Component === "string" && Component === "button"
  const isDisabled = Boolean(disabled || loading)

  // Cancelling the click also cancels a submit button's form submission,
  // including the implicit one that Enter in a text field starts.
  const handleClick = (e: MouseEvent) => {
    if (isDisabled) {
      e.preventDefault()
      return
    }

    onClick?.(e)
  }

  const sharedProps: Record<string, unknown> = {}
  if (isDisabled) {
    sharedProps["aria-disabled"] = "true"
  }

  return (
    <Component
      ref={ref}
      className={cn(
        buttonVariants({ variant, size, fullWidth }),
        isDisabled && "pointer-events-none",
        className
      )}
      // Only an explicitly disabled button leaves the tab order. A loading one
      // keeps focus (a disabled focused button drops it to <body>) and is
      // aria-disabled and aria-busy instead; handleClick blocks it.
      disabled={isButtonElement ? Boolean(disabled) : undefined}
      aria-busy={loading ? "true" : undefined}
      onClick={handleClick}
      {...sharedProps}
      data-haptic={haptics ? (typeof haptics === "string" ? haptics : "light") : undefined}
      {...otherProps}
    >
      {leadingIcon ? (
        <span className={cn("-ml-1 inline-flex items-center", loading && "opacity-0")}>
          {leadingIcon}
        </span>
      ) : null}
      {/* Laid out like the icon slots, so an icon passed as a child sits in
          the row instead of stacking: preflight makes <svg> a block. */}
      <span
        className={cn("relative inline-flex min-w-0 items-center gap-2", loading && "opacity-0")}
      >
        {children}
      </span>
      {trailingIcon ? (
        <span className={cn("-mr-1 inline-flex items-center", loading && "opacity-0")}>
          {trailingIcon}
        </span>
      ) : null}
      {loading ? (
        <span
          className="pointer-events-none absolute inset-0 flex items-center justify-center"
          aria-hidden
        >
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent opacity-medium" />
        </span>
      ) : null}
    </Component>
  )
}

export const Button = forwardRef(
  ButtonBase as unknown as (
    props: ButtonProps<ElementType>,
    ref: PolymorphicRef<ElementType>
  ) => ReactElement | null
) as <T extends ElementType = "button">(
  props: ButtonProps<T> & { ref?: PolymorphicRef<T> }
) => ReactElement | null
;(Button as { displayName?: string }).displayName = "Button"
