import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { logError } from "@/app/logger"
import {
  Send as TelegramIcon,
  MessageCircle as WhatsAppIcon,
  Mail as AlternateEmailIcon,
} from "lucide-react"

interface ShareOptions {
  title: string
  url?: string
  onNotify?: (message: string) => void
  translations?: {
    shareSuccess?: string
    shareError?: string
    linkCopied?: string
    pageTitle?: string
    telegram?: string
    whatsapp?: string
    email?: string
  }
}

export function resolveShareUrl(url?: string): string {
  if (url) return url
  if (typeof window === "undefined") return ""
  return window.location.href
}

/** Absolute link for a site-relative path; undefined when no browser origin exists (SSR). */
export function resolveSiteShareUrl(path: string): string | undefined {
  if (typeof window === "undefined") return undefined
  return new URL(path, window.location.origin).href
}

const EMPTY_TRANSLATIONS: NonNullable<ShareOptions["translations"]> = {}

const telegramAccentClassName = "text-brand"
const whatsappAccentClassName = "text-(--success-text)"
const emailAccentClassName = "text-brand/[calc(var(--opacity-hover)*100%)]"

export function useShare({
  title,
  url,
  onNotify,
  translations = EMPTY_TRANSLATIONS,
}: ShareOptions) {
  const [sharing, setSharing] = useState(false)
  const [shareDialogOpen, setShareDialogOpen] = useState(false)
  const [copyingLink, setCopyingLink] = useState(false)
  const [copiedLink, setCopiedLink] = useState(false)
  const copyTimeoutRef = useRef<number | null>(null)
  const mountedRef = useRef<boolean | null>(null)
  // State drives the UI; refs acquire the lock before React commits a render.
  const sharingRef = useRef(false)
  const copyingLinkRef = useRef(false)

  const shareUrl = useMemo(() => resolveShareUrl(url), [url])

  const shareOptions = useMemo(() => {
    if (!shareUrl) return []
    const encodedUrl = encodeURIComponent(shareUrl)
    const shareTitle = title || translations.pageTitle || "Share"
    const encodedTitle = encodeURIComponent(shareTitle)

    return [
      {
        id: "telegram",
        label: translations.telegram || "Telegram",
        href: `https://t.me/share/url?url=${encodedUrl}&text=${encodedTitle}`,
        icon: TelegramIcon,
        accent: telegramAccentClassName,
      },
      {
        id: "whatsapp",
        label: translations.whatsapp || "WhatsApp",
        href: `https://api.whatsapp.com/send?text=${encodedTitle}%20${encodedUrl}`,
        icon: WhatsAppIcon,
        accent: whatsappAccentClassName,
      },
      {
        id: "email",
        label: translations.email || "Email",
        href: `mailto:?subject=${encodedTitle}&body=${encodedTitle}%0A${encodedUrl}`,
        icon: AlternateEmailIcon,
        accent: emailAccentClassName,
      },
    ]
  }, [shareUrl, title, translations])

  const handleShare = useCallback(async () => {
    if (sharingRef.current) return

    const fullUrl = shareUrl
    if (!fullUrl) return

    const shareTitle = title || translations.pageTitle || "Share"
    const shareData = {
      title: shareTitle,
      text: shareTitle,
      url: fullUrl,
    }

    sharingRef.current = true
    try {
      setSharing(true)
      const canUseNativeShare =
        typeof navigator !== "undefined" &&
        typeof navigator.share === "function" &&
        (!navigator.canShare || navigator.canShare(shareData))
      if (canUseNativeShare) {
        await navigator.share(shareData)
        if (!mountedRef.current) return
        onNotify?.(translations.shareSuccess || "Shared successfully")
      } else {
        setShareDialogOpen(true)
      }
    } catch (error) {
      if (!mountedRef.current) return
      if ((error as DOMException | Error)?.name === "AbortError") return
      logError(error)
      onNotify?.(translations.shareError || "Share failed")
    } finally {
      sharingRef.current = false
      setSharing(false)
    }
  }, [shareUrl, title, translations, onNotify])

  const handleCopyLink = useCallback(async () => {
    if (!shareUrl || copyingLinkRef.current) return
    copyingLinkRef.current = true
    setCopyingLink(true)

    try {
      // Prefer Clipboard API; fall back to legacy only if truly unavailable.
      // document.execCommand("copy") is deprecated and may be blocked by CSP.
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl)
      } else if (typeof window !== "undefined" && window.isSecureContext === false) {
        // Non-secure contexts (HTTP) cannot use Clipboard API — warn instead of silently failing
        throw new Error("Clipboard API requires a secure context (HTTPS)")
      } else {
        throw new Error("Clipboard API not available")
      }

      if (!mountedRef.current) return
      setCopiedLink(true)
      onNotify?.(translations.linkCopied || "Link copied!")

      if (copyTimeoutRef.current) {
        window.clearTimeout(copyTimeoutRef.current)
      }
      copyTimeoutRef.current = window.setTimeout(() => {
        setCopiedLink(false)
        copyTimeoutRef.current = null
      }, 2200)
    } catch (error) {
      if (!mountedRef.current) return
      logError(error)
      onNotify?.(translations.shareError || "Copy failed")
    } finally {
      copyingLinkRef.current = false
      setCopyingLink(false)
    }
  }, [shareUrl, translations, onNotify])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimeoutRef.current) {
        window.clearTimeout(copyTimeoutRef.current)
        copyTimeoutRef.current = null
      }
    }
  }, [])

  return {
    sharing,
    shareDialogOpen,
    setShareDialogOpen,
    copyingLink,
    copiedLink,
    shareOptions,
    handleShare,
    handleCopyLink,
  }
}
