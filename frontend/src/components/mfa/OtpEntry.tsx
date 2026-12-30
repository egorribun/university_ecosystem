import {
  useId,
  useState,
  useRef,
  KeyboardEvent,
  ClipboardEvent,
  useCallback,
  useEffect,
} from "react"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"
import { authInputClassName, authPrimaryButtonClassName } from "@/components/auth/AuthLayout"
import { Button } from "@/components/settings"
import { ShieldAlert } from "lucide-react"

type OtpEntryProps = {
  method?: "totp" | "email_otp"
  loading?: boolean
  error?: string | null
  helperText?: string | null
  /** Level of the method title: 2 when no section heading sits above it. */
  titleLevel?: 2 | 3
  initialFocus?: boolean
  onErrorClear?: () => void
  /** Leave out while a code cannot be sent yet; a complete code goes out as soon as it is given. */
  onSubmit?: (code: string) => Promise<void> | void
}

/*
 * Digit boxes follow the auth-card field: the shared Input surface, subtle
 * border and focus glow, with the auth control radius (`authInputClassName`).
 */
const OTP_DIGIT_CLASS_NAME =
  "h-12 w-11 border bg-surface text-center text-xl font-medium text-text-primary transition-colors duration-fast focus:border-border-focus input-focus-glow disabled:cursor-not-allowed disabled:opacity-medium sm:h-14 sm:w-12"

const OTP_LENGTH = 6
export const createEmptyOtpDigits = (): string[] => Array.from({ length: OTP_LENGTH }, () => "")

export const sanitizeOtpDigits = (value: string): string => value.replace(/\D/g, "")

export const getOtpSingleDigitFocusIndex = (index: number): number | null =>
  index < OTP_LENGTH - 1 ? index + 1 : null

export const getOtpDistributionFocusIndex = (index: number, digitCount: number): number =>
  Math.min(index + digitCount, OTP_LENGTH - 1)

export const distributeOtpDigits = (
  digits: readonly string[],
  index: number,
  sanitized: string
): string[] => {
  const next = [...digits]
  const available = OTP_LENGTH - index
  sanitized
    .slice(0, available)
    .split("")
    .forEach((digit, offset) => {
      next[index + offset] = digit
    })
  return next
}

export const getOtpKeyboardFocusIndex = (
  index: number,
  key: string,
  currentValue: string
): number | null => {
  if (key === "Backspace" && currentValue === "" && index > 0) return index - 1
  if (key === "ArrowLeft" && index > 0) return index - 1
  if (key === "ArrowRight" && index < OTP_LENGTH - 1) return index + 1
  return null
}

export const shouldResetOtpForError = (error: string | null | undefined): boolean => Boolean(error)

export const shouldAutoSubmitOtp = (
  code: string,
  loading: boolean | undefined,
  localError: string | null,
  error: string | null | undefined
): boolean => code.length === OTP_LENGTH && !loading && !localError && !error

export const shouldAutoFocusOtp = (digits: readonly string[], initialFocus = true): boolean =>
  initialFocus && digits.every((digit) => digit === "")

type OtpInputRefs = { current: (HTMLInputElement | null)[] }

/** Focus a mounted OTP field without throwing during reconciliation. */
export const focusOtpInput = (inputRefs: OtpInputRefs, index: number): void => {
  if (index < 0 || index >= OTP_LENGTH) return
  const input = inputRefs.current[index]
  if (input) input.focus()
}

/** Six-digit OTP verification input group with paste distribution and optional initial focus. */
export const OtpEntry = ({
  method = "totp",
  loading,
  error,
  helperText,
  titleLevel = 3,
  initialFocus = true,
  onErrorClear,
  onSubmit,
}: OtpEntryProps) => {
  const { t } = useTranslation("auth")
  const [digits, setDigits] = useState<string[]>(createEmptyOtpDigits)
  const [localError, setLocalError] = useState<string | null>(null)
  const inputRefs = useRef<(HTMLInputElement | null)[]>([])
  const helperId = useId()
  const errorId = useId()
  const code = digits.join("")
  const Title = titleLevel === 2 ? "h2" : "h3"

  const focusInput = useCallback((index: number) => {
    // Keyboard/paste handlers can run while a controlled list is being
    // reconciled. Treat an out-of-range or not-yet-mounted ref as a safe no-op
    // instead of throwing from a detached input and aborting the OTP flow.
    focusOtpInput(inputRefs, index)
  }, [])

  const submitCode = useCallback(async () => {
    if (loading || code.length !== OTP_LENGTH) {
      setLocalError(t("mfa.otp.validation.required"))
      return
    } else {
      setLocalError(null)
      await onSubmit?.(code)
    }
  }, [code, loading, onSubmit, t])

  const handleChange = (index: number, value: string) => {
    const sanitized = sanitizeOtpDigits(value)
    if (sanitized.length > 0) {
      onErrorClear?.()
    }

    if (sanitized.length === 0) {
      setDigits((prev) => {
        const next = [...prev]
        next[index] = ""
        return next
      })
      return
    }

    if (sanitized.length === 1) {
      setDigits((prev) => {
        const next = [...prev]
        next[index] = sanitized
        return next
      })

      const nextIndex = getOtpSingleDigitFocusIndex(index)
      if (nextIndex !== null) {
        focusInput(nextIndex)
      }
    } else {
      setDigits((prev) => {
        return distributeOtpDigits(prev, index, sanitized)
      })

      const lastIndex = getOtpDistributionFocusIndex(index, sanitized.length)
      focusInput(lastIndex)
    }
  }

  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    // `index` comes from the six-element `digits.map` below, so this access is
    // always populated.  Avoid an unreachable nullish fallback here: Istanbul
    // would otherwise require a branch that cannot occur through the UI.
    const nextIndex = getOtpKeyboardFocusIndex(index, event.key, digits[index]!)
    if (nextIndex !== null) {
      event.preventDefault()
      // Backspace in an empty digit deletes the previous one, so each press
      // removes one digit as in a single text field.
      if (event.key === "Backspace") {
        setDigits((prev) => {
          if (prev[nextIndex] === "") return prev
          const next = [...prev]
          next[nextIndex] = ""
          return next
        })
      }
      focusInput(nextIndex)
    }
  }

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault()
    const pastedData = event.clipboardData.getData("text")
    const sanitized = sanitizeOtpDigits(pastedData)

    if (sanitized.length > 0) {
      onErrorClear?.()
      setDigits(Array.from({ length: OTP_LENGTH }, (_, offset) => sanitized.charAt(offset)))
      const lastIndex = Math.min(sanitized.length - 1, OTP_LENGTH - 1)
      focusInput(lastIndex)
    }
  }

  const derivedError = localError || error
  const derivedHelperText = derivedError ? null : (helperText ?? null)
  const describedBy = derivedError ? errorId : derivedHelperText ? helperId : undefined

  useEffect(() => {
    if (!shouldResetOtpForError(error)) return
    setDigits(createEmptyOtpDigits())
    focusInput(0)
  }, [error, focusInput])

  // A code that has been through an attempt is not sent again by itself: an
  // attempt that ends without clearing the boxes (a locked challenge, a refusal
  // with no error) would otherwise repeat for ever. Any change sends again.
  const attemptedRef = useRef<boolean>(undefined)
  useEffect(() => {
    attemptedRef.current = false
  }, [code])

  useEffect(() => {
    attemptedRef.current ||= Boolean(loading)
    if (
      onSubmit &&
      !attemptedRef.current &&
      shouldAutoSubmitOtp(code, loading, localError, error)
    ) {
      attemptedRef.current = true
      void onSubmit(code)
    }
  }, [code, loading, onSubmit, localError, error])

  useEffect(() => {
    // Auto-focus the first input on initial render when active
    if (shouldAutoFocusOtp(digits, initialFocus)) {
      focusInput(0)
    }
    // We only want this on mount for the "fresh" state
  }, [initialFocus, digits, focusInput])

  return (
    <div className="w-full">
      <div className="flex flex-col gap-6 items-stretch">
        <Title className="text-center text-lg font-semibold text-text-primary">
          {t(`mfa.otp.methods.${method}`)}
        </Title>

        <p className="text-center text-sm leading-relaxed text-text-secondary">
          {t(`mfa.otp.descriptions.${method}`)}
        </p>

        <div
          className="flex gap-2 sm:gap-3 justify-center"
          aria-describedby={describedBy}
          role="group"
        >
          {digits.map((digit, index) => (
            <input
              key={index}
              ref={(el) => {
                inputRefs.current[index] = el
              }}
              type="text"
              inputMode="numeric"
              maxLength={1}
              value={digit}
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus={initialFocus && index === 0}
              // The first digit takes a code the browser or keyboard offers.
              autoComplete={index === 0 ? "one-time-code" : "off"}
              disabled={Boolean(loading)}
              aria-label={t("mfa.otp.digitLabel", {
                method: t(`mfa.otp.methods.${method}`),
                digit: index + 1,
              })}
              onChange={(e) => handleChange(index, e.target.value)}
              onKeyDown={(e) => handleKeyDown(index, e)}
              // A selected digit is replaced by the next one typed.
              onFocus={(e) => e.currentTarget.select()}
              // A code pasted into any digit fills the whole row.
              onPaste={handlePaste}
              className={cn(
                OTP_DIGIT_CLASS_NAME,
                authInputClassName,
                derivedError
                  ? "border-error-text focus:border-error-text"
                  : digit
                    ? // Form-control boundaries keep 3:1 against the page and card.
                      "border-(--input-border-hover)"
                    : "border-(--input-border) hover:border-(--input-border-hover)"
              )}
              aria-invalid={derivedError ? "true" : "false"}
            />
          ))}
        </div>

        {derivedError ? (
          <div className="flex items-center justify-center gap-2">
            <ShieldAlert className="h-4 w-4 text-error-text" aria-hidden="true" />
            <p id={errorId} role="alert" className="text-xs font-medium text-error-text">
              {derivedError}
            </p>
          </div>
        ) : derivedHelperText ? (
          <p id={helperId} className="text-center text-xs text-text-secondary">
            {derivedHelperText}
          </p>
        ) : null}

        {loading && (
          <div
            role="status"
            aria-label={t("mfa.otp.submitting")}
            className="flex justify-center items-center py-4"
          >
            <div
              aria-hidden="true"
              className="h-8 w-8 rounded-full border-4 border-(--brand-main)/[calc(var(--opacity-subtle)*100%)] border-t-(--brand-main) animate-spin motion-reduce:animate-none"
            />
          </div>
        )}

        <Button
          variant="solid"
          size="md"
          fullWidth
          onClick={() => void submitCode()}
          disabled={loading || code.length !== OTP_LENGTH}
          className={authPrimaryButtonClassName}
          loading={loading}
        >
          {t("mfa.otp.submit")}
        </Button>
      </div>
    </div>
  )
}
