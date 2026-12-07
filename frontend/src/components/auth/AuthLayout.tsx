import type { ReactNode, Ref } from "react"
import { cn } from "@/utils/cn"
// `?url&no-inline` keeps one cacheable logo URL instead of inlining the image
// into every server-rendered auth page (same import as the navbar and footer).
import guuLogo from "@/assets/guu_logo.png?url&no-inline"

/** Public auth screens; exposed as `data-auth-screen` for tests and layout checks. */
type AuthScreen = "login" | "register" | "forgot-password" | "reset-password" | "mfa"

/*
 * Auth-specific overrides for the shared primitives. The flat Input and solid
 * Button already carry the 400/500 weights and the flat brand fill; the auth
 * card only swaps their larger default radius for one control radius. `cn`
 * (tailwind-merge) lets these classes replace the primitive radius. OtpEntry
 * reuses them so MFA codes match the auth card fields and buttons.
 *
 * Text fields, the Select trigger and OTP digits also share the md Button's
 * 48px height, with their text centred in it: the primitives' padding and line
 * heights would otherwise give 52px inputs beside a 48px select. OTP keeps its
 * larger `sm:h-14` digits. The text size is unchanged.
 */
export const authInputClassName = "h-12 rounded-xs py-0"
export const authLabelClassName = "text-sm font-medium text-text-primary"
export const authPrimaryButtonClassName = "rounded-xs"
export const authLinkClassName =
  "inline-flex min-h-6 items-center rounded-xs font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"

type AuthLayoutProps = {
  screen: AuthScreen
  /** Id of the heading that names the region landmark. */
  labelledBy: string
  /** A card for two columns of fields on a large screen (registration). */
  wide?: boolean
  children: ReactNode
}

/**
 * Flat page with one centered card (logo, title, form, links). Below the `sm`
 * breakpoint the card dissolves into a full-width form on the page background.
 * The page and card keep their vertical padding compact; the longest form,
 * registration, takes a wide card on a large screen so its two columns fit a
 * 1440x900 screen without scrolling.
 */
export function AuthLayout({ screen, labelledBy, wide = false, children }: AuthLayoutProps) {
  return (
    <div className="flex min-h-dvh w-full justify-center bg-page text-text-primary sm:items-center sm:px-6 sm:py-6">
      <section
        aria-labelledby={labelledBy}
        data-auth-screen={screen}
        className={cn(
          "w-full max-w-[25rem] pt-[max(3rem,env(safe-area-inset-top))] pr-[max(1.25rem,env(safe-area-inset-right))] pb-[max(2.5rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] sm:rounded-sm sm:border sm:border-border-subtle sm:bg-surface sm:px-8 sm:py-6 sm:shadow-xs",
          wide && "lg:max-w-[46rem]"
        )}
      >
        {/* The mark sits on the same round light plate as in the navbar and
            footer, so its navy half stays visible on the dark card. */}
        <img
          src={guuLogo}
          alt=""
          width={48}
          height={48}
          decoding="async"
          className="mx-auto mb-4 block size-12 rounded-full border border-border-subtle bg-(--brand-mark-plate) object-contain p-1.5"
        />
        {children}
      </section>
    </div>
  )
}

type AuthHeaderProps = {
  id: string
  title: ReactNode
  subtitle?: ReactNode
  headingRef?: Ref<HTMLHeadingElement>
  headingTabIndex?: number
}

/** Screen title (600) with an optional one-line description (400). */
export function AuthHeader({ id, title, subtitle, headingRef, headingTabIndex }: AuthHeaderProps) {
  return (
    <header className="mb-6 flex flex-col gap-2 text-center">
      <h1
        id={id}
        ref={headingRef}
        tabIndex={headingTabIndex}
        className="text-2xl font-semibold tracking-tight text-text-primary"
      >
        {title}
      </h1>
      {subtitle ? <p className="text-sm text-text-secondary">{subtitle}</p> : null}
    </header>
  )
}
