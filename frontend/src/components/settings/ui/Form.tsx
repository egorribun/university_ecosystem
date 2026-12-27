import React, { ChangeEvent, type CSSProperties } from "react"
import { cn } from "@/utils/cn"
import {
  Button as GlobalButton,
  type ButtonProps as GlobalButtonProps,
} from "@/components/ui/Button"
import { Switch } from "@/components/ui/Switch"
import { RadioGroup, RadioGroupItem as Radio } from "@/components/ui/RadioGroup"

export { RadioGroup, Radio }

// Compatible Button wrapper types
type LegacyVariant = "outlined" | "text"
type LegacySize = "small"

export function Button<T extends React.ElementType = "button">({
  variant,
  size,
  color,
  className,
  startIcon,
  leadingIcon,
  ...props
}: Omit<GlobalButtonProps<T>, "variant" | "size" | "color"> & {
  variant?: GlobalButtonProps<T>["variant"] | LegacyVariant
  size?: GlobalButtonProps<T>["size"] | LegacySize
  color?: "error"
  startIcon?: React.ReactNode
}) {
  const mappedVariant = (
    variant === "outlined" ? "outline" : variant === "text" ? "ghost" : variant || "solid"
  ) as GlobalButtonProps<T>["variant"]

  const mappedSize = (size === "small" ? "sm" : size || "md") as GlobalButtonProps<T>["size"]

  const errorClassName =
    color === "error"
      ? mappedVariant === "solid"
        ? "bg-error-text text-on-brand hover:bg-error-text/90"
        : mappedVariant === "outline"
          ? "border-error-text/30 text-error-text hover:bg-error-bg"
          : "text-error-text hover:bg-error-bg"
      : undefined

  return (
    <GlobalButton
      variant={mappedVariant}
      size={mappedSize}
      leadingIcon={leadingIcon ?? startIcon}
      className={cn(errorClassName, className)}
      {...(props as React.ComponentPropsWithoutRef<T>)}
    />
  )
}

// Types
export type ThemeMode = "system" | "light" | "dark"

// Helper functions
export const fadeDelayStyle = (value: string): CSSProperties =>
  ({ "--fade-delay": value }) as CSSProperties

export const securityStatusChipClassName = cn(
  "font-medium px-3 py-1 rounded-full text-xs",
  "text-text-primary border border-border-subtle bg-surface-hover"
)

export { TextField } from "@/components/ui/TextField"

// Ported SwitchControl to use global Switch
export function SwitchControl({
  checked,
  disabled,
  onChange,
  "aria-label": ariaLabel,
}: {
  checked: boolean
  disabled?: boolean
  onChange: (e: ChangeEvent<HTMLInputElement>, checked: boolean) => void
  "aria-label"?: string
}) {
  return (
    <Switch
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onCheckedChange={(c: boolean) =>
        onChange({ target: { checked: c } } as React.ChangeEvent<HTMLInputElement>, c)
      }
    />
  )
}

// Wrapper for radio/checkbox with label
export function FormControlLabel({
  value,
  control,
  label,
  ...props
}: {
  value?: string
  control: React.ReactNode
  label: React.ReactNode
} & Omit<React.LabelHTMLAttributes<HTMLLabelElement>, "className">) {
  return (
    <label
      className={cn(
        "group inline-flex items-center gap-3 rounded-sm px-2 py-1.5",
        "cursor-pointer transition-all duration-base",
        "hover:bg-surface-hover border border-transparent"
      )}
      {...props}
    >
      {React.isValidElement(control)
        ? React.cloneElement(control as React.ReactElement<{ value?: string }>, { value })
        : control}
      <span className="text-sm font-medium text-text-primary transition-colors">{label}</span>
    </label>
  )
}
