"use client"

import * as React from "react"
import { m, AnimatePresence } from "framer-motion"
import { Check, Minus } from "lucide-react"
import { cn } from "@/utils/cn"
import useMediaQuery from "@/hooks/useMediaQuery"
import {
  reducedMotionChoice,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

interface CheckboxProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "checked"> {
  checked?: boolean | "indeterminate"
  onCheckedChange?: (checked: boolean | "indeterminate") => void
}

const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(
  ({ className, checked, onCheckedChange, disabled, ...props }, ref) => {
    const inputRef = React.useRef<HTMLInputElement>(null)
    const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
    const isIndeterminate = checked === "indeterminate"
    const isChecked = checked === true || isIndeterminate

    React.useImperativeHandle(ref, () => inputRef.current as HTMLInputElement)

    React.useEffect(() => {
      // React assigns host refs before effects run, so the input is available
      // for the whole lifetime of this mounted effect.
      inputRef.current!.indeterminate = isIndeterminate
    }, [isIndeterminate])

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      onCheckedChange?.(e.target.checked)
    }

    // The label keeps a 44px target, but its negative margin lets the 20px box
    // sit flush with the content edge and keeps the row's own gap to its text.
    return (
      <label className="relative -m-3 inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center">
        <input
          {...props}
          ref={inputRef}
          type="checkbox"
          className="peer sr-only"
          checked={checked === true}
          aria-checked={isIndeterminate ? "mixed" : undefined}
          disabled={disabled}
          onChange={handleChange}
        />
        <div
          className={cn(
            // A square box with a small radius, so it never reads as a radio.
            "flex h-5 w-5 cursor-pointer items-center justify-center rounded-[0.3125rem] border-2 transition-colors duration-base",
            "border-(--border-control) bg-surface",
            "hover:border-brand",
            "peer-focus-visible:ring-4 peer-focus-visible:ring-brand/[calc(var(--opacity-dim)*100%)]",
            isChecked && "border-brand bg-brand",
            disabled && "cursor-not-allowed grayscale",
            className
          )}
          style={disabled ? { opacity: "var(--opacity-medium)" } : undefined}
        >
          <AnimatePresence mode="wait">
            {isChecked && (
              <m.div
                initial={reducedMotionInitial(prefersReducedMotion, { scale: 0.5, opacity: 0 })}
                animate={{ scale: 1, opacity: 1 }}
                exit={reducedMotionChoice(
                  prefersReducedMotion,
                  { opacity: 0, transition: { duration: 0 } },
                  { scale: 0.5, opacity: 0 }
                )}
                transition={reducedMotionTransition(prefersReducedMotion, {
                  type: "spring",
                  stiffness: 500,
                  damping: 30,
                })}
                className="text-inverse-text"
              >
                {isIndeterminate ? (
                  <Minus className="h-3.5 w-3.5" style={{ strokeWidth: 3 }} aria-hidden="true" />
                ) : (
                  <Check className="h-3.5 w-3.5" style={{ strokeWidth: 4 }} aria-hidden="true" />
                )}
              </m.div>
            )}
          </AnimatePresence>
        </div>
      </label>
    )
  }
)
Checkbox.displayName = "Checkbox"

export { Checkbox }
