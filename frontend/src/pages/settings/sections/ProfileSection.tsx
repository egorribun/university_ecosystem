import { useTranslation } from "react-i18next"
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react"
import { QRCodeSVG } from "qrcode.react"

import { useProfileSessionGuard } from "@/hooks/useProfileSessionGuard"
import { cn } from "@/utils/cn"
import { useConfirmedIdentityPending } from "@/hooks/useConfirmedIdentityPending"
import { useAvatarUpload } from "@/pages/settings/hooks/useAvatarUpload"
import { useProfileForm } from "@/pages/settings/hooks/useProfileForm"
import { ProfileDetails } from "@/components/profile/ProfileDetails"
import { ProfileEditor } from "@/components/profile/ProfileEditor"
import { IMAGE_UPLOAD_ACCEPT } from "@/constants/uploads"
import {
  buildVCardString,
  profileSecondaryButtonClassName,
} from "@/components/profile/profileUtils"

import {
  Alert,
  Avatar,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  SectionCard,
  Snackbar,
} from "@/components/settings"

import type { SettingsSectionProps } from "@/pages/settings/types"

interface ProfileSectionProps extends SettingsSectionProps {
  /** `?edit=1` asked for the inline editor. */
  editRequested?: boolean
  /** Edit mode ended (saved or cancelled). */
  onEditEnd?: () => void
  /** Reports whether the inline editor is open (it edits the achievements too). */
  onEditingChange?: (editing: boolean) => void
}

/**
 * Account tab profile card: round avatar with change/remove, name, contact and
 * academic details, and the inline profile editor.
 */
export function ProfileSection({
  setSnackbar,
  editRequested,
  onEditEnd,
  onEditingChange,
}: ProfileSectionProps) {
  const { t } = useTranslation(["settings", "profile", "common"])
  const captureOperation = useProfileSessionGuard()
  const avatarPickRef = useRef<(() => boolean) | null>(null)
  const headingId = useId()
  const qrTitleId = useId()
  const qrDescId = useId()
  const [qrOpen, setQrOpen] = useState(false)
  const editButtonRef = useRef<HTMLButtonElement>(null)
  const fullNameInputRef = useRef<HTMLInputElement>(null)
  const focusNameOnEdit = useRef(false)
  // Media and profile actions run only for a confirmed account
  // (useProfileSessionGuard drops them otherwise). The SSR role stub and the
  // encrypted-cache placeholder are not one, so keep the controls disabled
  // until the real identity arrives instead of offering a silent no-op.
  const identityPending = useConfirmedIdentityPending()

  const {
    avatarSrc,
    handleError: handleAvatarError,
    triggerPick: triggerAvatarPick,
    busy: avatarBusy,
    remove: removeAvatar,
    inputRef: avatarInputRef,
    upload: uploadAvatar,
  } = useAvatarUpload(setSnackbar)

  const form = useProfileForm({ editRequested, onEditEnd })
  const { user, edit } = form
  const wasEditing = useRef(edit)

  useEffect(() => {
    onEditingChange?.(edit)
  }, [edit, onEditingChange])

  useEffect(() => {
    const avatarInput = avatarInputRef.current!
    const cancelAvatarPick = () => {
      avatarPickRef.current = null
    }
    avatarInput.addEventListener("cancel", cancelAvatarPick)
    return () => avatarInput.removeEventListener("cancel", cancelAvatarPick)
  }, [avatarInputRef])

  useEffect(() => {
    const modeChanged = wasEditing.current !== edit
    wasEditing.current = edit
    // A deep link should not move focus into the editor on its own.
    if (!modeChanged || (edit && !focusNameOnEdit.current)) return
    focusNameOnEdit.current = false
    if (document.activeElement !== document.body) return
    const target = edit ? fullNameInputRef.current : editButtonRef.current
    target?.focus()
  }, [edit])

  const startAvatarPick = () => {
    avatarPickRef.current = null
    const isCurrent = captureOperation()
    if (!isCurrent()) return
    avatarPickRef.current = isCurrent
    triggerAvatarPick()
  }

  const completeAvatarPick = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0]
    const isCurrent = avatarPickRef.current
    avatarPickRef.current = null
    event.currentTarget.value = ""
    if (file && isCurrent?.()) uploadAvatar(file)
  }

  const status = user?.profile_detail?.status
  const vCardData = user ? buildVCardString(user) : ""
  const feedbackMessage = form.snackbar?.key
    ? t(`profile:snackbar.${form.snackbar.key}`)
    : form.snackbar?.message || ""
  const feedbackSeverity = form.snackbar?.severity || "info"

  return (
    <SectionCard component="section" aria-labelledby={headingId} className="gap-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <Avatar
          src={avatarSrc}
          alt={user?.full_name || t("profile:aria.avatarFallback")}
          className="size-20 shrink-0"
          imgProps={{
            onError: handleAvatarError,
            loading: "lazy",
            decoding: "async",
            referrerPolicy: "no-referrer",
          }}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2
            id={headingId}
            className="text-xl font-semibold tracking-tight text-text-primary wrap-break-word"
          >
            {user?.full_name || t("profile:aria.page")}
          </h2>
          {status ? <p className="m-0 text-sm text-text-secondary">{status}</p> : null}
        </div>
        {/* The upload limits describe the photo actions, so they sit with
            them rather than under the name and status. */}
        <div className="flex flex-col gap-2 sm:items-end">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={startAvatarPick}
              disabled={avatarBusy || identityPending}
              className={profileSecondaryButtonClassName}
            >
              {t("settings:media.avatar.change")}
            </button>
            {user?.avatar_url ? (
              <button
                type="button"
                onClick={removeAvatar}
                disabled={avatarBusy || identityPending}
                className={cn(profileSecondaryButtonClassName, "text-error-text")}
              >
                {t("settings:media.avatar.delete")}
              </button>
            ) : null}
          </div>
          <p className="m-0 text-xs text-text-secondary">{t("settings:media.avatar.subtitle")}</p>
        </div>
      </div>

      <Divider />

      {edit ? (
        <ProfileEditor
          user={user}
          {...form.fields}
          fullNameInputRef={fullNameInputRef}
          saving={form.saving}
          saveDisabled={identityPending}
          onSave={() => void form.handleSave()}
          onCancel={form.cancelEditing}
        />
      ) : (
        <>
          <ProfileDetails
            user={user}
            onEmailClick={() => void form.copyContact(user?.email)}
            onTelegramClick={() => void form.copyContact(user?.profile_detail?.telegram)}
            copyDisabled={identityPending}
          />
          <div className="flex flex-wrap gap-2">
            <button
              ref={editButtonRef}
              type="button"
              onClick={() => {
                focusNameOnEdit.current = true
                form.startEditing()
              }}
              className={profileSecondaryButtonClassName}
            >
              {t("profile:buttons.edit")}
            </button>
            <button
              type="button"
              onClick={() => setQrOpen(true)}
              disabled={!user}
              className={profileSecondaryButtonClassName}
            >
              {t("profile:buttons.viewQR")}
            </button>
          </div>
        </>
      )}

      <input
        ref={avatarInputRef}
        type="file"
        accept={IMAGE_UPLOAD_ACCEPT}
        hidden
        onChange={completeAvatarPick}
      />

      <Dialog
        open={qrOpen}
        onClose={() => setQrOpen(false)}
        maxWidth="xs"
        ariaLabelledBy={qrTitleId}
        ariaDescribedBy={qrDescId}
      >
        <DialogTitle id={qrTitleId}>{t("profile:dialog.qr.title")}</DialogTitle>
        <DialogContent id={qrDescId} className="flex flex-col items-center gap-3">
          {/* The QR is decorative: the dialog title and hint carry its meaning. */}
          <div className="max-w-full rounded-md border border-border-subtle bg-white p-3">
            <QRCodeSVG
              value={vCardData}
              size={220}
              level="H"
              aria-hidden="true"
              className="block h-auto max-w-full"
            />
          </div>
          <p className="m-0 text-center text-xs text-text-secondary">
            {t("profile:dialog.qr.hint")}
          </p>
        </DialogContent>
        <DialogActions>
          <Button variant="outline" size="sm" onClick={() => setQrOpen(false)}>
            {t("common:buttons.done")}
          </Button>
        </DialogActions>
      </Dialog>

      <div data-testid="profile-save-feedback">
        <Snackbar
          open={!!form.snackbar}
          message={feedbackMessage}
          severity={feedbackSeverity}
          autoHideDuration={2600}
          anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
          onClose={form.closeSnackbar}
        >
          <Alert onClose={form.closeSnackbar} severity={feedbackSeverity}>
            {feedbackMessage}
          </Alert>
        </Snackbar>
      </div>
    </SectionCard>
  )
}
