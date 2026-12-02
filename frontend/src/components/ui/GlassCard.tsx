import type { HTMLAttributes } from "react"
import { cva } from "class-variance-authority"
import { cn } from "@/utils/cn"

type GlassCardVariantProps = {
  intensity?: "low" | "medium" | "high" | "elevated" | null
  interactive?: boolean | null
  radius?: "none" | "sm" | "md" | "lg" | "xl" | "2xl" | "3xl" | null
}

type GlassCardVariantFn = (props?: GlassCardVariantProps) => string

let glassCardVariantsCache: GlassCardVariantFn | null = null

/**
 * Flat card surface. The legacy name and props stay for existing callers, but
 * every intensity renders the same solid token surface with a 1px subtle
 * border; only `elevated` adds the soft shadow reserved for raised content.
 */
function glassCardVariants(props?: GlassCardVariantProps): string {
  glassCardVariantsCache ??= cva(
    "relative overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary transition-colors duration-fast",
    {
      variants: {
        intensity: {
          low: "",
          medium: "",
          high: "",
          elevated: "shadow-sm",
        },
        interactive: {
          true: "cursor-pointer hover:border-border-strong",
          false: "",
        },
        radius: {
          none: "rounded-none",
          sm: "rounded-sm",
          md: "rounded-md",
          lg: "rounded-lg",
          xl: "rounded-xl",
          "2xl": "rounded-2xl",
          "3xl": "rounded-3xl",
        },
      },
      defaultVariants: {
        intensity: "medium",
        radius: "xl",
        interactive: false,
      },
    }
  ) as GlassCardVariantFn
  return glassCardVariantsCache(props)
}

type GlassCardProps = GlassCardVariantProps & HTMLAttributes<HTMLDivElement>

export function GlassCard({
  intensity,
  radius,
  interactive,
  className,
  children,
  ...rest
}: GlassCardProps) {
  return (
    <div className={cn(glassCardVariants({ intensity, radius, interactive }), className)} {...rest}>
      <div className="relative z-surface">{children}</div>
    </div>
  )
}
