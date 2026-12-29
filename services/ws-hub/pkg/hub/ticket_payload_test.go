package hub

import (
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The rules of the value the backend stores for a ticket (app/api/ws/ticket.py):
// user, session and the whole second in which the session ends.

func TestParseTicketPayloadRefusesLegacyExpiredAndNonCanonicalExpiry(t *testing.T) {
	for _, suffix := range []string{
		"", ":", ":0", ":1", ":-1", ":+9999999999", ":09999999999", ":9999999999.0",
		":1e20", ": 9999999999", ":9999999999 ", ":９９９９９９９９９９", ":9223372036854775808",
		":9999999999:tenant",
	} {
		_, err := parseTicketPayload("user:jti" + suffix)
		assert.Error(t, err, "suffix %q", suffix)
	}
}

func TestParseTicketPayloadRefusesTheSecondThatHasBegun(t *testing.T) {
	now := time.Now().Unix()
	_, err := parseTicketPayload(fmt.Sprintf("user:jti:%d", now))
	require.ErrorContains(t, err, "ticket session is expired")

	later := time.Now().Add(time.Hour).Unix()
	identity, err := parseTicketPayload(fmt.Sprintf("user:jti:%d", later))
	require.NoError(t, err)
	assert.Equal(t, time.Unix(later, 0), identity.SessionExpiresAt)
}
