package main

import (
	"errors"
	"fmt"
	"testing"
)

func TestAuthFailureReason(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"revocation store", errRevocationStoreUnavailable, "revocation_unavailable"},
		{"wrapped revocation store", fmt.Errorf("%w: synthetic detail", errRevocationStoreUnavailable), "revocation_unavailable"},
		{"inactive account", errInactiveToken, "inactive_account"},
		{"revoked session", errSessionRevoked, "session_revoked"},
		{"invalid claims", fmt.Errorf("%w: synthetic detail", errInvalidJWTClaims), "invalid_claims"},
		{"other", errors.New("synthetic detail"), "other"},
		{"nil", nil, "other"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := authFailureReason(tc.err); got != tc.want {
				t.Fatalf("reason = %q, want %q", got, tc.want)
			}
		})
	}
}
