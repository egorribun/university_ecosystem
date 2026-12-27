import { memo, type ComponentPropsWithoutRef, type ElementType } from "react"
import { cva } from "class-variance-authority"
import { cn } from "@/utils/cn"

type CardVariantProps = {
  padding?: "none" | "md" | "lg" | null
}

type CardVariantFn = (props?: CardVariantProps) => string

let cardVariantsCache: CardVariantFn | null = null

function cardVariants(props?: CardVariantProps): string {
  // Flat surface (ADR-057): a solid fill and a 1px border, no drop shadow.
  // Callers cannot strip a base shadow with a className: Tailwind emits
  // shadow-surface after shadow-none and tailwind-merge keeps both.
  cardVariantsCache ??= cva(
    "relative flex flex-col rounded-xl border border-border-subtle bg-(--bg-surface) text-text-primary transition-premium",
    {
      variants: {
        padding: {
          none: "p-0",
          md: "p-4",
          lg: "p-6",
        },
      },
      defaultVariants: {
        padding: "md",
      },
    }
  ) as CardVariantFn
  return cardVariantsCache(props)
}

type CardOwnProps = CardVariantProps & {
  as?: ElementType
}

export type CardProps<T extends ElementType = "div"> = CardOwnProps &
  Omit<ComponentPropsWithoutRef<T>, keyof CardOwnProps>

export const Card = memo(function Card<T extends ElementType = "div">({
  as,
  padding,
  className,
  children,
  style,
  ...rest
}: CardProps<T>) {
  const Component = (as ?? "div") as ElementType

  return (
    <Component className={cn(cardVariants({ padding }), className)} style={style} {...rest}>
      {children}
    </Component>
  )
})

Card.displayName = "Card"
