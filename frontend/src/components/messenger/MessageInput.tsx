import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react"
import { m, AnimatePresence } from "framer-motion"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { CHAT_MESSAGE_MAX_LENGTH } from "@/api/schemas/messageLimits"
import {
  CHAT_ATTACHMENT_ALLOWED_EXTENSIONS,
  CHAT_ATTACHMENT_ALLOWED_MIME_TYPES,
  CHAT_ATTACHMENT_MAX_FILE_BYTES,
  CHAT_ATTACHMENT_MAX_FILES,
  CHAT_ATTACHMENT_MAX_TOTAL_BYTES,
} from "@/api/schemas/chatAttachmentLimits"
import { useTranslation } from "react-i18next"
import { X, FileText, Image as ImageIcon, File, Paperclip, Send } from "lucide-react"
import { cn } from "@/utils/cn"
import SmartImage from "@/components/media/SmartImage"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

interface MessageInputProps {
  // A returned promise settles with the send outcome: false keeps the draft and
  // attachments for a retry. Synchronous senders keep the draft cleared at once.
  /** Resolves false, or the reason in words, when the message was not sent. */
  onSend: (text: string, files: File[]) => void | Promise<boolean | string>
  // Reply/quote compose chip. When set, a "Replying to {name}" chip
  // + snippet + cancel-X renders above the input row. senderName + isMe resolve
  // the author label ("You" vs name); onCancelReply clears the reply context.
  // Optional so MessageInput renders standalone in tests.
  replyingTo?: { senderName: string | null; isMe: boolean; text: string } | null
  onCancelReply?: () => void
  // Fire-and-forget typing signal, called on each keystroke. The hook
  // throttles it to 500ms before POSTing /chats/{id}/typing. Optional so MessageInput
  // renders standalone in tests.
  onTyping?: () => void
}

// Extended selectedFiles tuple from {id, file} to
// {id, file, previewUrl}. Previously the JSX called `URL.createObjectURL(file)`
// INLINE in the SmartImage `srcRaw` prop, which created a NEW Blob URL on
// every parent re-render (user typing in textarea triggers parent setState
// → re-render → new URL per attachment). Each created URL persisted in the
// browser URL table until tab close. With multi-image attachments + heavy
// keystroke activity, this could leak hundreds of KB of native Blob memory.
// Now createObjectURL fires ONCE per file at handleFileSelect time;
// revokeObjectURL fires on removeFile + on send (mutation handler in
// useMessengerController already revokes its own optimistic URLs) + on
// unmount.
interface SelectedFile {
  id: string
  file: File
  previewUrl: string
}

// Hoisted from an inline render-time literal to a module-level
// const so the array isn't reallocated each render (React Compiler memoizes the
// component, but a stable module const is the codebase convention + removes the
// per-render allocation). Labels stay i18n-driven via t(item.labelKey) at the
// callsite; only the static {id, icon, labelKey, color} tuples are hoisted.
const ATTACH_MENU_ITEMS = [
  {
    id: "photo",
    icon: ImageIcon,
    labelKey: "messenger:attachPhoto",
    color: "text-(--primary-main) bg-(--primary-main)/[calc(var(--opacity-subtle)*100%)]",
  },
  {
    id: "document",
    icon: FileText,
    labelKey: "messenger:attachDocument",
    color: "text-(--success-text) bg-(--success-text)/[calc(var(--opacity-subtle)*100%)]",
  },
  {
    id: "file",
    icon: File,
    labelKey: "messenger:attachFile",
    color: "text-(--warning-text) bg-(--warning-text)/[calc(var(--opacity-subtle)*100%)]",
  },
] as const

const NOOP_TYPING_HANDLER = () => undefined

// What each picker offers comes from the server's attachment policy, so the
// dialog never lists a type the server then rejects.
const PICKER_ACCEPT = {
  photo: CHAT_ATTACHMENT_ALLOWED_MIME_TYPES.filter((type) => type.startsWith("image/")).join(","),
  document: CHAT_ATTACHMENT_ALLOWED_EXTENSIONS.filter(
    (extension) => extension === ".pdf" || extension === ".txt"
  ).join(","),
  file: [...CHAT_ATTACHMENT_ALLOWED_EXTENSIONS, ...CHAT_ATTACHMENT_ALLOWED_MIME_TYPES].join(","),
} as const

const BYTES_PER_MB = 1024 * 1024

const hasAllowedExtension = (fileName: string): boolean => {
  // A name without a dot yields its last character, which no dotted extension equals.
  const extension = fileName.slice(fileName.lastIndexOf(".")).toLowerCase()
  return CHAT_ATTACHMENT_ALLOWED_EXTENSIONS.some((allowed) => allowed === extension)
}

/**
 * The files of a pick the server would take, given those already chosen, and
 * whether any file was refused: by type, size, count or total.
 */
export const screenAttachments = (
  chosen: readonly File[],
  picked: readonly File[]
): { accepted: File[]; refused: boolean } => {
  const accepted: File[] = []
  let total = chosen.reduce((sum, file) => sum + file.size, 0)
  for (const file of picked) {
    const fits =
      hasAllowedExtension(file.name) &&
      file.size <= CHAT_ATTACHMENT_MAX_FILE_BYTES &&
      chosen.length + accepted.length < CHAT_ATTACHMENT_MAX_FILES &&
      total + file.size <= CHAT_ATTACHMENT_MAX_TOTAL_BYTES
    if (fits) {
      accepted.push(file)
      total += file.size
    }
  }
  return { accepted, refused: accepted.length < picked.length }
}

/**
 * Normalise the browser's nullable FileList boundary once.  The input can
 * legally report null when a picker is cancelled, so the rest of the handler
 * should only operate on a total array value.
 */
export const normalizeFileSelection = (files: FileList | null): File[] => Array.from(files ?? [])

/** Keep the empty-selection branch observable and independently testable. */
export const hasSelectedFiles = (files: readonly File[]): boolean => files.length > 0

/** Reset a file picker to its browser-provided empty default value. */
const resetFileInput = (input: HTMLInputElement): void => {
  input.value = input.defaultValue
}

export function MessageInput({ onSend, replyingTo, onCancelReply, onTyping }: MessageInputProps) {
  const { t } = useTranslation(["messenger", "common"])
  const [text, setText] = useState("")
  const [showAttachMenu, setShowAttachMenu] = useState(false)
  // SelectedFiles tracks each File with a stable UUID
  // (was File[]; composite key `${name}-${size}-${index}` collided when
  // the user added two copies of the same file). UUIDs make removal +
  // React reconciliation deterministic regardless of duplicates.
  // Extended with `previewUrl` for Blob URL lifetime mgmt.
  const [selectedFiles, setSelectedFiles] = useState<SelectedFile[]>([])
  const selectedFilesRef = useRef<SelectedFile[]>([])
  // Why a pick was refused; it clears itself after a moment.
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null)
  // A refused or failed send keeps the draft; this says why it is still there.
  const [sendFailed, setSendFailed] = useState<boolean | string>(false)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const attachMenuRef = useRef<HTMLDivElement>(null)
  const attachButtonRef = useRef<HTMLButtonElement>(null)
  // True while an async send is pending, so a repeated Enter cannot send the same draft twice.
  const sendInFlightRef = useRef(false)

  // Own URLs independently of React's replayable state updater functions.
  // Register immediately so unmount can release even an uncommitted preview.
  const previewUrlsRef = useRef(new Set<string>())
  const releasePreview = (url: string) => {
    if (previewUrlsRef.current.delete(url)) URL.revokeObjectURL(url)
  }

  useEffect(() => {
    const previewUrls = previewUrlsRef.current
    return () => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = null
      }
      previewUrls.forEach((url) => URL.revokeObjectURL(url))
      previewUrls.clear()
    }
  }, [])
  // The composer grows with its draft (up to the max-h-48 cap, then it
  // scrolls) and shrinks back once the draft is sent or cleared. The textarea
  // is always rendered, so its ref is attached whenever this layout effect runs.
  useIsomorphicLayoutEffect(() => {
    const textarea = textareaRef.current!
    textarea.style.height = "auto"
    textarea.style.height = `${textarea.scrollHeight}px`
  }, [text])

  // The open attach menu closes on Escape (focus returns to its button) and on
  // a press anywhere outside the button and the menu.
  useEffect(() => {
    if (!showAttachMenu) return undefined
    const onPointerDown = (event: MouseEvent) => {
      if (event.target instanceof Node && attachMenuRef.current?.contains(event.target)) return
      setShowAttachMenu(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return
      setShowAttachMenu(false)
      attachButtonRef.current?.focus()
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [showAttachMenu])

  // UseReducedMotion guard for attach + send button micro-interactions.
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const attachHoverAnim = prefersReducedMotion ? undefined : { scale: 1.1 }
  const attachTapAnim = prefersReducedMotion ? undefined : { scale: 0.9 }
  // A touch keyboard has no Shift+Enter, so Enter there starts a new line and the
  // send button sends.
  const isCoarsePointer = useMediaQuery("(pointer: coarse)")
  const sendCanFire = text.trim().length > 0 || selectedFiles.length > 0
  const sendHoverAnim = prefersReducedMotion || !sendCanFire ? undefined : { scale: 1.08 }
  const sendTapAnim = prefersReducedMotion || !sendCanFire ? undefined : { scale: 0.92 }
  const notifyTyping = onTyping ?? NOOP_TYPING_HANDLER

  const handleSend = () => {
    const liveFiles = selectedFilesRef.current
    if (!(text.trim() || liveFiles.length > 0) || sendInFlightRef.current) return

    const sentText = text
    const sentFiles = liveFiles
    // Clear only what is still the sent draft: the user may keep typing while a send is pending.
    const clearDraft = () => {
      // Revoke Blob URLs once the files are delivered; the
      // controller owns its own optimistic-message URLs.
      sentFiles.forEach((entry) => releasePreview(entry.previewUrl))
      setText((current) => (current === sentText ? "" : current))
      const nextFiles = selectedFilesRef.current.filter((entry) => !sentFiles.includes(entry))
      selectedFilesRef.current = nextFiles
      setSelectedFiles(nextFiles)
      setShowAttachMenu(false)
    }

    setSendFailed(false)
    const outcome = onSend(
      sentText,
      sentFiles.map((entry) => entry.file)
    )
    if (outcome instanceof Promise) {
      sendInFlightRef.current = true
      void outcome
        .then((sent) => {
          if (sent === false || typeof sent === "string") setSendFailed(sent || true)
          else clearDraft()
        })
        // A rejected send keeps the draft for a retry, like a refused one.
        .catch(() => setSendFailed(true))
        .finally(() => {
          sendInFlightRef.current = false
        })
      return
    }
    clearDraft()
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !isCoarsePointer) {
      // Enter also commits an IME composition (isComposing / keyCode 229); that
      // keystroke must not send the unfinished text.
      const isComposing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
      if (isComposing) return
      event.preventDefault()
      handleSend()
    }
  }

  const handleTextChange = (value: string) => {
    // String#length counts UTF-16 code units.  Spread keeps the composer in
    // lockstep with the backend/Pydantic and WS schema code-point contract.
    if ([...value].length > CHAT_MESSAGE_MAX_LENGTH) return
    setText(value)
    notifyTyping()
  }

  const handleAttachmentClick = (type: "photo" | "file" | "document") => {
    setShowAttachMenu(false)
    const input = fileInputRef.current!
    input.accept = PICKER_ACCEPT[type]
    input.click()
  }

  const handleFileSelect = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const files = normalizeFileSelection(input.files)
    if (!hasSelectedFiles(files)) {
      resetFileInput(input)
      return
    }

    const filteredFiles = await Promise.all(
      Array.from(files).map(async (file) => {
        if (file.type === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg")) {
          return null
        }
        if (file.type.startsWith("image/")) {
          try {
            const fileText = await file.slice(0, 512).text()
            // eslint-disable-next-line security/detect-unsafe-regex -- bounded 512-byte input, no ReDoS risk
            if (/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(fileText)) return null
          } catch {
            // ignore
          }
        }
        return file
      })
    )
    // File inspection can finish after this composer has left the tree.
    if (fileInputRef.current !== input) return
    const validFiles = filteredFiles.filter((file): file is File => !!file)
    const svgRejected = validFiles.length < filteredFiles.length
    const screened = screenAttachments(
      selectedFilesRef.current.map((entry) => entry.file),
      validFiles
    )
    const notice = svgRejected
      ? t("messenger:svgNotAllowed")
      : screened.refused
        ? t("messenger:attachmentNotAllowed", {
            count: CHAT_ATTACHMENT_MAX_FILES,
            limit: CHAT_ATTACHMENT_MAX_FILE_BYTES / BYTES_PER_MB,
            totalLimit: CHAT_ATTACHMENT_MAX_TOTAL_BYTES / BYTES_PER_MB,
          })
        : null
    if (notice !== null) {
      setAttachmentNotice(notice)
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null
        setAttachmentNotice(null)
      }, 3000)
    }
    const additions = screened.accepted.map((file) => {
      const id = crypto.randomUUID()
      const previewUrl = URL.createObjectURL(file)
      previewUrlsRef.current.add(previewUrl)
      return { id, file, previewUrl }
    })
    const nextFiles = [...selectedFilesRef.current, ...additions]
    selectedFilesRef.current = nextFiles
    setSelectedFiles(nextFiles)
    resetFileInput(input)
  }

  // The chip passes its own entry, so removal never depends on a lookup.
  const removeFile = (removed: SelectedFile) => {
    releasePreview(removed.previewUrl)
    const nextFiles = selectedFilesRef.current.filter((entry) => entry.id !== removed.id)
    selectedFilesRef.current = nextFiles
    setSelectedFiles(nextFiles)
  }

  return (
    <div className="shrink-0 p-3 relative border-t border-border-subtle bg-surface">
      <AnimatePresence>
        {attachmentNotice !== null && (
          <m.div
            initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0, y: 8 })}
            animate={{ opacity: 1, y: 0 }}
            exit={reducedMotionExit(prefersReducedMotion, { opacity: 0, y: 8 })}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            className="absolute -top-10 left-3 right-3 rounded-lg border border-border-subtle bg-surface px-3 py-1.5 text-sm text-error-text shadow-xs"
            role="alert"
          >
            {attachmentNotice}
          </m.div>
        )}
      </AnimatePresence>
      {selectedFiles.length > 0 && (
        <div className="flex gap-2 mb-3 overflow-x-auto pb-2 custom-scrollbar">
          {selectedFiles.map((entry) => {
            const { id, file, previewUrl } = entry
            return (
              <div key={id} className="relative shrink-0 group">
                {file.type.startsWith("image/") ? (
                  // Use pre-computed previewUrl from state
                  // (created ONCE per file in handleFileSelect) instead of
                  // calling URL.createObjectURL inline per render. Prevents
                  // memory leak from re-renders triggered by user typing in
                  // the textarea.
                  <SmartImage
                    srcRaw={previewUrl}
                    alt={file.name}
                    className="w-16 h-16 object-cover rounded-xl border border-border-subtle"
                  />
                ) : (
                  <div className="shrink-0 flex items-center justify-center h-10 w-10 md:h-12 md:w-12 bg-page rounded-xl border border-border-subtle text-text-secondary">
                    <FileText size={32} />
                  </div>
                )}
                {/* MSG-A11Y-01 — keep the compact visual glyph while exposing a
                  concrete 44×44px DOM hit area via min-width/min-height. */}
                <button
                  type="button"
                  onClick={() => removeFile(entry)}
                  className="absolute -top-1.5 -right-1.5 size-8 min-h-[44px] min-w-[44px] md:size-9 bg-(--error-text) text-[var(--text-inverse)] rounded-full flex items-center justify-center hover:bg-(--error-text)/[calc(var(--opacity-hover)*100%)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                  aria-label={t("messenger:aria.removeAttachment")}
                >
                  <X size={14} strokeWidth={3} aria-hidden="true" />
                </button>
              </div>
            )
          })}
        </div>
      )}
      {/* Reply/quote compose chip. Renders above the input row when
          the user is replying. Author label is "You" (replyingTo.isMe) or the
          quoted sender name; the snippet is truncated. The X cancels (clears
          the controller's replyingTo state). */}
      {replyingTo ? (
        <div className="mb-2 flex items-center gap-2 rounded-lg border-l-2 border-brand bg-brand-subtle-bg px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-micro font-semibold text-(--brand-main)">
              {t("messenger:replyingTo", {
                name: replyingTo.isMe
                  ? t("messenger:replyTo.you")
                  : (replyingTo.senderName ?? t("messenger:replyTo.unknownSender")),
              })}
            </p>
            <p className="truncate text-sm text-(--text-secondary)">{replyingTo.text}</p>
          </div>
          <button
            type="button"
            onClick={onCancelReply}
            aria-label={t("common:buttons.cancel")}
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          >
            <X size={18} strokeWidth={2.5} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {sendFailed ? (
        <p role="alert" className="mb-2 px-1 text-sm text-error-text">
          {typeof sendFailed === "string" ? sendFailed : t("messenger:error.sendFailed")}
        </p>
      ) : null}
      <div className="flex items-end gap-2 rounded-xl border border-border-subtle bg-page p-2 transition-colors duration-base focus-within:border-border-focus focus-within:ring-1 focus-within:ring-border-focus">
        <div ref={attachMenuRef} className="relative">
          <m.button
            ref={attachButtonRef}
            id="chat-attach-btn"
            type="button"
            whileHover={attachHoverAnim}
            whileTap={attachTapAnim}
            onClick={() => setShowAttachMenu(!showAttachMenu)}
            className={cn(
              "min-h-[44px] min-w-[44px] p-2.5 rounded-lg transition-colors hover:bg-surface-hover",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface",
              showAttachMenu
                ? "text-(--brand-main) bg-(--brand-main)/[calc(var(--opacity-subtle)*100%)]"
                : "text-(--text-secondary)"
            )}
            aria-label={t("messenger:aria.attachments")}
            aria-expanded={showAttachMenu}
          >
            <Paperclip
              size={20}
              className={cn("transition-transform duration-base", showAttachMenu && "rotate-45")}
            />
          </m.button>

          <AnimatePresence>
            {showAttachMenu && (
              <m.div
                initial={reducedMotionInitial(prefersReducedMotion, {
                  opacity: 0,
                  scale: 0.95,
                  y: 10,
                })}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={reducedMotionExit(prefersReducedMotion, { opacity: 0, scale: 0.95, y: 10 })}
                transition={reducedMotionTransition(prefersReducedMotion, undefined)}
                className="absolute bottom-full left-0 mb-2 py-1 min-w-(--min-w-column) overflow-hidden rounded-lg border border-border-subtle bg-surface shadow-xs"
              >
                {ATTACH_MENU_ITEMS.map((item) => (
                  <button
                    type="button"
                    id={`chat-attach-type-${item.id}`}
                    key={item.id}
                    onClick={() => handleAttachmentClick(item.id)}
                    className="min-h-[44px] min-w-[44px] w-full px-4 py-3 flex items-center gap-3 hover:bg-surface-hover transition-colors text-left group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
                  >
                    <div
                      className={cn(
                        "w-8 h-8 rounded-lg flex items-center justify-center transition-transform group-hover:scale-110",
                        item.color
                      )}
                    >
                      <item.icon size={18} />
                    </div>
                    <span className="text-sm font-medium text-text-primary">
                      {t(item.labelKey)}
                    </span>
                  </button>
                ))}
              </m.div>
            )}
          </AnimatePresence>

          <input ref={fileInputRef} type="file" className="hidden" onChange={handleFileSelect} />
        </div>
        {/* Added explicit aria-label. Placeholder alone is
            insufficient for screen-reader announcement (A11Y-114-04 pattern;
            placeholder text disappears on focus + many SR engines treat it
            as supplementary not primary label). Matches pattern
            for all textareas in messenger. */}
        {/* HTML maxLength counts UTF-16 code units, while the product contract
            counts Unicode code points. Use the maximum possible code-unit
            envelope so a valid all-emoji message is not truncated;
            handleTextChange remains the authoritative code-point guard. */}
        <textarea
          ref={textareaRef}
          id="chat-message-input"
          value={text}
          onChange={(e) => {
            handleTextChange(e.target.value)
          }}
          onKeyDown={handleKeyDown}
          placeholder={t("messenger:typeMessage")}
          aria-label={t("messenger:typeMessage")}
          maxLength={CHAT_MESSAGE_MAX_LENGTH * 2}
          className="flex-1 bg-transparent border-none focus:ring-0 outline-none resize-none max-h-48 py-2 md:py-2.5 px-1 text-base text-text-primary placeholder:text-text-tertiary"
          rows={1}
        />
        <m.button
          id="chat-send-btn"
          type="button"
          whileHover={sendHoverAnim}
          whileTap={sendTapAnim}
          onClick={handleSend}
          disabled={!sendCanFire}
          aria-label={t("messenger:aria.sendMessage")}
          className={cn(
            "min-h-[44px] min-w-[44px] p-2.5 rounded-lg transition-colors duration-base",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface",
            sendCanFire
              ? "bg-brand-solid text-on-brand hover:bg-brand-solid-hover"
              : "bg-surface-hover text-text-tertiary cursor-not-allowed"
          )}
        >
          <Send size={20} fill="currentColor" />
        </m.button>
      </div>
    </div>
  )
}
