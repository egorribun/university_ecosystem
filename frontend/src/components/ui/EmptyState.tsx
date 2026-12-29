import { ReactNode } from "react"
import { cn } from "@/utils/cn"

interface EmptyStateProps {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
  className?: string
}

export function EmptyState({ icon, title, description, action, className }: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex w-full max-w-[28rem] flex-col items-center gap-5 rounded-xl border border-border-subtle bg-surface px-8 py-14 text-center",
        className
      )}
    >
      {icon && (
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-surface-hover text-brand">
          {icon}
        </div>
      )}
      <div className="space-y-2">
        <h2 className="text-lg font-semibold text-text-primary">{title}</h2>
        {description && <p className="text-sm text-(--text-secondary)">{description}</p>}
      </div>
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}
