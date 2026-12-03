import { Users } from "lucide-react"

interface GroupAvatarProps {
  /** Tailwind sizing classes for the circle (default matches the ContactList row). */
  className?: string
  /** Lucide glyph px size (scale with the circle when overriding className). */
  iconSize?: number
}

/**
 * Wave 211 G4 — the avatar glyph for a group chat (no per-user photo). A Users
 * icon in the accent colour, centred in a flat neutral circle — the same
 * treatment as the messenger empty-state icons — so groups read as on-theme in
 * both colour schemes. `aria-hidden` — the chat row / header supplies the
 * accessible group name alongside it.
 */
export function GroupAvatar({ className = "w-12 h-12", iconSize = 22 }: GroupAvatarProps) {
  return (
    <div
      className={`${className} rounded-full flex items-center justify-center shrink-0 bg-surface-hover text-brand`}
      aria-hidden="true"
    >
      <Users size={iconSize} strokeWidth={2} aria-hidden="true" />
    </div>
  )
}
