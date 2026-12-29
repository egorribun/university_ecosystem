package hub

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/testutil"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type failingPingSession struct {
	*recordingSession
}

func (s *failingPingSession) WriteMessage(int, []byte) error {
	return errors.New("ping write failed")
}

type closePayloadSpySession struct {
	*recordingSession
	mu          sync.Mutex
	closeWrites int
	lastPayload []byte
}

func (s *closePayloadSpySession) WriteMessage(messageType int, data []byte) error {
	if messageType == websocket.CloseMessage {
		s.mu.Lock()
		s.closeWrites++
		s.lastPayload = append([]byte(nil), data...)
		s.mu.Unlock()
	}
	return nil
}

func (s *closePayloadSpySession) snapshot() (int, []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closeWrites, append([]byte(nil), s.lastPayload...)
}

func enableContractReplay(t *testing.T, h *Hub) {
	t.Helper()
	h.internalSecret = strings.Repeat("s", 32)
	h.streamChat = "CHAT_EVENTS"
	h.setChatStreamIncarnation("contract-stream-incarnation")
	h.chatReplayAvailable.Store(true)
}

func TestDeliverValidOfflineMessage_ExactBroadcastSizeBoundary(t *testing.T) {
	oldAck, oldTerm, oldNak := ackOfflineMessageFunc, termOfflineMessageFunc, nakOfflineMessageFunc
	oldNow := resumeTokenNowFunc
	t.Cleanup(func() {
		ackOfflineMessageFunc = oldAck
		termOfflineMessageFunc = oldTerm
		nakOfflineMessageFunc = oldNak
		resumeTokenNowFunc = oldNow
	})
	fixedNow := time.Date(2026, time.December, 1, 12, 0, 0, 0, time.UTC)
	resumeTokenNowFunc = func() time.Time { return fixedNow }

	const (
		room     = "room-offline-boundary"
		userID   = "00000000-0000-4000-8000-000000000011"
		sequence = uint64(23)
	)

	buildRaw := func(t *testing.T, h *Hub, targetLen int) map[string]any {
		t.Helper()
		token, err := h.issueResumeToken(userID, room, h.streamChat, sequence)
		require.NoError(t, err)
		measure := func(contentLen int) int {
			candidate := map[string]any{
				"type":         "new_message",
				"room":         room,
				"seq":          sequence,
				"replayed":     true,
				"resume_token": token,
				"payload": map[string]any{
					"type":    "new_message",
					"chat_id": room,
					"content": strings.Repeat("a", contentLen),
				},
			}
			data, marshalErr := json.Marshal(candidate)
			require.NoError(t, marshalErr)
			return len(data)
		}
		padding := targetLen - measure(0)
		require.GreaterOrEqual(t, padding, 0)
		require.Equal(t, targetLen, measure(padding))
		return map[string]any{
			"type": "new_message",
			"room": room,
			"payload": map[string]any{
				"type":    "new_message",
				"chat_id": room,
				"content": strings.Repeat("a", padding),
			},
		}
	}

	cases := []struct {
		name           string
		targetLen      int
		wantType       string
		wantReplayedIn int64
	}{
		{name: "exact limit delivers message", targetLen: maxBroadcastBytes, wantType: "new_message", wantReplayedIn: 1},
		{name: "one byte over limit delivers checkpoint", targetLen: maxBroadcastBytes + 1, wantType: "replay_checkpoint", wantReplayedIn: 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var acks, terms, naks int
			ackOfflineMessageFunc = func(*nats.Msg) error { acks++; return nil }
			termOfflineMessageFunc = func(*nats.Msg) error { terms++; return nil }
			nakOfflineMessageFunc = func(*nats.Msg, time.Duration) error { naks++; return nil }

			h := setupTestHub()
			enableContractReplay(t, h)
			t.Cleanup(h.Stop)

			client := &Client{
				ID:     "offline-boundary-client",
				UserID: userID,
				Hub:    h,
				Send:   make(chan []byte, 1),
			}
			natsMsg := &nats.Msg{
				Subject: "chat." + room,
				Reply:   "$JS.ACK.CHAT_EVENTS.offline-replay.1.23.23.1690000000000000000.0",
			}
			raw := buildRaw(t, h, tc.targetLen)

			beforeReplayed := testutil.ToFloat64(JetStreamReplayedTotal)
			maxSequence := uint64(0)
			delivered := client.deliverValidOfflineMessage(
				t.Context(), room, natsMsg, raw, h.streamChat, sequence, &maxSequence,
			)

			assert.True(t, delivered)
			assert.Equal(t, sequence, maxSequence)
			assert.Equal(t, 1, acks)
			assert.Equal(t, 0, terms)
			assert.Equal(t, 0, naks)
			assert.Equal(t, beforeReplayed+float64(tc.wantReplayedIn), testutil.ToFloat64(JetStreamReplayedTotal))

			select {
			case data := <-client.Send:
				var frame map[string]any
				require.NoError(t, json.Unmarshal(data, &frame))
				assert.Equal(t, tc.wantType, frame["type"])
				assert.Equal(t, room, frame["room"])
				assert.Equal(t, float64(sequence), frame["seq"])
				assert.Equal(t, true, frame["replayed"])
				if tc.targetLen == maxBroadcastBytes {
					assert.Len(t, data, maxBroadcastBytes)
				} else {
					assert.LessOrEqual(t, len(data), maxBroadcastBytes)
					payloadBytes, err := json.Marshal(frame["payload"])
					require.NoError(t, err)
					assert.JSONEq(t, `{"type":"replay_checkpoint","chat_id":"room-offline-boundary","refresh_required":true}`, string(payloadBytes))
				}
			default:
				t.Fatal("expected offline replay frame on client send queue")
			}
		})
	}
}

func TestDeliverValidOfflineMessage_OversizedCheckpointFailureReturnsFalse(t *testing.T) {
	oldAck, oldTerm, oldNak := ackOfflineMessageFunc, termOfflineMessageFunc, nakOfflineMessageFunc
	t.Cleanup(func() {
		ackOfflineMessageFunc = oldAck
		termOfflineMessageFunc = oldTerm
		nakOfflineMessageFunc = oldNak
	})
	var acks, terms, naks int
	ackOfflineMessageFunc = func(*nats.Msg) error { acks++; return nil }
	termOfflineMessageFunc = func(*nats.Msg) error { terms++; return nil }
	nakOfflineMessageFunc = func(*nats.Msg, time.Duration) error { naks++; return nil }

	h := setupTestHub()
	enableContractReplay(t, h)
	t.Cleanup(h.Stop)

	const (
		room     = "room-offline-checkpoint-fail"
		sequence = uint64(31)
	)
	client := &Client{
		ID:     "offline-checkpoint-fail-client",
		UserID: "00000000-0000-4000-8000-000000000012",
		Hub:    h,
		Send:   make(chan []byte, 1),
	}
	client.Send <- []byte("full")

	natsMsg := &nats.Msg{
		Subject: "chat." + room,
		Reply:   "$JS.ACK.CHAT_EVENTS.offline-replay.1.31.31.1690000000000000000.0",
	}
	raw := map[string]any{
		"type": "new_message",
		"room": room,
		"payload": map[string]any{
			"type":    "new_message",
			"chat_id": room,
			"content": strings.Repeat("a", maxBroadcastBytes),
		},
	}

	cancelledCtx, cancel := context.WithCancel(t.Context())
	cancel()

	maxSequence := uint64(0)
	delivered := client.deliverValidOfflineMessage(
		cancelledCtx, room, natsMsg, raw, h.streamChat, sequence, &maxSequence,
	)

	assert.False(t, delivered)
	assert.Zero(t, maxSequence)
	assert.Zero(t, acks)
	assert.Zero(t, terms)
	assert.Equal(t, 1, naks)
}

func TestPersonalizeRoomBroadcast_ExactBoundaryAndImmutableCallerMessage(t *testing.T) {
	oldNow := resumeTokenNowFunc
	t.Cleanup(func() { resumeTokenNowFunc = oldNow })
	fixedNow := time.Date(2026, time.December, 1, 12, 0, 0, 0, time.UTC)
	resumeTokenNowFunc = func() time.Time { return fixedNow }

	const (
		room     = "room-personalize-boundary"
		userID   = "00000000-0000-4000-8000-000000000013"
		sequence = uint64(42)
	)

	build := func(t *testing.T, h *Hub, targetPersonalizedLen int) (*Message, []byte, string) {
		t.Helper()
		token, err := h.issueResumeToken(userID, room, h.streamChat, sequence)
		require.NoError(t, err)
		makeMsg := func(contentLen int) (*Message, []byte) {
			payload, marshalErr := json.Marshal(map[string]string{
				"type":    "new_message",
				"chat_id": room,
				"content": strings.Repeat("a", contentLen),
			})
			require.NoError(t, marshalErr)
			msg := &Message{
				Type:                  "new_message",
				Room:                  room,
				Payload:               payload,
				MessageReplayMetadata: &MessageReplayMetadata{Seq: sequence, Stream: h.streamChat},
			}
			raw, msgErr := json.Marshal(msg)
			require.NoError(t, msgErr)
			return msg, raw
		}
		_, baseRaw := makeMsg(0)
		basePersonalized, err := spliceResumeToken(baseRaw, token)
		require.NoError(t, err)
		padding := targetPersonalizedLen - len(basePersonalized)
		require.GreaterOrEqual(t, padding, 0)
		msg, raw := makeMsg(padding)
		checkPersonalized, err := spliceResumeToken(raw, token)
		require.NoError(t, err)
		require.Len(t, checkPersonalized, targetPersonalizedLen)
		return msg, raw, token
	}

	t.Run("exact limit keeps original message", func(t *testing.T) {
		h := setupTestHub()
		enableContractReplay(t, h)
		t.Cleanup(h.Stop)

		client := &Client{Hub: h, UserID: userID}
		msg, raw, token := build(t, h, maxBroadcastBytes)

		personalized, err := client.personalizeRoomBroadcast(msg, raw)
		require.NoError(t, err)
		assert.Len(t, personalized, maxBroadcastBytes)

		var frame map[string]any
		require.NoError(t, json.Unmarshal(personalized, &frame))
		assert.Equal(t, "new_message", frame["type"])
		assert.Equal(t, token, frame["resume_token"])
		payload, ok := frame["payload"].(map[string]any)
		require.True(t, ok)
		assert.Equal(t, "new_message", payload["type"])
	})

	t.Run("one byte over limit emits checkpoint without mutating caller message", func(t *testing.T) {
		h := setupTestHub()
		enableContractReplay(t, h)
		t.Cleanup(h.Stop)

		client := &Client{Hub: h, UserID: userID}
		msg, raw, token := build(t, h, maxBroadcastBytes+1)
		msg.marshaledData = append([]byte(nil), raw...)
		origPayload := append([]byte(nil), msg.Payload...)
		origMarshaled := append([]byte(nil), msg.marshaledData...)

		personalized, err := client.personalizeRoomBroadcast(msg, raw)
		require.NoError(t, err)
		assert.LessOrEqual(t, len(personalized), maxBroadcastBytes)

		var frame map[string]any
		require.NoError(t, json.Unmarshal(personalized, &frame))
		assert.Equal(t, room, frame["room"])
		assert.Equal(t, float64(sequence), frame["seq"])
		assert.Equal(t, token, frame["resume_token"])
		payloadBytes, marshalErr := json.Marshal(frame["payload"])
		require.NoError(t, marshalErr)
		assert.JSONEq(t, `{"type":"replay_checkpoint","chat_id":"room-personalize-boundary","refresh_required":true}`, string(payloadBytes))

		assert.Equal(t, origPayload, []byte(msg.Payload))
		assert.Equal(t, origMarshaled, msg.marshaledData)
	})
}

func TestPersonalizeRoomBroadcast_CheckpointMarshalFailureExactError(t *testing.T) {
	oldMarshal := hubJSONMarshalFunc
	t.Cleanup(func() { hubJSONMarshalFunc = oldMarshal })

	h := setupTestHub()
	enableContractReplay(t, h)
	t.Cleanup(h.Stop)

	const (
		room     = "room-personalize-marshal-err"
		userID   = "00000000-0000-4000-8000-000000000014"
		sequence = uint64(43)
	)
	client := &Client{Hub: h, UserID: userID}
	payload, err := json.Marshal(map[string]string{
		"type":    "new_message",
		"chat_id": room,
		"content": strings.Repeat("a", maxBroadcastBytes),
	})
	require.NoError(t, err)
	msg := &Message{
		Type:                  "new_message",
		Room:                  room,
		Payload:               payload,
		MessageReplayMetadata: &MessageReplayMetadata{Seq: sequence, Stream: h.streamChat},
	}
	raw, err := json.Marshal(msg)
	require.NoError(t, err)

	hubJSONMarshalFunc = func(value any) ([]byte, error) {
		if claims, ok := value.(resumeTokenClaims); ok {
			return json.Marshal(claims)
		}
		return nil, errors.New("synthetic checkpoint failure")
	}

	personalized, err := client.personalizeRoomBroadcast(msg, raw)
	assert.Nil(t, personalized)
	require.EqualError(t, err, "replace oversized room broadcast: checkpoint marshal failed")
}

func TestWritePing_NilHubAndFailedWritePresenceRules(t *testing.T) {
	t.Run("nil hub succeeds without panic", func(t *testing.T) {
		client := &Client{
			UserID: "user-nil-hub",
			Conn:   &recordingSession{},
			ctx:    t.Context(),
		}
		assert.True(t, client.writePing())
	})

	t.Run("failed ping write does not mark presence", func(t *testing.T) {
		baseline := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(baseline) })

		mr := miniredis.RunT(t)
		rdb := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { assert.NoError(t, rdb.Close()) })

		h := setupTestHub()
		h.presence = newPresenceTracker(rdb, nil, h.Logger, h.connectedUsers)
		t.Cleanup(h.Stop)

		client := newStalledTestClient(t, h, "ping-fail-client", "user-ping-fail", 1, &failingPingSession{recordingSession: &recordingSession{}})
		h.handleRegister(t.Context(), client)
		h.presence.flush(t.Context())
		mr.Del(presenceUserKeyPrefix + client.UserID)
		require.False(t, mr.Exists(presenceUserKeyPrefix+client.UserID))

		assert.False(t, client.writePing())
		h.presence.flush(t.Context())
		assert.False(t, mr.Exists(presenceUserKeyPrefix+client.UserID))
	})
}

func TestClient_WriteQueuedCloseSendsEmptyFrameWhenNotReserved(t *testing.T) {
	sess := &closePayloadSpySession{recordingSession: &recordingSession{}}
	client := &Client{
		ID:     "plain-close",
		UserID: "user-plain-close",
		Conn:   sess,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		ctx:    t.Context(),
	}

	err := client.writeQueuedClose()
	assert.ErrorIs(t, err, io.EOF)
	closeWrites, payload := sess.snapshot()
	assert.Equal(t, 1, closeWrites)
	assert.Empty(t, payload)
}
