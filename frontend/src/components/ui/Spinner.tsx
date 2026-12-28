import { cn } from "@/utils/cn"

interface SpinnerProps {
  className?: string
  size?: "md"
}

export const Spinner = ({ className }: SpinnerProps) => {
  return (
    <span
      className={cn(
        "inline-block h-5 w-5 animate-spin rounded-full border-2 border-current opacity-strong border-t-transparent",
        className
      )}
      aria-hidden="true"
    />
  )
}
