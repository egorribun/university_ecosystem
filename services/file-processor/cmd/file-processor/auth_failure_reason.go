package main

import "errors"

// authFailureReason reports a closed diagnostic category without error text.
func authFailureReason(err error) string {
	switch {
	case errors.Is(err, errRevocationStoreUnavailable):
		return "revocation_unavailable"
	case errors.Is(err, errInactiveToken):
		return "inactive_account"
	case errors.Is(err, errSessionRevoked):
		return "session_revoked"
	case errors.Is(err, errInvalidJWTClaims):
		return "invalid_claims"
	default:
		return "other"
	}
}
