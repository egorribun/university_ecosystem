import type { ReactNode, Ref } from "react"
// `?url&no-inline` keeps one cacheable logo URL instead of inlining the image
// into every server-rendered auth page (same import as the navbar and footer).
import guuLogo from "@/assets/guu_logo.png?url&no-inline"

/** Public auth screens; exposed as `data-auth-screen` for tests and layout checks. */
export type AuthScreen = "login" | "register" | "forgot-password" | "reset-password" | "mfa"

/*
 * Auth-specific overrides for the shared primitives. The primitives default to
 * heavier type, a larger radius and the brand gradient; the auth screens use a
 * flat accent, one control radius and 400/500 weights. `cn` (tailwind-merge)
 * lets these classes replace the conflicting primitive defaults.
 */
export const authInputClassName = "rounded-xs font-normal"
export const authLabelClassName = "text-sm font-medium text-text-primary"
export const authPrimaryButtonClassName =
  "rounded-xs bg-none bg-brand font-medium tracking-normal hover:bg-brand-hover"
export const authLinkClassName =
  "inline-flex min-h-6 items-center rounded-xs font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"

type AuthLayoutProps = {
  screen: AuthScreen
  /** Id of the heading that names the region landmark. */
  labelledBy: string
  children: ReactNode
}

/**
 * Flat page with one centered card (logo, title, form, links). Below the `sm`
 * breakpoint the card dissolves into a full-width form on the page background.
 */
export function AuthLayout({ screen, labelledBy, children }: AuthLayoutProps) {
  return (
    <div className="flex min-h-dvh w-full justify-center bg-page text-text-primary sm:items-center sm:px-6 sm:py-12">
      <section
        aria-labelledby={labelledBy}
        data-auth-screen={screen}
        className="w-full max-w-[25rem] pt-[max(3rem,env(safe-area-inset-top))] pr-[max(1.25rem,env(safe-area-inset-right))] pb-[max(2.5rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] sm:rounded-sm sm:border sm:border-border-subtle sm:bg-surface sm:p-8 sm:shadow-xs"
      >
        <img
          src={guuLogo}
          alt=""
          width={48}
          height={48}
          decoding="async"
          className="mx-auto mb-6 size-12"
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
    <header className="mb-8 flex flex-col gap-2 text-center">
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
