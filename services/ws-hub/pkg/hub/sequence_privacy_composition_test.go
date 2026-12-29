package hub

import (
	"bytes"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// This private follow-up checks the production JetStream path across #1652
// and #1653. Room and transport values below are synthetic fixtures.
func TestSequencedInvalidAudienceLogsOmitRoomAndTermError(t *testing.T) {
	const room = "synthetic-audience-room"
	const termDetail = "synthetic-private-term-detail"

	for _, failTerm := range []bool{false, true} {
		name := "term-succeeds"
		if failTerm {
			name = "term-fails-and-naks"
		}
		t.Run(name, func(t *testing.T) {
			oldAck, oldTerm, oldNak := jetStreamAckFunc, jetStreamTermFunc, jetStreamNakFunc
			t.Cleanup(func() {
				jetStreamAckFunc, jetStreamTermFunc, jetStreamNakFunc = oldAck, oldTerm, oldNak
			})
			acks, terms, naks := 0, 0, 0
			jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
			jetStreamTermFunc = func(*nats.Msg) error {
				terms++
				if failTerm {
					return errors.New(termDetail)
				}
				return nil
			}
			jetStreamNakFunc = func(_ *nats.Msg, delay time.Duration) error {
				naks++
				assert.Equal(t, 5*time.Second, delay)
				return nil
			}

			var logs bytes.Buffer
			h := newNatsTestHub(&mockAuthClient{allowed: true}, "", 1)
			h.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
			h.processChatDeliveryFor(t.Context(), &nats.Msg{
				Subject: "chat." + room,
				Reply:   "$JS.ACK.CHAT_EVENTS.offline-replay.1.17.17.1690000000000000000.0",
				Sub:     &nats.Subscription{},
				Data: []byte(
					`{"type":"new_message","room":"synthetic-audience-room","payload":{"chat_id":"synthetic-audience-room"},"audience":null}`),
			}, true, nil)

			output := logs.String()
			require.Contains(t, output, "malformed NATS chat audience dropped")
			require.Contains(t, output, "sequenced chat message cannot be broadcast")
			assert.Contains(t, output, `"reason":"invalid audience"`)
			assert.NotContains(t, output, room)
			assert.NotContains(t, output, termDetail)
			assert.NotContains(t, output, `"subject":`)
			assert.NotContains(t, output, `"room":`)
			assert.Equal(t, 0, acks)
			assert.Equal(t, 1, terms)
			assert.Empty(t, h.Broadcast)
			if failTerm {
				assert.Equal(t, 1, naks)
				assert.Contains(t, output, "Failed to terminate rejected NATS chat message")
			} else {
				assert.Equal(t, 0, naks)
			}
		})
	}
}
