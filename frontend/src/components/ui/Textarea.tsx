import { forwardRef, type ComponentPropsWithoutRef } from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/utils/cn"

const textareaVariants = cva(
  "flex min-h-(--min-h-textarea) w-full rounded-(--radius-lg) border border-(--input-border) bg-(--bg-surface) px-(--space-4) py-(--space-3) text-(length:--fs-base) font-normal text-text-primary transition-colors duration-fast placeholder:text-(--input-placeholder) focus:border-border-focus focus-ring-premium disabled:cursor-not-allowed disabled:border-(--bg-disabled) disabled:bg-(--bg-disabled) disabled:text-(--text-disabled)",
  {
    variants: {
      error: {
        true: "border-error-text focus:border-error-text focus:ring-error-text/[calc(var(--opacity-subtle)*100%)]",
        false: "",
      },
      fullWidth: {
        true: "w-full",
        false: "w-auto",
      },
    },
    // No defaultVariants: an unset `error` adds nothing and the base class
    // list is already full width, so defaults would only repeat the base.
  }
)

export type TextareaProps = Omit<ComponentPropsWithoutRef<"textarea">, "size"> &
  VariantProps<typeof textareaVariants>

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, error, fullWidth, ...props }, ref) => {
    return (
      <textarea
        ref={ref}
        className={cn(textareaVariants({ error, fullWidth }), className)}
        aria-invalid={!!error}
        {...props}
      />
    )
  }
)

Textarea.displayName = "Textarea"
