"use client"

import * as React from "react"
import { m } from "framer-motion"
import { cn } from "@/utils/cn"
import useMediaQuery from "@/hooks/useMediaQuery"
import { reducedMotionInitial, reducedMotionTransition } from "@/utils/reducedMotion"

interface SwitchProps extends React.InputHTMLAttributes<HTMLInputElement> {
  checked: boolean
  onCheckedChange?: (checked: boolean) => void
}

function SwitchImpl(
  { className, checked, onCheckedChange, disabled, onFocus, onBlur, ...props }: SwitchProps,
  ref: React.ForwardedRef<HTMLInputElement>
) {
  const [hover, setHover] = React.useState(false)
  const [focus, setFocus] = React.useState(false)
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    onCheckedChange?.(e.target.checked)
  }

  return (
    <span
      className={cn(
        "relative inline-flex min-h-11 w-14 cursor-pointer items-center rounded-full",
        "touch-manipulation select-none transition-premium",
        disabled
          ? "cursor-not-allowed opacity-medium"
          : "hover:scale-105 active:scale-95 motion-reduce:hover:scale-100 motion-reduce:active:scale-100",
        className
      )}
      onMouseEnter={() => !disabled && setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {/* Focus ring */}
      <span
        className={cn(
          "pointer-events-none absolute inset-x-0 top-2 h-7 rounded-full transition-premium",
          focus && !disabled
            ? "scale-100 opacity-100 ring-4 ring-brand/[calc(var(--opacity-dim)*100%)]"
            : "scale-90 opacity-0"
        )}
      />

      {/* Track */}
      <m.span
        className={cn(
          "absolute inset-x-0 top-2 h-7 rounded-full border border-(--border-control) bg-surface transition-colors duration-base",
          checked && "border-brand bg-brand"
        )}
        animate={{
          borderColor: checked
            ? "var(--primary-main)"
            : hover && !disabled
              ? "var(--primary-hover)"
              : "var(--border-control)",
          backgroundColor: checked
            ? "var(--primary-main)"
            : hover && !disabled
              ? "var(--bg-surface-hover)"
              : "var(--bg-surface)",
        }}
        transition={reducedMotionTransition(prefersReducedMotion, { duration: 0.2 })}
      />

      {/* Thumb */}
      <m.span
        initial={reducedMotionInitial(prefersReducedMotion, { x: checked ? 28 : 0, scale: 1 })}
        animate={{
          x: checked ? 28 : 0,
          scale: hover && !prefersReducedMotion ? 1.1 : 1,
        }}
        transition={reducedMotionTransition(prefersReducedMotion, {
          type: "spring",
          stiffness: 500,
          damping: 30,
        })}
        className={cn(
          "relative z-deep ml-0.5 block h-5.5 w-5.5 rounded-full bg-surface shadow-surface",
          "border border-(--border-control)"
        )}
        style={{
          transformOrigin: checked ? "left center" : "right center",
        }}
      />

      <input
        type="checkbox"
        role="switch"
        ref={ref}
        checked={checked}
        disabled={disabled}
        onChange={handleChange}
        onFocus={(e) => {
          setFocus(true)
          onFocus?.(e)
        }}
        onBlur={(e) => {
          setFocus(false)
          onBlur?.(e)
        }}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        {...props}
      />
    </span>
  )
}

const Switch = React.forwardRef<HTMLInputElement, SwitchProps>(SwitchImpl)
Switch.displayName = "Switch"

export { Switch }
