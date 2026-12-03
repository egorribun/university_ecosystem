import type { ReactNode } from "react"
import { cn } from "@/utils/cn"

type DetailRowProps = {
  label: string
  value?: ReactNode
  /** Spans both columns of the details grid (long free text). */
  wide?: boolean
}

/** One term/description pair of a profile `<dl>`; empty values render nothing. */
export const DetailRow = ({ label, value, wide = false }: DetailRowProps) => {
  if (value == null || value === "") return null
  return (
    <div
      className={cn("profile-detail-row flex min-w-0 flex-col gap-0.5", wide && "sm:col-span-2")}
    >
      {/* 14px quiet label over a 16px value: readable, with one gap for
          every row (copy buttons keep their 44px target without growing it). */}
      <dt className="text-sm text-text-secondary">{label}</dt>
      <dd className="m-0 text-base text-text-primary wrap-break-word">{value}</dd>
    </div>
  )
}
