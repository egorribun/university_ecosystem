/**
 * IndexedDB database of the service worker's offline queue (sw/offline). The page
 * opens it only to discard what a signing-out session left there, through the same
 * module, so both always ask for this version.
 */
export const NOTIFICATION_INTERACTIONS_DB_NAME = "notification-interactions"
/** Version 5 adds the replay-lease store used when Web Locks are unavailable. */
export const NOTIFICATION_INTERACTIONS_DB_VERSION = 5
