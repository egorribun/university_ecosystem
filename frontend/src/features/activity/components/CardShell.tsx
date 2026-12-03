import type { ReactNode } from "react"
import { Card } from "@/components/ui/Card"
import { cn } from "@/utils/cn"

/** Statistic family of the card; exposed as `data-tone` for styling hooks. */
type CardShellTone = "neutral" | "success" | "info" | "warning"

type CardShellProps = {
  tone?: CardShellTone
  children: ReactNode
  className?: string
  "aria-label"?: string
}

export default function CardShell({
  tone = "neutral",
  children,
  className,
  "aria-label": ariaLabel,
}: CardShellProps) {
  return (
    <Card
      role="group"
      padding="none"
      data-tone={tone}
      className={cn(
        "overflow-clip print:break-inside-avoid",
        // Rows stack once the card's `activity-card` container is 280px or
        // narrower (the parent grid cell declares the container).
        "@max-[280px]/activity-card:[&_.flex]:flex-col @max-[280px]/activity-card:[&_.flex]:items-start",
        className
      )}
      aria-label={ariaLabel}
    >
      <div className="flex h-full w-full flex-col items-stretch p-4 text-left md:p-6 xl:p-8">
        <div className="flex flex-1 flex-col gap-2">{children}</div>
      </div>
    </Card>
  )
}
