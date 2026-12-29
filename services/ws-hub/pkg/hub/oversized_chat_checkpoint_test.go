package hub

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newOversizedChatTestClient(t *testing.T, h *Hub, id, userID, room string) *Client {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	client := &Client{
		ID:     id,
		UserID: userID,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 4),
		Hub:    h,
		Conn:   &recordingSession{},
		ctx:    ctx,
		cancel: cancel,
	}
	h.handleRegister(ctx, client)
	client.JoinRoom(room)
	require.True(t, h.isRoomMember(room, client))
	return client
}

func newOversizedLiveChatMessage(t *testing.T, room, allowedUserID string) (*nats.Msg, *Message) {
	t.Helper()
	payload, err := json.Marshal(map[string]string{
		"type":    "new_message",
		"chat_id": room,
		"content": strings.Repeat("ж", 31000),
	})
	require.NoError(t, err)
	wsMsg := &Message{
		Type:                  "new_message",
		Room:                  room,
		Payload:               payload,
		audienceUserIDs:       map[string]struct{}{allowedUserID: {}},
		audiencePresent:       true,
		MessageReplayMetadata: &MessageReplayMetadata{Seq: 42, Stream: "CHAT_EVENTS"},
	}
	natsMsg := &nats.Msg{
		Subject: "chat." + room,
		Reply:   "$JS.ACK.CHAT_EVENTS.ws-hub-chat.1.42.42.1700000000000000000.0",
	}
	return natsMsg, wsMsg
}

func assertClientConnectedInRoom(t *testing.T, h *Hub, room string, client *Client) {
	t.Helper()
	assert.NoError(t, client.ctx.Err())
	assert.False(t, client.sessionRevoked.Load())
	h.mu.RLock()
	_, inClients := h.Clients[client.ID]
	_, inRoom := h.Rooms[room][client]
	h.mu.RUnlock()
	assert.True(t, inClients)
	assert.True(t, inRoom)
}

func assertClientDisconnectedFromRoom(t *testing.T, h *Hub, room string, client *Client) {
	t.Helper()
	assert.Error(t, client.ctx.Err())
	require.Eventually(t, func() bool {
		h.mu.RLock()
		_, inClients := h.Clients[client.ID]
		_, inRoom := h.Rooms[room][client]
		h.mu.RUnlock()
		return client.sessionRevoked.Load() && !inClients && !inRoom
	}, time.Second, time.Millisecond, "client must be revoked and removed from room")
}

func TestEnqueueChatDelivery_OversizedSequencedMessageSendsCheckpointWithoutDisconnect(t *testing.T) {
	oldAck, oldTerm := jetStreamAckFunc, jetStreamTermFunc
	t.Cleanup(func() { jetStreamAckFunc, jetStreamTermFunc = oldAck, oldTerm })
	var acks, terms int
	jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
	jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }

	h := setupTestHub()
	enableSecureReplayForTest(h)
	t.Cleanup(h.Stop)

	const room = "room-oversized-live"
	allowedUserID := audienceFixtureID(1)
	excludedUserID := audienceFixtureID(2)
	allowed := newOversizedChatTestClient(t, h, "allowed-client", allowedUserID, room)
	excluded := newOversizedChatTestClient(t, h, "excluded-client", excludedUserID, room)

	natsMsg, wsMsg := newOversizedLiveChatMessage(t, room, allowedUserID)
	rawBefore, err := json.Marshal(wsMsg)
	require.NoError(t, err)
	require.Greater(t, len(rawBefore), maxBroadcastBytes)

	beforeDrops := testutil.ToFloat64(BroadcastDropsTotal)
	h.enqueueChatDeliveryFor(t.Context(), natsMsg, wsMsg, "", true, nil)

	assert.Equal(t, 1, acks)
	assert.Equal(t, 0, terms)
	assert.Equal(t, beforeDrops, testutil.ToFloat64(BroadcastDropsTotal))
	assertClientConnectedInRoom(t, h, room, allowed)
	assertClientConnectedInRoom(t, h, room, excluded)

	require.Len(t, h.Broadcast, 1)
	queued := <-h.Broadcast
	assert.Equal(t, room, queued.Room)
	assert.True(t, queued.audiencePresent)
	assert.Equal(t, map[string]struct{}{allowedUserID: {}}, queued.audienceUserIDs)
	require.NotNil(t, queued.MessageReplayMetadata)
	assert.Equal(t, uint64(42), queued.Seq)
	assert.Equal(t, "CHAT_EVENTS", queued.Stream)
	assert.JSONEq(t, `{"type":"replay_checkpoint","chat_id":"room-oversized-live","refresh_required":true}`, string(queued.Payload))

	h.broadcastMessage(t.Context(), queued)

	assert.Equal(t, beforeDrops, testutil.ToFloat64(BroadcastDropsTotal))
	assertClientConnectedInRoom(t, h, room, allowed)
	assertClientConnectedInRoom(t, h, room, excluded)

	select {
	case raw := <-allowed.Send:
		assert.LessOrEqual(t, len(raw), maxBroadcastBytes)
		var frame map[string]any
		require.NoError(t, json.Unmarshal(raw, &frame))
		assert.Equal(t, room, frame["room"])
		assert.Equal(t, float64(42), frame["seq"])
		token, ok := frame["resume_token"].(string)
		require.True(t, ok)
		require.NotEmpty(t, token)
		verifiedSeq, verifyErr := h.verifyResumeToken(token, allowedUserID, room)
		require.NoError(t, verifyErr)
		assert.Equal(t, uint64(42), verifiedSeq)
		payloadBytes, marshalErr := json.Marshal(frame["payload"])
		require.NoError(t, marshalErr)
		assert.JSONEq(t, `{"type":"replay_checkpoint","chat_id":"room-oversized-live","refresh_required":true}`, string(payloadBytes))
	default:
		t.Fatal("allowed recipient did not receive the replay checkpoint frame")
	}

	select {
	case raw := <-excluded.Send:
		t.Fatalf("non-audience recipient must not receive the frame, got %d bytes", len(raw))
	default:
	}
}

func TestEnqueueChatDelivery_OversizedCheckpointMarshalFailureRejectsRoom(t *testing.T) {
	oldAck, oldTerm, oldMarshal := jetStreamAckFunc, jetStreamTermFunc, hubJSONMarshalFunc
	t.Cleanup(func() {
		jetStreamAckFunc, jetStreamTermFunc, hubJSONMarshalFunc = oldAck, oldTerm, oldMarshal
	})
	var acks, terms, marshalCalls int
	jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
	jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }
	hubJSONMarshalFunc = func(value any) ([]byte, error) {
		marshalCalls++
		if marshalCalls == 2 {
			return nil, errors.New("synthetic checkpoint marshal failure")
		}
		return json.Marshal(value)
	}

	h := setupTestHub()
	enableSecureReplayForTest(h)
	t.Cleanup(h.Stop)

	const room = "room-oversized-marshal-fail"
	userID := audienceFixtureID(3)
	client := newOversizedChatTestClient(t, h, "room-client", userID, room)
	natsMsg, wsMsg := newOversizedLiveChatMessage(t, room, userID)

	beforeDrops := testutil.ToFloat64(BroadcastDropsTotal)
	h.enqueueChatDeliveryFor(t.Context(), natsMsg, wsMsg, "", true, nil)

	assert.Equal(t, 2, marshalCalls)
	assert.Equal(t, 0, acks)
	assert.Equal(t, 1, terms)
	assert.Empty(t, h.Broadcast)
	assert.Equal(t, beforeDrops+1, testutil.ToFloat64(BroadcastDropsTotal))
	assertClientDisconnectedFromRoom(t, h, room, client)
}

func TestEnqueueChatDelivery_InitialMarshalFailureRejectsRoom(t *testing.T) {
	oldAck, oldTerm, oldMarshal := jetStreamAckFunc, jetStreamTermFunc, hubJSONMarshalFunc
	t.Cleanup(func() {
		jetStreamAckFunc, jetStreamTermFunc, hubJSONMarshalFunc = oldAck, oldTerm, oldMarshal
	})
	var acks, terms, marshalCalls int
	jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
	jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }
	hubJSONMarshalFunc = func(any) ([]byte, error) {
		marshalCalls++
		return nil, errors.New("synthetic initial marshal failure")
	}

	h := setupTestHub()
	enableSecureReplayForTest(h)
	t.Cleanup(h.Stop)

	const room = "room-initial-marshal-fail"
	userID := audienceFixtureID(4)
	client := newOversizedChatTestClient(t, h, "room-client", userID, room)
	natsMsg, wsMsg := newOversizedLiveChatMessage(t, room, userID)

	beforeDrops := testutil.ToFloat64(BroadcastDropsTotal)
	h.enqueueChatDeliveryFor(t.Context(), natsMsg, wsMsg, "", true, nil)

	assert.Equal(t, 1, marshalCalls)
	assert.Equal(t, 0, acks)
	assert.Equal(t, 1, terms)
	assert.Empty(t, h.Broadcast)
	assert.Equal(t, beforeDrops+1, testutil.ToFloat64(BroadcastDropsTotal))
	assertClientDisconnectedFromRoom(t, h, room, client)
}

func TestDeliverValidOfflineMessage_OversizedFrameSendsReplayCheckpoint(t *testing.T) {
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
	enableSecureReplayForTest(h)
	t.Cleanup(h.Stop)

	const (
		room     = "room-oversized-replay"
		sequence = uint64(19)
	)
	client := &Client{
		ID:     "replay-client",
		UserID: audienceFixtureID(5),
		Hub:    h,
		Send:   make(chan []byte, 1),
	}
	natsMsg := &nats.Msg{
		Subject: "chat." + room,
		Reply:   "$JS.ACK.CHAT_EVENTS.offline-replay.1.19.19.1690000000000000000.0",
	}
	raw := map[string]any{
		"type": "new_message",
		"room": room,
		"payload": map[string]any{
			"type":    "new_message",
			"chat_id": room,
			"content": strings.Repeat("ж", 31000),
		},
	}
	rawBytes, err := json.Marshal(raw)
	require.NoError(t, err)
	require.Greater(t, len(rawBytes), maxBroadcastBytes)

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
	assert.Equal(t, beforeReplayed, testutil.ToFloat64(JetStreamReplayedTotal))

	select {
	case data := <-client.Send:
		assert.LessOrEqual(t, len(data), maxBroadcastBytes)
		var frame map[string]any
		require.NoError(t, json.Unmarshal(data, &frame))
		assert.Equal(t, "replay_checkpoint", frame["type"])
		assert.Equal(t, room, frame["room"])
		assert.Equal(t, float64(sequence), frame["seq"])
		assert.Equal(t, true, frame["replayed"])
		token, ok := frame["resume_token"].(string)
		require.True(t, ok)
		require.NotEmpty(t, token)
		verifiedSeq, verifyErr := h.verifyResumeToken(token, client.UserID, room)
		require.NoError(t, verifyErr)
		assert.Equal(t, sequence, verifiedSeq)
		payloadBytes, marshalErr := json.Marshal(frame["payload"])
		require.NoError(t, marshalErr)
		assert.JSONEq(t, `{"type":"replay_checkpoint","chat_id":"room-oversized-replay","refresh_required":true}`, string(payloadBytes))
	default:
		t.Fatal("oversized replay message did not emit a replay checkpoint")
	}
}

func newBoundaryLiveChatMessage(t *testing.T, room, allowedUserID string, targetLen int) (*nats.Msg, *Message, []byte) {
	t.Helper()
	build := func(contentLen int) *Message {
		payload, err := json.Marshal(map[string]string{
			"type":    "new_message",
			"chat_id": room,
			"content": strings.Repeat("a", contentLen),
		})
		require.NoError(t, err)
		return &Message{
			Type:                  "new_message",
			Room:                  room,
			Payload:               payload,
			audienceUserIDs:       map[string]struct{}{allowedUserID: {}},
			audiencePresent:       true,
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 42, Stream: "CHAT_EVENTS"},
		}
	}
	baseRaw, err := json.Marshal(build(0))
	require.NoError(t, err)
	padding := targetLen - len(baseRaw)
	require.GreaterOrEqual(t, padding, 0)
	wsMsg := build(padding)
	raw, err := json.Marshal(wsMsg)
	require.NoError(t, err)
	require.Len(t, raw, targetLen)
	natsMsg := &nats.Msg{
		Subject: "chat." + room,
		Reply:   "$JS.ACK.CHAT_EVENTS.ws-hub-chat.1.42.42.1700000000000000000.0",
	}
	return natsMsg, wsMsg, raw
}

func TestBroadcastMessage_PostPersonalizationOversizedFrameSendsCheckpoint(t *testing.T) {
	oldAck, oldTerm := jetStreamAckFunc, jetStreamTermFunc
	t.Cleanup(func() { jetStreamAckFunc, jetStreamTermFunc = oldAck, oldTerm })
	var acks, terms int
	jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
	jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }

	h := setupTestHub()
	enableSecureReplayForTest(h)
	t.Cleanup(h.Stop)

	const room = "room-boundary-live"
	allowedUserID := audienceFixtureID(6)
	allowed := newOversizedChatTestClient(t, h, "boundary-allowed-client", allowedUserID, room)
	natsMsg, wsMsg, _ := newBoundaryLiveChatMessage(t, room, allowedUserID, maxBroadcastBytes-10)

	h.enqueueChatDeliveryFor(t.Context(), natsMsg, wsMsg, "", true, nil)

	assert.Equal(t, 1, acks)
	assert.Equal(t, 0, terms)
	require.Len(t, h.Broadcast, 1)
	queued := <-h.Broadcast

	h.broadcastMessage(t.Context(), queued)

	assertClientConnectedInRoom(t, h, room, allowed)
	select {
	case raw := <-allowed.Send:
		assert.LessOrEqual(t, len(raw), maxBroadcastBytes)
		var frame map[string]any
		require.NoError(t, json.Unmarshal(raw, &frame))
		assert.Equal(t, room, frame["room"])
		assert.Equal(t, float64(42), frame["seq"])
		token, ok := frame["resume_token"].(string)
		require.True(t, ok)
		require.NotEmpty(t, token)
		verifiedSeq, verifyErr := h.verifyResumeToken(token, allowedUserID, room)
		require.NoError(t, verifyErr)
		assert.Equal(t, uint64(42), verifiedSeq)
		payloadBytes, marshalErr := json.Marshal(frame["payload"])
		require.NoError(t, marshalErr)
		assert.JSONEq(t, `{"type":"replay_checkpoint","chat_id":"room-boundary-live","refresh_required":true}`, string(payloadBytes))
	default:
		t.Fatal("allowed recipient did not receive the post-personalization replay checkpoint frame")
	}
}

func TestPersonalizeRoomBroadcast_CheckpointMarshalFailureTriggersReplayFatal(t *testing.T) {
	oldMarshal := hubJSONMarshalFunc
	t.Cleanup(func() { hubJSONMarshalFunc = oldMarshal })

	h := setupTestHub()
	enableSecureReplayForTest(h)
	t.Cleanup(h.Stop)

	const room = "room-boundary-marshal-fail"
	userID := audienceFixtureID(7)
	client := newOversizedChatTestClient(t, h, "boundary-marshal-client", userID, room)
	_, wsMsg, raw := newBoundaryLiveChatMessage(t, room, userID, maxBroadcastBytes-10)

	var marshalCalls int
	hubJSONMarshalFunc = func(any) ([]byte, error) {
		marshalCalls++
		return nil, errors.New("synthetic checkpoint marshal failure")
	}

	result := client.enqueueRoomBroadcast(wsMsg, raw)

	assert.Equal(t, roomEnqueueReplayFatal, result)
	assert.Positive(t, marshalCalls)
	assert.Empty(t, client.Send)
}
