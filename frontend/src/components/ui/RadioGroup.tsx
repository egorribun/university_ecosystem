"use client"

import * as React from "react"
import { m, AnimatePresence } from "framer-motion"
import { cn } from "@/utils/cn"
import useMediaQuery from "@/hooks/useMediaQuery"
import { reducedMotionInitial, reducedMotionTransition } from "@/utils/reducedMotion"

interface RadioGroupProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onChange"> {
  value?: string
  onChange?: (event: React.ChangeEvent<HTMLInputElement> | null, value: string) => void
  disabled?: boolean
  name?: string
  row?: boolean
}

const RadioGroupContext = React.createContext<{
  value?: string
  onChange: (value: string) => void
  disabled?: boolean
  name?: string
} | null>(null)

const RadioGroup = React.forwardRef<HTMLDivElement, RadioGroupProps>(
  ({ className, value, onChange, disabled, name, row, ...props }, ref) => {
    const handleValueChange = (val: string) => {
      onChange?.(null, val)
    }

    return (
      <RadioGroupContext.Provider value={{ value, onChange: handleValueChange, disabled, name }}>
        <div
          ref={ref}
          role="radiogroup"
          className={cn(row ? "flex flex-row flex-wrap gap-4" : "grid gap-2", className)}
          {...props}
        />
      </RadioGroupContext.Provider>
    )
  }
)
RadioGroup.displayName = "RadioGroup"

interface RadioGroupItemProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type"> {
  value?: string
}

const RadioGroupItem = React.forwardRef<HTMLInputElement, RadioGroupItemProps>(
  ({ className, value, disabled, ...props }, ref) => {
    const prefersReduced = useMediaQuery("(prefers-reduced-motion: reduce)")
    const context = React.useContext(RadioGroupContext)
    if (!context) throw new Error("RadioGroupItem must be used within a RadioGroup")

    const isSelected = context.value === value
    const isDisabled = context.disabled || disabled

    return (
      // Keep the item phrasing-only for wrapping FormControlLabel consumers.
      // Each input and its decorative peer share their own accessible target.
      <span
        className={cn(
          "relative inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center",
          isDisabled && "cursor-not-allowed opacity-medium grayscale"
        )}
      >
        <input
          type="radio"
          ref={ref}
          className="peer sr-only"
          value={value}
          checked={isSelected}
          disabled={isDisabled}
          name={context.name}
          onChange={() => value && context.onChange(value)}
          {...props}
        />
        <span
          aria-hidden="true"
          className={cn(
            "flex h-6 w-6 items-center justify-center rounded-full border-2 transition-colors duration-base",
            "border-(--border-control) bg-surface",
            "hover:border-brand",
            "peer-focus-visible:shadow-focus",
            isSelected && "border-brand",
            className
          )}
        >
          <AnimatePresence>
            {isSelected && (
              <m.span
                initial={reducedMotionInitial(prefersReduced, { scale: 0 })}
                animate={{ scale: 1 }}
                exit={{ scale: prefersReduced ? 1 : 0 }}
                transition={reducedMotionTransition(prefersReduced, {
                  type: "spring",
                  stiffness: 500,
                  damping: 30,
                })}
                className="h-2.5 w-2.5 rounded-full bg-brand"
              />
            )}
          </AnimatePresence>
        </span>
      </span>
    )
  }
)
RadioGroupItem.displayName = "RadioGroupItem"

export { RadioGroup, RadioGroupItem }
