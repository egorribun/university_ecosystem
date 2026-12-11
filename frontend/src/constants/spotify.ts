/**
 * Window event asking the Spotify widgets to check their connection again.
 * The sign-in flow in the application shell raises it, so it lives apart
 * from the now-playing poller that the shell does not need at first paint.
 */
export const SPOTIFY_REAUTH_EVENT = "spotify:reauth-required"
