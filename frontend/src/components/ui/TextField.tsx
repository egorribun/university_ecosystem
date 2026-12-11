import React, { ChangeEvent, FocusEvent, useId } from "react"
import { cn } from "@/utils/cn"
import { Input } from "@/components/ui/Input"
import { Textarea } from "@/components/ui/Textarea"

export const TextField = React.forwardRef<
  HTMLInputElement | HTMLTextAreaElement,
  {
    label?: string
    value: string
    onChange: (e: ChangeEvent<HTMLInputElement>) => void
    onBlur?: (e: FocusEvent<HTMLInputElement>) => void
    type?: string
    disabled?: boolean
    error?: boolean
    helperText?: string
    placeholder?: string
    fullWidth?: boolean
    autoComplete?: string
    className?: string
    multiline?: boolean
    rows?: number
    trailingIcon?: React.ReactNode
    leadingIcon?: React.ReactNode
    inputClassName?: string
    id?: string
    size?: "sm" | "md" | "lg"
    /**
     * Mark the field as required: a visual asterisk beside the label (hidden
     * from assistive technology, which reads `required` instead) plus
     * `required` and `aria-required` on the control. The label text itself
     * stays unchanged, so the control keeps its accessible name.
     */
    markRequired?: boolean
  } & Omit<
    React.InputHTMLAttributes<HTMLInputElement | HTMLTextAreaElement>,
    "size" | "onChange" | "onBlur"
  >
>(
  (
    {
      label,
      value,
      onChange,
      onBlur,
      type = "text",
      disabled = false,
      error = false,
      helperText,
      placeholder,
      // Fields fill their column, like the Input primitive; a compact field
      // (a time picker, say) passes fullWidth={false}.
      fullWidth = true,
      autoComplete,
      className = "",
      inputClassName = "",
      multiline = false,
      rows,
      trailingIcon,
      leadingIcon,
      size,
      id,
      markRequired = false,
      ...props
    },
    ref
  ) => {
    const helperId = useId()
    const generatedControlId = useId()
    const controlId = id ?? generatedControlId
    const requiredProps = markRequired ? { required: true, "aria-required": true } : {}

    return (
      <div className={cn("flex flex-col gap-1.5", fullWidth && "w-full", className)}>
        {label &&
          (markRequired ? (
            // The asterisk sits outside <label> so it never joins the accessible name.
            <div className="mb-0.5 flex items-baseline gap-1 px-1">
              <label htmlFor={controlId} className="text-sm font-medium text-text-primary">
                {label}
              </label>
              <span aria-hidden="true" className="text-sm font-medium text-error-text">
                *
              </span>
            </div>
          ) : (
            <label
              htmlFor={controlId}
              className="mb-0.5 block px-1 text-sm font-medium text-text-primary"
            >
              {label}
            </label>
          ))}
        <div className="relative">
          {leadingIcon && (
            <div className="absolute left-4 top-1/2 -translate-y-1/2 text-(--text-tertiary)">
              {leadingIcon}
            </div>
          )}
          {multiline ? (
            <Textarea
              ref={ref as React.Ref<HTMLTextAreaElement>}
              value={value}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                onChange(e as unknown as React.ChangeEvent<HTMLInputElement>)
              }
              onBlur={(e: React.FocusEvent<HTMLTextAreaElement>) =>
                onBlur?.(e as unknown as React.FocusEvent<HTMLInputElement>)
              }
              disabled={disabled}
              placeholder={placeholder}
              error={error}
              rows={rows}
              id={controlId}
              aria-describedby={helperText ? helperId : undefined}
              aria-invalid={error || undefined}
              {...requiredProps}
              className={cn(
                "resize-none",
                leadingIcon ? "pl-11" : "",
                trailingIcon ? "pr-11" : "",
                inputClassName
              )}
              {...props}
            />
          ) : (
            <Input
              ref={ref as React.Ref<HTMLInputElement>}
              type={type}
              value={value}
              onChange={onChange}
              onBlur={onBlur}
              disabled={disabled}
              placeholder={placeholder}
              autoComplete={autoComplete}
              error={error}
              size={size}
              fullWidth={fullWidth}
              id={controlId}
              aria-describedby={helperText ? helperId : undefined}
              {...requiredProps}
              className={cn(
                leadingIcon ? "pl-11" : "",
                trailingIcon ? "pr-11" : "",
                inputClassName
              )}
              {...props}
            />
          )}
          {trailingIcon && (
            <div className="absolute right-4 top-1/2 -translate-y-1/2 text-(--text-tertiary)">
              {trailingIcon}
            </div>
          )}
        </div>
        {helperText && (
          <p
            id={helperId}
            role={error ? "alert" : undefined}
            className={cn(
              "px-1 text-xs font-medium leading-tight",
              // Full-strength secondary text: the faded tertiary tone measured
              // 2.85:1 (light) and 3.13:1 (dark) at this 12px size.
              error ? "text-(--error-text)" : "text-text-secondary"
            )}
          >
            {helperText}
          </p>
        )}
      </div>
    )
  }
)

TextField.displayName = "TextField"
