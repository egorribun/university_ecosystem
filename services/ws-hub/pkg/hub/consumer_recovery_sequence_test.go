package hub

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// chatStreamRecorder simulates JetStream stream metadata and consumer creation
// so tests can inspect the exact wire options sent by nats.go.
type chatStreamRecorder struct {
	mu      sync.Mutex
	created time.Time
	state   nats.StreamState
	creates []map[string]any
	nextID  atomic.Int64
}

func newChatStreamRecorder(created time.Time, state nats.StreamState) *chatStreamRecorder {
	return &chatStreamRecorder{
		created: created,
		state:   state,
	}
}

func (r *chatStreamRecorder) setStreamInfo(created time.Time, state nats.StreamState) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.created = created
	r.state = state
}

func (r *chatStreamRecorder) resetCreates() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.creates = nil
}

func (r *chatStreamRecorder) consumerForFilter(t *testing.T, filter string) map[string]any {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, cfg := range r.creates {
		if consumerFilter(cfg) == filter {
			return cfg
		}
	}
	require.Failf(t, "consumer not created", "no consumer create request recorded for %s", filter)
	return nil
}

func (r *chatStreamRecorder) respond(subject string, payload []byte) []byte {
	switch {
	case subject == "$JS.API.STREAM.INFO.CHAT_EVENTS":
		return r.streamInfoResponse("CHAT_EVENTS", "chat.*")
	case subject == "$JS.API.STREAM.NAMES":
		return streamNamesResponse(payload)
	case strings.HasPrefix(subject, "$JS.API.CONSUMER.CREATE."):
		return r.consumerCreateResponse(subject, payload)
	case strings.HasPrefix(subject, "$JS.API.CONSUMER.DELETE."):
		return []byte(`{"type":"io.nats.jetstream.api.v1.consumer_delete_response","success":true}`)
	default:
		return []byte(`{"type":"io.nats.jetstream.api.v1.consumer_create_response","error":{"code":404,"err_code":10059,"description":"unexpected JetStream request"}}`)
	}
}

func (r *chatStreamRecorder) streamInfoResponse(streamName, subject string) []byte {
	r.mu.Lock()
	created := r.created
	state := r.state
	r.mu.Unlock()
	data, err := json.Marshal(struct {
		Type    string            `json:"type"`
		Config  nats.StreamConfig `json:"config"`
		Created time.Time         `json:"created"`
		State   nats.StreamState  `json:"state"`
	}{
		Type:    "io.nats.jetstream.api.v1.stream_info_response",
		Config:  nats.StreamConfig{Name: streamName, Subjects: []string{subject}},
		Created: created,
		State:   state,
	})
	if err != nil {
		panic(err)
	}
	return data
}

func streamNamesResponse(payload []byte) []byte {
	var req struct {
		Subject string `json:"subject"`
	}
	if err := json.Unmarshal(payload, &req); err != nil {
		panic(err)
	}
	stream := "CACHE_INVALIDATIONS"
	if req.Subject == "chat.*" {
		stream = "CHAT_EVENTS"
	}
	data, err := json.Marshal(map[string]any{
		"type":    "io.nats.jetstream.api.v1.stream_names_response",
		"total":   1,
		"offset":  0,
		"limit":   1024,
		"streams": []string{stream},
	})
	if err != nil {
		panic(err)
	}
	return data
}

func (r *chatStreamRecorder) consumerCreateResponse(subject string, payload []byte) []byte {
	rest := strings.TrimPrefix(subject, "$JS.API.CONSUMER.CREATE.")
	streamName, _, _ := strings.Cut(rest, ".")
	var req struct {
		Config map[string]any `json:"config"`
	}
	if err := json.Unmarshal(payload, &req); err != nil {
		panic(err)
	}
	r.mu.Lock()
	r.creates = append(r.creates, req.Config)
	created := r.created
	r.mu.Unlock()
	data, err := json.Marshal(map[string]any{
		"type":        "io.nats.jetstream.api.v1.consumer_create_response",
		"stream_name": streamName,
		"name":        fmt.Sprintf("ephemeral-%d", r.nextID.Add(1)),
		"created":     created.UTC().Format(time.RFC3339Nano),
		"config":      req.Config,
	})
	if err != nil {
		panic(err)
	}
	return data
}

func newWireChatRecoveryHub(t *testing.T, created time.Time, initialState nats.StreamState) (*Hub, *chatStreamRecorder, context.Context) {
	t.Helper()
	recorder := newChatStreamRecorder(created, initialState)
	server := newMockNatsServer(t)
	server.jetStreamResponder = recorder.respond
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	js, err := nc.JetStream()
	require.NoError(t, err)

	h := setupTestHub()
	h.Nats = nc
	h.js = js
	h.enableJetStream = true
	enableSecureReplayForTest(h)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	require.NoError(t, h.subscribeChat(ctx))
	recorder.resetCreates()
	return h, recorder, ctx
}

func attachTestClient(t *testing.T, h *Hub, ctx context.Context, id, userID string) (*Client, *websocket.Conn) {
	t.Helper()
	serverConn, peerConn := newConnPair(t)
	client := newClientOn(h, serverConn, id, userID)
	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	h.mu.RUnlock()
	if !registered {
		h.handleRegister(ctx, client)
	}
	return client, peerConn
}

func jetStreamChatMsg(seq uint64, subject string, data []byte, msgID string) *nats.Msg {
	msg := &nats.Msg{
		Subject: subject,
		Reply:   fmt.Sprintf("$JS.ACK.CHAT_EVENTS.consumer.1.%d.1.1700000000000000000.0", seq),
		Data:    data,
		Sub:     &nats.Subscription{},
	}
	if msgID != "" {
		msg.Header = nats.Header{"Nats-Msg-Id": []string{msgID}}
	}
	return msg
}

func stubJetStreamCallbacks(t *testing.T) (acks, naks, terms *atomic.Int32) {
	t.Helper()
	oldAck, oldNak, oldTerm := jetStreamAckFunc, jetStreamNakFunc, jetStreamTermFunc
	t.Cleanup(func() {
		jetStreamAckFunc = oldAck
		jetStreamNakFunc = oldNak
		jetStreamTermFunc = oldTerm
	})
	acks, naks, terms = &atomic.Int32{}, &atomic.Int32{}, &atomic.Int32{}
	jetStreamAckFunc = func(*nats.Msg) error {
		acks.Add(1)
		return nil
	}
	jetStreamNakFunc = func(*nats.Msg, time.Duration) error {
		naks.Add(1)
		return nil
	}
	jetStreamTermFunc = func(*nats.Msg) error {
		terms.Add(1)
		return nil
	}
	return acks, naks, terms
}

func stubInstantRecoveryDelay(t *testing.T) {
	t.Helper()
	oldDelay := recoveryDisconnectDelayFunc
	t.Cleanup(func() { recoveryDisconnectDelayFunc = oldDelay })
	recoveryDisconnectDelayFunc = func(context.Context, time.Duration) bool { return true }
}

func assertPeerClosedWithTryAgainLater(t *testing.T, peerConn *websocket.Conn) {
	t.Helper()
	require.NoError(t, peerConn.SetReadDeadline(time.Now().Add(time.Second)))
	_, _, err := peerConn.ReadMessage()
	var closeErr *websocket.CloseError
	require.ErrorAs(t, err, &closeErr)
	if closeErr == nil {
		t.Fatal("expected websocket close error")
	}
	assert.Equal(t, websocket.CloseTryAgainLater, closeErr.Code)
	assert.Equal(t, recoveryDisconnectReason, closeErr.Text)
}

func TestResubscribeChatResumesFromLastSeqPlusOne(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)

	t.Run("startup seeds last stream sequence and keeps client open", func(t *testing.T) {
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		client, _ := attachTestClient(t, h, ctx, "client-open", "user-1")
		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     5,
			FirstSeq: 11,
			LastSeq:  15,
		})

		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(11), chatCfg["opt_start_seq"])
		h.mu.RLock()
		_, stillConnected := h.Clients[client.ID]
		h.mu.RUnlock()
		assert.True(t, stillConnected, "client stays connected when recovery resumes without a gap")
	})

	t.Run("acked live chat delivery advances recovery sequence", func(t *testing.T) {
		acks, naks, terms := stubJetStreamCallbacks(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		msg := jetStreamChatMsg(42, "chat.room-1", []byte(`{"type":"new_message","room":"room-1","payload":{"chat_id":"room-1"}}`), "msg-42")
		wsMsg := &Message{
			Type:                  "new_message",
			Room:                  "room-1",
			Payload:               []byte(`{"type":"replay_checkpoint","chat_id":"room-1"}`),
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 42, Stream: "CHAT_EVENTS"},
		}
		h.enqueueChatDeliveryFor(ctx, msg, wsMsg, "msg-42", true, nil)
		require.Equal(t, int32(1), acks.Load())
		require.Zero(t, naks.Load())
		require.Zero(t, terms.Load())

		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     5,
			FirstSeq: 40,
			LastSeq:  44,
		})
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(43), chatCfg["opt_start_seq"])
	})

	t.Run("duplicate ack advances recovery sequence", func(t *testing.T) {
		acks, _, _ := stubJetStreamCallbacks(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		h.dedupCache.Add("dup-50", time.Now())
		msg := jetStreamChatMsg(50, "chat.room-1", []byte(`{"type":"new_message","room":"room-1","payload":{}}`), "dup-50")
		h.processChatDeliveryFor(ctx, msg, true, nil)
		require.Equal(t, int32(1), acks.Load())

		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     5,
			FirstSeq: 48,
			LastSeq:  52,
		})
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(51), chatCfg["opt_start_seq"])
	})

	t.Run("malformed json ack advances recovery sequence", func(t *testing.T) {
		acks, _, _ := stubJetStreamCallbacks(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		msg := jetStreamChatMsg(50, "chat.room-1", []byte(`{not-json`), "")
		h.processChatDeliveryFor(ctx, msg, true, nil)
		require.Equal(t, int32(1), acks.Load())

		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     5,
			FirstSeq: 48,
			LastSeq:  52,
		})
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(51), chatCfg["opt_start_seq"])
	})

	t.Run("binding mismatch term advances recovery sequence", func(t *testing.T) {
		_, naks, terms := stubJetStreamCallbacks(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		msg := jetStreamChatMsg(50, "chat.room-1", []byte(`{"type":"new_message","room":"other-room","payload":{}}`), "")
		h.processChatDeliveryFor(ctx, msg, true, nil)
		require.Equal(t, int32(1), terms.Load())
		require.Zero(t, naks.Load())

		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     5,
			FirstSeq: 48,
			LastSeq:  52,
		})
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(51), chatCfg["opt_start_seq"])
	})

	t.Run("failed term that falls back to nak does not advance recovery sequence", func(t *testing.T) {
		acks, naks, _ := stubJetStreamCallbacks(t)
		jetStreamTermFunc = func(*nats.Msg) error { return errors.New("term unavailable") }
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		msg := jetStreamChatMsg(55, "chat.room-1", []byte(`{"type":"new_message","room":"other-room","payload":{}}`), "")
		h.processChatDeliveryFor(ctx, msg, true, nil)
		require.Equal(t, int32(1), naks.Load())

		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     50,
			FirstSeq: 11,
			LastSeq:  60,
		})
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(11), chatCfg["opt_start_seq"])

		msg60 := jetStreamChatMsg(60, "chat.room-1", []byte(`{"type":"new_message","room":"room-1","payload":{}}`), "msg-60")
		h.processChatDeliveryFor(ctx, msg60, true, nil)
		require.Equal(t, int32(1), acks.Load())

		recorder.resetCreates()
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg = recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(55), chatCfg["opt_start_seq"])
	})

	t.Run("nak from full broadcast channel does not advance recovery sequence", func(t *testing.T) {
		acks, naks, _ := stubJetStreamCallbacks(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		h.Broadcast = make(chan *Message, 1)
		h.Broadcast <- &Message{Type: "filler"}
		msg := jetStreamChatMsg(60, "chat.room-1", []byte(`{"type":"new_message","room":"room-1","payload":{}}`), "msg-60")
		wsMsg := &Message{
			Type:                  "new_message",
			Room:                  "room-1",
			Payload:               []byte(`{"type":"replay_checkpoint","chat_id":"room-1"}`),
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 60, Stream: "CHAT_EVENTS"},
		}
		h.enqueueChatDeliveryFor(ctx, msg, wsMsg, "msg-60", true, nil)
		require.Zero(t, acks.Load())
		require.Equal(t, int32(1), naks.Load())

		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     55,
			FirstSeq: 11,
			LastSeq:  65,
		})
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(11), chatCfg["opt_start_seq"])
	})

	t.Run("empty stream after delivering all messages resumes without disconnect", func(t *testing.T) {
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		client, _ := attachTestClient(t, h, ctx, "client-empty-after-drain", "user-1")
		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     0,
			FirstSeq: 11,
			LastSeq:  10,
		})

		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(11), chatCfg["opt_start_seq"])
		h.mu.RLock()
		_, stillConnected := h.Clients[client.ID]
		h.mu.RUnlock()
		assert.True(t, stillConnected)
	})

	t.Run("never-used empty stream starts at sequence 1 without disconnect", func(t *testing.T) {
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{})
		client, _ := attachTestClient(t, h, ctx, "client-fresh-stream", "user-1")

		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(1), chatCfg["opt_start_seq"])
		h.mu.RLock()
		_, stillConnected := h.Clients[client.ID]
		h.mu.RUnlock()
		assert.True(t, stillConnected)
	})

	t.Run("first messages published during outage replay from sequence 1", func(t *testing.T) {
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{})
		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     3,
			FirstSeq: 1,
			LastSeq:  3,
		})

		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(1), chatCfg["opt_start_seq"])
	})

	t.Run("core chat delivery does not advance last chat sequence", func(t *testing.T) {
		acks, _, _ := stubJetStreamCallbacks(t)
		h, _, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{})
		msg := jetStreamChatMsg(44, "chat.room-1", []byte(`{not-json`), "")
		h.processChatDeliveryFor(ctx, msg, false, nil)
		require.Equal(t, int32(1), acks.Load())
		assert.Zero(t, h.lastChatSeq.Load())
	})
}

func TestResubscribeChatFallsBackToDeliverNewAnd1013(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)

	t.Run("purged gap falls back to deliver new, advances last seq, and closes clients with 1013", func(t *testing.T) {
		stubInstantRecoveryDelay(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		_, peerConn := attachTestClient(t, h, ctx, "client-gap", "user-1")
		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     5,
			FirstSeq: 20,
			LastSeq:  24,
		})

		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "new", chatCfg["deliver_policy"])
		assert.NotContains(t, chatCfg, "opt_start_seq")
		assert.True(t, h.chatReplayAvailable.Load(), "same stream incarnation keeps resume replay enabled")
		assert.Equal(t, uint64(24), h.lastChatSeq.Load())
		assertPeerClosedWithTryAgainLater(t, peerConn)
		h.clientEvictionWG.Wait()

		recorder.resetCreates()
		stayClient, _ := attachTestClient(t, h, ctx, "client-after-gap", "user-2")
		require.NoError(t, h.resubscribeChat(ctx))
		secondCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", secondCfg["deliver_policy"])
		assert.Equal(t, float64(25), secondCfg["opt_start_seq"])
		h.mu.RLock()
		_, stillConnected := h.Clients[stayClient.ID]
		h.mu.RUnlock()
		assert.True(t, stillConnected, "the same purged gap must not trigger repeated disconnects")
	})

	t.Run("all missed messages purged falls back to deliver new and closes clients with 1013", func(t *testing.T) {
		stubInstantRecoveryDelay(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		_, peerConn := attachTestClient(t, h, ctx, "client-all-purged", "user-1")
		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     0,
			FirstSeq: 12,
			LastSeq:  12,
		})

		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "new", chatCfg["deliver_policy"])
		assert.NotContains(t, chatCfg, "opt_start_seq")
		assert.Equal(t, uint64(12), h.lastChatSeq.Load())
		assertPeerClosedWithTryAgainLater(t, peerConn)
		h.clientEvictionWG.Wait()
	})

	t.Run("empty stream at startup then purged during outage disconnects clients", func(t *testing.T) {
		stubInstantRecoveryDelay(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{})
		_, peerConn := attachTestClient(t, h, ctx, "client-start-empty-purged", "user-1")
		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     0,
			FirstSeq: 11,
			LastSeq:  10,
		})

		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "new", chatCfg["deliver_policy"])
		assert.NotContains(t, chatCfg, "opt_start_seq")
		assert.Equal(t, uint64(10), h.lastChatSeq.Load())
		assertPeerClosedWithTryAgainLater(t, peerConn)
		h.clientEvictionWG.Wait()
	})

	t.Run("recreated stream falls back to deliver new, disables replay, and closes clients with 1013", func(t *testing.T) {
		stubInstantRecoveryDelay(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		_, peerConn := attachTestClient(t, h, ctx, "client-recreated", "user-1")
		recorder.setStreamInfo(created.Add(time.Hour), nats.StreamState{
			Msgs:     2,
			FirstSeq: 1,
			LastSeq:  2,
		})

		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "new", chatCfg["deliver_policy"])
		assert.NotContains(t, chatCfg, "opt_start_seq")
		assert.False(t, h.chatReplayAvailable.Load(), "recreated stream disables resume replay")
		assertPeerClosedWithTryAgainLater(t, peerConn)
		h.clientEvictionWG.Wait()
	})
}

func TestRecordChatStreamSeqIsMonotonicAndIgnoresZero(t *testing.T) {
	h := setupTestHub()

	h.recordChatStreamSeq(0)
	assert.Zero(t, h.lastChatSeq.Load())
	h.recordChatStreamSeq(5)
	assert.Equal(t, uint64(5), h.lastChatSeq.Load())
	h.recordChatStreamSeq(3)
	assert.Equal(t, uint64(5), h.lastChatSeq.Load())
	h.recordChatStreamSeq(5)
	assert.Equal(t, uint64(5), h.lastChatSeq.Load())
	h.recordChatStreamSeq(9)
	assert.Equal(t, uint64(9), h.lastChatSeq.Load())
}

func TestRecordChatStreamSeqFromMsgHandlesNilAndNonJS(t *testing.T) {
	h := setupTestHub()

	h.recordChatStreamSeqFromMsgFor(nil, nil)
	h.recordChatStreamSeqFromMsgFor(&nats.Msg{Subject: "chat.room-1"}, nil)
	h.recordChatStreamSeqFromMsgFor(jetStreamChatMsg(0, "chat.room-1", nil, ""), nil)
	assert.Zero(t, h.lastChatSeq.Load())

	h.recordChatStreamSeqFromMsgFor(jetStreamChatMsg(7, "chat.room-1", nil, ""), nil)
	assert.Equal(t, uint64(7), h.lastChatSeq.Load())
}

func TestSubscribeJetStreamChatSeedsLastSeqWithoutRegressing(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	recorder := newChatStreamRecorder(created, nats.StreamState{
		Msgs:     42,
		FirstSeq: 1,
		LastSeq:  42,
	})
	server := newMockNatsServer(t)
	server.jetStreamResponder = recorder.respond
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)
	js, err := nc.JetStream()
	require.NoError(t, err)

	h := setupTestHub()
	h.Nats = nc
	h.js = js
	h.enableJetStream = true
	enableSecureReplayForTest(h)
	h.lastChatSeq.Store(99)
	h.pendingChatReconnect.Store(true)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	require.NoError(t, h.SubscribeToNATS(ctx))
	assert.False(t, h.pendingChatReconnect.Load(), "SubscribeToNATS resets stale pendingChatReconnect")
	assert.Equal(t, uint64(42), h.lastChatSeq.Load(), "SubscribeToNATS resets stale seq and seeds from stream metadata")
	assert.Equal(t, "new", recorder.consumerForFilter(t, "chat.*")["deliver_policy"])

	h.lastChatSeq.Store(50)
	chatSub, err := h.subscribeJetStreamChat(ctx)
	require.NoError(t, err)
	require.NoError(t, chatSub.Unsubscribe())
	assert.Equal(t, uint64(50), h.lastChatSeq.Load(), "startup seeding must not regress a concurrent higher sequence")
}

func TestProcessChatDeliveryPanicRecordsSeqOnlyOnTerm(t *testing.T) {
	ctx := context.Background()

	t.Run("term success advances chat sequence", func(t *testing.T) {
		_, naks, terms := stubJetStreamCallbacks(t)
		h := setupTestHub()
		h.handleNATSCallbackPanicFor(ctx, jetStreamChatMsg(77, "chat.room-1", nil, ""), "chat", nil)
		assert.Equal(t, int32(1), terms.Load())
		assert.Zero(t, naks.Load())
		assert.Equal(t, uint64(77), h.lastChatSeq.Load())
	})

	t.Run("term failure falling back to nak does not advance chat sequence", func(t *testing.T) {
		_, naks, _ := stubJetStreamCallbacks(t)
		jetStreamTermFunc = func(*nats.Msg) error { return errors.New("term unavailable") }
		h := setupTestHub()
		h.handleNATSCallbackPanicFor(ctx, jetStreamChatMsg(88, "chat.room-1", nil, ""), "chat", nil)
		assert.Equal(t, int32(1), naks.Load())
		assert.Zero(t, h.lastChatSeq.Load())
		assert.Zero(t, h.effectiveLastChatSeq())

		h.recordChatStreamSeq(90)
		assert.Equal(t, uint64(87), h.effectiveLastChatSeq())
	})

	t.Run("non-chat callback term does not advance chat sequence", func(t *testing.T) {
		_, naks, terms := stubJetStreamCallbacks(t)
		h := setupTestHub()
		h.handleNATSCallbackPanicFor(ctx, jetStreamChatMsg(99, "cache.invalidate", nil, ""), "cache.invalidate", nil)
		assert.Equal(t, int32(1), terms.Load())
		assert.Zero(t, naks.Load())
		assert.Zero(t, h.lastChatSeq.Load())
	})
}

func TestHandleChatDeliveryPanicRespectsChatSeqTracker(t *testing.T) {
	ctx := context.Background()
	oldUnmarshal := hubJSONUnmarshalFunc
	t.Cleanup(func() { hubJSONUnmarshalFunc = oldUnmarshal })
	var panicCalls atomic.Int32
	hubJSONUnmarshalFunc = func([]byte, any) error {
		panicCalls.Add(1)
		panic("decoder failure")
	}

	type termMode struct {
		name     string
		termFail bool
		wantNaks int32
	}
	modes := []termMode{
		{name: "term success", termFail: false, wantNaks: 0},
		{name: "term failure falls back to nak", termFail: true, wantNaks: 1},
	}

	invokePanic := func(t *testing.T, h *Hub, tracker *chatSeqTracker, seq uint64, mode termMode) {
		t.Helper()
		acks, naks, terms := stubJetStreamCallbacks(t)
		if mode.termFail {
			jetStreamTermFunc = func(*nats.Msg) error {
				terms.Add(1)
				return errors.New("term unavailable")
			}
		}
		before := panicCalls.Load()
		h.handleChatDeliveryFor(ctx, true, tracker)(jetStreamChatMsg(seq, "chat.room-1", []byte("{}"), ""))
		assert.Equal(t, before+1, panicCalls.Load())
		assert.Zero(t, acks.Load())
		assert.Equal(t, int32(1), terms.Load())
		assert.Equal(t, mode.wantNaks, naks.Load())
	}

	t.Run("stale previous generation", func(t *testing.T) {
		for _, mode := range modes {
			t.Run(mode.name, func(t *testing.T) {
				h := setupTestHub()
				h.lastChatSeq.Store(10)
				stale := h.newChatSeqTracker(false)
				current := h.newChatSeqTracker(false)
				h.activateChatSeqTracker(current)

				h.chatSeqMu.Lock()
				staleGen, activeGen := stale.gen, h.activeChatSubGen
				staleActive, staleAborted := stale.active, stale.aborted
				h.chatSeqMu.Unlock()
				require.Less(t, staleGen, activeGen)
				require.False(t, staleActive)
				require.False(t, staleAborted)

				invokePanic(t, h, stale, 105, mode)

				assert.Equal(t, uint64(10), h.lastChatSeq.Load())
				h.chatSeqMu.Lock()
				assert.Empty(t, h.pendingChatSeqs)
				assert.Zero(t, stale.maxSeq)
				assert.Empty(t, stale.pending)
				h.chatSeqMu.Unlock()
			})
		}
	})

	t.Run("active recovery window", func(t *testing.T) {
		for _, mode := range modes {
			t.Run(mode.name, func(t *testing.T) {
				h := setupTestHub()
				h.lastChatSeq.Store(10)
				tracker := h.newChatSeqTracker(true)
				h.chatSeqMu.Lock()
				h.activeChatSubGen = tracker.gen
				active, aborted := tracker.active, tracker.aborted
				trackerGen, activeGen := tracker.gen, h.activeChatSubGen
				h.chatSeqMu.Unlock()
				require.True(t, active)
				require.False(t, aborted)
				require.Equal(t, activeGen, trackerGen)

				invokePanic(t, h, tracker, 25, mode)

				assert.Equal(t, uint64(10), h.lastChatSeq.Load())
				h.chatSeqMu.Lock()
				assert.Empty(t, h.pendingChatSeqs)
				if mode.termFail {
					assert.Zero(t, tracker.maxSeq)
					assert.Equal(t, map[uint64]struct{}{25: {}}, tracker.pending)
				} else {
					assert.Equal(t, uint64(25), tracker.maxSeq)
					assert.Empty(t, tracker.pending)
				}
				h.chatSeqMu.Unlock()

				h.finishChatRecovery(tracker, 20, true)
				h.chatSeqMu.Lock()
				if mode.termFail {
					assert.Equal(t, map[uint64]struct{}{25: {}}, h.pendingChatSeqs)
				} else {
					assert.Empty(t, h.pendingChatSeqs)
				}
				h.chatSeqMu.Unlock()
				if mode.termFail {
					assert.Equal(t, uint64(20), h.lastChatSeq.Load())
				} else {
					assert.Equal(t, uint64(25), h.lastChatSeq.Load())
				}
			})
		}
	})

	t.Run("aborted replacement tracker", func(t *testing.T) {
		for _, mode := range modes {
			t.Run(mode.name, func(t *testing.T) {
				h := setupTestHub()
				h.lastChatSeq.Store(10)
				tracker := h.newChatSeqTracker(true)
				h.abortChatSeqTracker(tracker)

				h.chatSeqMu.Lock()
				aborted := tracker.aborted
				h.chatSeqMu.Unlock()
				require.True(t, aborted)

				invokePanic(t, h, tracker, 45, mode)

				assert.Equal(t, uint64(10), h.lastChatSeq.Load())
				h.chatSeqMu.Lock()
				assert.Empty(t, h.pendingChatSeqs)
				assert.Zero(t, tracker.maxSeq)
				assert.Empty(t, tracker.pending)
				h.chatSeqMu.Unlock()
			})
		}
	})
}

func TestScheduleRecoveryDisconnectsSortsDelaysAndHandlesEdges(t *testing.T) {
	t.Run("sorts random target delays ascending and dispatches in order", func(t *testing.T) {
		oldRand := readRecoveryRand
		oldDelay := recoveryDisconnectDelayFunc
		t.Cleanup(func() {
			readRecoveryRand = oldRand
			recoveryDisconnectDelayFunc = oldDelay
		})

		targets := []uint64{uint64(4 * time.Second), uint64(time.Second), uint64(3 * time.Second)}
		var randIdx atomic.Int32
		readRecoveryRand = func(p []byte) (int, error) {
			idx := int(randIdx.Add(1) - 1)
			binary.LittleEndian.PutUint64(p, targets[idx])
			return len(p), nil
		}

		h := setupTestHub()
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		c1, peer1 := attachTestClient(t, h, ctx, "c1", "u1")
		c2, peer2 := attachTestClient(t, h, ctx, "c2", "u2")
		c3, peer3 := attachTestClient(t, h, ctx, "c3", "u3")
		clients := []*Client{c1, c2, c3}

		var waits []time.Duration
		var scheduledCounts []int
		recoveryDisconnectDelayFunc = func(_ context.Context, d time.Duration) bool {
			waits = append(waits, d)
			scheduled := 0
			for _, client := range clients {
				if client.evictionScheduled.Load() {
					scheduled++
				}
			}
			scheduledCounts = append(scheduledCounts, scheduled)
			return true
		}

		h.scheduleRecoveryDisconnects(ctx)
		h.clientEvictionWG.Wait()

		assert.Equal(t, []time.Duration{time.Second, 2 * time.Second, time.Second}, waits)
		assert.Equal(t, []int{0, 1, 2}, scheduledCounts)
		assertPeerClosedWithTryAgainLater(t, peer1)
		assertPeerClosedWithTryAgainLater(t, peer2)
		assertPeerClosedWithTryAgainLater(t, peer3)
		h.mu.RLock()
		assert.Empty(t, h.Clients)
		h.mu.RUnlock()
	})

	t.Run("rand error returns zero and all 0xff bytes clamp within max jitter", func(t *testing.T) {
		oldRand := readRecoveryRand
		t.Cleanup(func() { readRecoveryRand = oldRand })

		readRecoveryRand = func([]byte) (int, error) { return 0, errors.New("entropy unavailable") }
		assert.Zero(t, recoveryJitterDelay())

		readRecoveryRand = func(p []byte) (int, error) {
			for i := range p {
				p[i] = 0xff
			}
			return len(p), nil
		}
		got := recoveryJitterDelay()
		assert.GreaterOrEqual(t, got, time.Duration(0))
		assert.LessOrEqual(t, got, recoveryDisconnectMaxJitter)
	})

	t.Run("empty client set skips delay func", func(t *testing.T) {
		oldDelay := recoveryDisconnectDelayFunc
		t.Cleanup(func() { recoveryDisconnectDelayFunc = oldDelay })
		called := false
		recoveryDisconnectDelayFunc = func(context.Context, time.Duration) bool {
			called = true
			return true
		}
		h := setupTestHub()
		h.scheduleRecoveryDisconnects(context.Background())
		h.clientEvictionWG.Wait()
		assert.False(t, called)
	})

	t.Run("context cancelled during wait stops remaining disconnects", func(t *testing.T) {
		oldDelay := recoveryDisconnectDelayFunc
		t.Cleanup(func() { recoveryDisconnectDelayFunc = oldDelay })
		h := setupTestHub()
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		c1, _ := attachTestClient(t, h, ctx, "c1", "u1")
		c2, _ := attachTestClient(t, h, ctx, "c2", "u2")
		recoveryDisconnectDelayFunc = func(context.Context, time.Duration) bool {
			cancel()
			return false
		}

		h.scheduleRecoveryDisconnects(ctx)
		h.clientEvictionWG.Wait()

		h.mu.RLock()
		defer h.mu.RUnlock()
		assert.Contains(t, h.Clients, c1.ID)
		assert.Contains(t, h.Clients, c2.ID)
	})

	t.Run("stopped before scheduling skips disconnects", func(t *testing.T) {
		h := setupTestHub()
		ctx := context.Background()
		c1, _ := attachTestClient(t, h, ctx, "c1", "u1")
		h.stopped.Store(true)

		h.scheduleRecoveryDisconnects(ctx)
		h.clientEvictionWG.Wait()

		h.mu.RLock()
		defer h.mu.RUnlock()
		assert.Contains(t, h.Clients, c1.ID)
	})

	t.Run("stopped during wait skips disconnect", func(t *testing.T) {
		oldDelay := recoveryDisconnectDelayFunc
		t.Cleanup(func() { recoveryDisconnectDelayFunc = oldDelay })
		h := setupTestHub()
		ctx := context.Background()
		c1, _ := attachTestClient(t, h, ctx, "c1", "u1")
		recoveryDisconnectDelayFunc = func(context.Context, time.Duration) bool {
			h.stopped.Store(true)
			return true
		}

		h.scheduleRecoveryDisconnects(ctx)
		h.clientEvictionWG.Wait()

		h.mu.RLock()
		defer h.mu.RUnlock()
		assert.Contains(t, h.Clients, c1.ID)
	})

	t.Run("default delay func respects context and zero duration immediately", func(t *testing.T) {
		cancelled, cancel := context.WithCancel(context.Background())
		cancel()
		assert.True(t, recoveryDisconnectDelayFunc(context.Background(), 0))
		assert.False(t, recoveryDisconnectDelayFunc(cancelled, 0))
		assert.False(t, recoveryDisconnectDelayFunc(cancelled, time.Hour))

		cancelCtx, cancelLater := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			defer close(done)
			runtime.Gosched()
			cancelLater()
		}()
		assert.False(t, recoveryDisconnectDelayFunc(cancelCtx, time.Hour))
		<-done
	})
}

func TestResubscribeChatRecreatedStreamAllowsRejoinWithOldAndNewTokens(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	stubInstantRecoveryDelay(t)
	h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
		Msgs:     10,
		FirstSeq: 1,
		LastSeq:  10,
	})
	h.authClient = &mockAuthClient{allowed: true}

	oldToken, err := h.issueResumeToken("user-1", "room-1", "CHAT_EVENTS", 10)
	require.NoError(t, err)
	_, peer1 := attachTestClient(t, h, ctx, "client-before-recreate", "user-1")

	recreatedAt := created.Add(time.Hour)
	recorder.setStreamInfo(recreatedAt, nats.StreamState{
		Msgs:     2,
		FirstSeq: 1,
		LastSeq:  2,
	})
	require.NoError(t, h.resubscribeChat(ctx))

	assertPeerClosedWithTryAgainLater(t, peer1)
	h.clientEvictionWG.Wait()
	assert.False(t, h.chatReplayAvailable.Load())
	assert.True(t, h.chatReplayPermanentlyDisabled.Load())
	assert.Equal(t, uint64(2), h.lastChatSeq.Load())
	assert.Equal(t, recreatedAt.UTC().Format(time.RFC3339Nano), h.currentChatStreamIncarnation())

	client2, _ := attachTestClient(t, h, ctx, "client-rejoin-old", "user-1")
	oldTokenPayload, err := json.Marshal(map[string]string{"resume_token": oldToken})
	require.NoError(t, err)
	client2.handleJoin(client2.ctx, Message{Type: "join", Room: "room-1", Payload: oldTokenPayload})
	assert.True(t, client2.isInRoom("room-1"))
	assert.True(t, h.isRoomMember("room-1", client2))
	select {
	case raw := <-client2.Send:
		var frame map[string]any
		require.NoError(t, json.Unmarshal(raw, &frame))
		assert.Equal(t, "error", frame["type"])
		assert.Equal(t, "room-1", frame["room"])
		assert.Equal(t, "invalid_resume_token", frame["code"])
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for invalid_resume_token frame for old token")
	}

	newToken, err := h.issueResumeToken("user-1", "room-1", "CHAT_EVENTS", 3)
	require.NoError(t, err)
	client3, _ := attachTestClient(t, h, ctx, "client-rejoin-new", "user-1")
	newTokenPayload, err := json.Marshal(map[string]string{"resume_token": newToken})
	require.NoError(t, err)
	client3.handleJoin(client3.ctx, Message{Type: "join", Room: "room-1", Payload: newTokenPayload})
	assert.True(t, client3.isInRoom("room-1"))
	assert.True(t, h.isRoomMember("room-1", client3))
	select {
	case raw := <-client3.Send:
		var frame map[string]any
		require.NoError(t, json.Unmarshal(raw, &frame))
		assert.Equal(t, "error", frame["type"])
		assert.Equal(t, "room-1", frame["room"])
		assert.Equal(t, "invalid_resume_token", frame["code"])
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for invalid_resume_token frame for new token")
	}
}

func TestResubscribeChatSecondRecoveryAfterRecreationResumesWithoutDisconnect(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	stubInstantRecoveryDelay(t)
	h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
		Msgs:     10,
		FirstSeq: 1,
		LastSeq:  10,
	})

	recreatedAt := created.Add(time.Hour)
	recorder.setStreamInfo(recreatedAt, nats.StreamState{
		Msgs:     2,
		FirstSeq: 1,
		LastSeq:  2,
	})
	require.NoError(t, h.resubscribeChat(ctx))
	h.clientEvictionWG.Wait()

	stayClient, _ := attachTestClient(t, h, ctx, "client-after-recreate", "user-2")
	recorder.setStreamInfo(recreatedAt, nats.StreamState{
		Msgs:     5,
		FirstSeq: 1,
		LastSeq:  5,
	})
	recorder.resetCreates()
	require.NoError(t, h.resubscribeChat(ctx))

	chatCfg := recorder.consumerForFilter(t, "chat.*")
	assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
	assert.Equal(t, float64(3), chatCfg["opt_start_seq"])
	assert.False(t, h.chatReplayAvailable.Load())
	h.mu.RLock()
	_, stillConnected := h.Clients[stayClient.ID]
	h.mu.RUnlock()
	assert.True(t, stillConnected, "second recovery after recreation must keep clients connected")
}

func TestResubscribeChatDoesNotSkipNakedSequenceFollowedByAckedSequence(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	newSequencedMsg := func(seq uint64, msgID string) (*nats.Msg, *Message) {
		msg := jetStreamChatMsg(seq, "chat.room-1", []byte(`{"type":"new_message","room":"room-1","payload":{}}`), msgID)
		wsMsg := &Message{
			Type:                  "new_message",
			Room:                  "room-1",
			Payload:               []byte(`{"type":"replay_checkpoint","chat_id":"room-1"}`),
			MessageReplayMetadata: &MessageReplayMetadata{Seq: seq, Stream: "CHAT_EVENTS"},
		}
		return msg, wsMsg
	}

	t.Run("resumes at lowest naked sequence until redelivered and acked", func(t *testing.T) {
		acks, naks, terms := stubJetStreamCallbacks(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		h.Broadcast = make(chan *Message, 1)
		h.Broadcast <- &Message{Type: "filler"}

		msg11, wsMsg11 := newSequencedMsg(11, "msg-11")
		h.enqueueChatDeliveryFor(ctx, msg11, wsMsg11, "msg-11", true, nil)
		require.Zero(t, acks.Load())
		require.Equal(t, int32(1), naks.Load())
		require.Zero(t, terms.Load())

		<-h.Broadcast
		msg12, wsMsg12 := newSequencedMsg(12, "msg-12")
		h.enqueueChatDeliveryFor(ctx, msg12, wsMsg12, "msg-12", true, nil)
		require.Equal(t, int32(1), acks.Load())
		require.Equal(t, int32(1), naks.Load())
		require.Zero(t, terms.Load())

		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     13,
			FirstSeq: 1,
			LastSeq:  13,
		})
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(11), chatCfg["opt_start_seq"])

		<-h.Broadcast
		h.enqueueChatDeliveryFor(ctx, msg11, wsMsg11, "msg-11", true, nil)
		require.Equal(t, int32(2), acks.Load())

		recorder.resetCreates()
		require.NoError(t, h.resubscribeChat(ctx))
		chatCfg = recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
		assert.Equal(t, float64(13), chatCfg["opt_start_seq"])
	})

	t.Run("purged lowest naked sequence forces deliver new and 1013 disconnect", func(t *testing.T) {
		stubInstantRecoveryDelay(t)
		acks, naks, terms := stubJetStreamCallbacks(t)
		h, recorder, ctx := newWireChatRecoveryHub(t, created, nats.StreamState{
			Msgs:     10,
			FirstSeq: 1,
			LastSeq:  10,
		})
		_, peerConn := attachTestClient(t, h, ctx, "client-nak-purged", "user-1")
		h.Broadcast = make(chan *Message, 1)
		h.Broadcast <- &Message{Type: "filler"}

		msg11, wsMsg11 := newSequencedMsg(11, "msg-11")
		h.enqueueChatDeliveryFor(ctx, msg11, wsMsg11, "msg-11", true, nil)
		<-h.Broadcast
		msg12, wsMsg12 := newSequencedMsg(12, "msg-12")
		h.enqueueChatDeliveryFor(ctx, msg12, wsMsg12, "msg-12", true, nil)
		require.Equal(t, int32(1), acks.Load())
		require.Equal(t, int32(1), naks.Load())
		require.Zero(t, terms.Load())

		recorder.setStreamInfo(created, nats.StreamState{
			Msgs:     3,
			FirstSeq: 12,
			LastSeq:  14,
		})
		require.NoError(t, h.resubscribeChat(ctx))

		chatCfg := recorder.consumerForFilter(t, "chat.*")
		assert.Equal(t, "new", chatCfg["deliver_policy"])
		assert.NotContains(t, chatCfg, "opt_start_seq")
		assertPeerClosedWithTryAgainLater(t, peerConn)
		h.clientEvictionWG.Wait()
	})
}

func TestScheduleRecoveryDisconnectsStalledSocketDoesNotDelayHealthyPeer(t *testing.T) {
	oldRand := readRecoveryRand
	oldDelay := recoveryDisconnectDelayFunc
	t.Cleanup(func() {
		readRecoveryRand = oldRand
		recoveryDisconnectDelayFunc = oldDelay
	})

	recoveryDisconnectDelayFunc = func(context.Context, time.Duration) bool { return true }
	var randCall atomic.Int32
	readRecoveryRand = func(p []byte) (int, error) {
		var value uint64
		if randCall.Add(1) == 2 {
			value = uint64(time.Millisecond)
		}
		binary.LittleEndian.PutUint64(p, value)
		return len(p), nil
	}

	for range 64 {
		stalledFirst := func() bool {
			h := setupTestHub()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			randCall.Store(0)

			stalledSess := newBlockingWriteSession(false)
			healthySess := newBlockingWriteSession(false)
			stalled := newStalledTestClient(t, h, "stalled-recovery", "user-stalled", 1, stalledSess)
			healthy := newStalledTestClient(t, h, "healthy-recovery", "user-healthy", 1, healthySess)
			h.handleRegister(ctx, stalled)
			h.handleRegister(ctx, healthy)

			stalled.writeMu.Lock()
			stalledLocked := true
			unlockStalled := func() {
				if stalledLocked {
					stalledLocked = false
					stalled.writeMu.Unlock()
				}
			}
			defer h.clientEvictionWG.Wait()
			defer unlockStalled()

			h.scheduleRecoveryDisconnects(ctx)

			select {
			case <-healthySess.closed:
			case <-time.After(time.Second):
				t.Fatal("healthy peer disconnect was delayed by stalled socket")
			}

			stalled.transportCloseStateMu.Lock()
			started := stalled.transportCloseStarted
			stalled.transportCloseStateMu.Unlock()

			unlockStalled()
			h.clientEvictionWG.Wait()

			assert.Equal(t, websocket.CloseTryAgainLater, stalledSess.closeCode())
			assert.Equal(t, websocket.CloseTryAgainLater, healthySess.closeCode())
			h.mu.RLock()
			assert.Empty(t, h.Clients)
			h.mu.RUnlock()
			return started
		}()
		if stalledFirst {
			return
		}
	}
	t.Fatal("never observed stalled socket scheduled before healthy peer")
}

func TestChatStreamSeqNakTrackingAndEffectiveSeq(t *testing.T) {
	h := setupTestHub()

	h.recordChatStreamSeqNakFor(0, nil)
	h.recordChatStreamSeqNakFromMsgFor(nil, nil)
	h.recordChatStreamSeqNakFromMsgFor(&nats.Msg{Subject: "chat.room-1"}, nil)
	h.recordChatStreamSeqNakFromMsgFor(jetStreamChatMsg(0, "chat.room-1", nil, ""), nil)
	assert.Zero(t, h.effectiveLastChatSeq())

	h.recordChatStreamSeq(10)
	h.recordChatStreamSeqNakFor(12, nil)
	h.recordChatStreamSeqNakFor(11, nil)
	h.recordChatStreamSeq(13)
	assert.Equal(t, uint64(10), h.effectiveLastChatSeq())

	h.recordChatStreamSeq(11)
	assert.Equal(t, uint64(11), h.effectiveLastChatSeq())

	h.recordChatStreamSeq(12)
	assert.Equal(t, uint64(13), h.effectiveLastChatSeq())

	h.recordChatStreamSeqNakFromMsgFor(jetStreamChatMsg(14, "chat.room-1", nil, ""), nil)
	h.recordChatStreamSeq(16)
	assert.Equal(t, uint64(13), h.effectiveLastChatSeq())

	h.finishChatRecovery(nil, 5, false)
	assert.Equal(t, uint64(16), h.effectiveLastChatSeq())

	h.finishChatRecovery(nil, 20, false)
	assert.Equal(t, uint64(20), h.effectiveLastChatSeq())
}

func TestScheduleRecoveryDisconnectsSkipsAlreadyScheduledClient(t *testing.T) {
	stubInstantRecoveryDelay(t)
	h := setupTestHub()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	already, _ := attachTestClient(t, h, ctx, "already-scheduled", "u1")
	pending, pendingPeer := attachTestClient(t, h, ctx, "pending-scheduled", "u2")
	already.evictionScheduled.Store(true)

	h.scheduleRecoveryDisconnects(ctx)
	h.clientEvictionWG.Wait()

	assertPeerClosedWithTryAgainLater(t, pendingPeer)
	h.mu.RLock()
	_, alreadyConnected := h.Clients[already.ID]
	_, pendingConnected := h.Clients[pending.ID]
	h.mu.RUnlock()
	assert.True(t, alreadyConnected)
	assert.False(t, pendingConnected)
}

func TestResubscribeChatPartialFailurePreservesPurgedGap(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	stubInstantRecoveryDelay(t)
	stubJetStreamCallbacks(t)
	h := setupTestHub()
	h.Nats = &nats.Conn{}
	h.enableJetStream = true
	enableSecureReplayForTest(h)
	h.chatStreamIncarnation = created.UTC().Format(time.RFC3339Nano)
	h.lastChatSeq.Store(10)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	_, peerConn := attachTestClient(t, h, ctx, "client-partial-gap", "user-1")

	var attempt atomic.Int32
	msgData := []byte(`{"type":"new_message","room":"room-1",` +
		`"payload":{"chat_id":"room-1"}}`)
	js := &scriptedSubscribeJetStream{
		streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
			if attempt.Add(1) == 1 {
				return &nats.StreamInfo{
					Created: created,
					State:   nats.StreamState{Msgs: 5, FirstSeq: 20, LastSeq: 24},
				}, nil
			}
			return &nats.StreamInfo{
				Created: created,
				State:   nats.StreamState{Msgs: 6, FirstSeq: 20, LastSeq: 25},
			}, nil
		},
		subscribe: func(
			subject string,
			cb nats.MsgHandler,
			_ ...nats.SubOpt,
		) (*nats.Subscription, error) {
			if subject == "chat.*" {
				if attempt.Load() == 1 {
					cb(jetStreamChatMsg(25, "chat.room-1", msgData, "msg-25"))
					return nil, errors.New("synthetic chat subscribe failure")
				}
				return &nats.Subscription{}, nil
			}
			return &nats.Subscription{}, nil
		},
	}
	h.js = js

	err := h.resubscribeChat(ctx)
	require.ErrorContains(t, err, "resubscribe chat")
	assert.True(t, h.pendingChatReconnect.Load())
	assert.Equal(t, uint64(10), h.lastChatSeq.Load())

	// Simulate the higher sequence already recorded before retry so
	// chatRecoveryGapPurged alone would return false without the pending flag.
	h.recordChatStreamSeq(25)

	require.NoError(t, h.resubscribeChat(ctx))
	assertPeerClosedWithTryAgainLater(t, peerConn)
	h.clientEvictionWG.Wait()
	assert.Equal(t, uint64(25), h.lastChatSeq.Load())
	assert.False(t, h.pendingChatReconnect.Load())
}

func TestResubscribeChatPreservesNewerPendingNakAndSeq(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	msgData := []byte(`{"type":"new_message","room":"room-1",` +
		`"payload":{"chat_id":"room-1"}}`)

	newHub := func() (*Hub, context.Context) {
		stubInstantRecoveryDelay(t)
		stubJetStreamCallbacks(t)
		h := setupTestHub()
		h.Nats = &nats.Conn{}
		h.enableJetStream = true
		enableSecureReplayForTest(h)
		h.chatStreamIncarnation = created.UTC().Format(time.RFC3339Nano)
		h.lastChatSeq.Store(10)
		h.Broadcast = make(chan *Message, 1)
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		return h, ctx
	}

	t.Run("purged gap preserves newer pending NAK arriving before apply", func(t *testing.T) {
		h, ctx := newHub()
		h.recordChatStreamSeqNakFor(11, nil)
		h.js = &scriptedSubscribeJetStream{
			streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
				return &nats.StreamInfo{
					Created: created,
					State:   nats.StreamState{Msgs: 5, FirstSeq: 20, LastSeq: 24},
				}, nil
			},
			subscribe: func(
				subject string,
				cb nats.MsgHandler,
				_ ...nats.SubOpt,
			) (*nats.Subscription, error) {
				if subject == "chat.*" {
					h.Broadcast <- &Message{Type: "filler"}
					cb(jetStreamChatMsg(25, "chat.room-1", msgData, "msg-25"))
					<-h.Broadcast
					cb(jetStreamChatMsg(26, "chat.room-1", msgData, "msg-26"))
				}
				return &nats.Subscription{}, nil
			},
		}

		require.NoError(t, h.resubscribeChat(ctx))
		h.clientEvictionWG.Wait()

		assert.Equal(t, uint64(26), h.lastChatSeq.Load(),
			"lastChatSeq must not regress behind the arrived message")
		assert.Equal(t, uint64(24), h.effectiveLastChatSeq(),
			"newer pending NAK above state.LastSeq must remain tracked")
		h.chatSeqMu.Lock()
		_, hasOld := h.pendingChatSeqs[11]
		_, hasNew := h.pendingChatSeqs[25]
		h.chatSeqMu.Unlock()
		assert.False(t, hasOld, "pre-gap pending NAK must be cleared")
		assert.True(t, hasNew, "newer pending NAK must not be wiped")
	})

	t.Run("recreated stream preserves arrived seq and newer pending NAK", func(t *testing.T) {
		h, ctx := newHub()
		h.recordChatStreamSeqNakFor(9, nil)
		recreatedAt := created.Add(time.Hour)
		h.js = &scriptedSubscribeJetStream{
			streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
				return &nats.StreamInfo{
					Created: recreatedAt,
					State:   nats.StreamState{Msgs: 2, FirstSeq: 1, LastSeq: 2},
				}, nil
			},
			subscribe: func(
				subject string,
				cb nats.MsgHandler,
				_ ...nats.SubOpt,
			) (*nats.Subscription, error) {
				if subject == "chat.*" {
					h.Broadcast <- &Message{Type: "filler"}
					cb(jetStreamChatMsg(3, "chat.room-1", msgData, "msg-3"))
					<-h.Broadcast
					cb(jetStreamChatMsg(4, "chat.room-1", msgData, "msg-4"))
				}
				return &nats.Subscription{}, nil
			},
		}

		require.NoError(t, h.resubscribeChat(ctx))
		h.clientEvictionWG.Wait()

		assert.Equal(t, uint64(4), h.lastChatSeq.Load(),
			"lastChatSeq must not regress behind the arrived message")
		assert.Equal(t, uint64(2), h.effectiveLastChatSeq(),
			"newer pending NAK above state.LastSeq must remain tracked")
		h.chatSeqMu.Lock()
		_, hasNew := h.pendingChatSeqs[3]
		h.chatSeqMu.Unlock()
		assert.True(t, hasNew, "newer pending NAK must not be wiped")
	})
}

func TestResubscribeChatIgnoresStalePreviousConsumerDuringStreamRecreation(
	t *testing.T,
) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	recreatedAt := created.Add(time.Hour)
	msgData := []byte(`{"type":"new_message","room":"room-1",` +
		`"payload":{"chat_id":"room-1"}}`)

	newHub := func() (*Hub, context.Context) {
		stubInstantRecoveryDelay(t)
		stubJetStreamCallbacks(t)
		h := setupTestHub()
		h.Nats = &nats.Conn{}
		h.enableJetStream = true
		enableSecureReplayForTest(h)
		h.Broadcast = make(chan *Message, 1)
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		return h, ctx
	}

	deliverAck := func(h *Hub, handler nats.MsgHandler, seq uint64, msgID string) {
		handler(jetStreamChatMsg(seq, "chat.room-1", msgData, msgID))
		<-h.Broadcast
	}

	deliverNak := func(h *Hub, handler nats.MsgHandler, seq uint64, msgID string) {
		h.Broadcast <- &Message{Type: "filler"}
		handler(jetStreamChatMsg(seq, "chat.room-1", msgData, msgID))
		<-h.Broadcast
	}

	t.Run("ignores stale previous consumer during and after recreation", func(t *testing.T) {
		h, ctx := newHub()
		var streamInfo *nats.StreamInfo
		var subscribeIdx int
		var previousChatHandler, freshChatHandler nats.MsgHandler
		h.js = &scriptedSubscribeJetStream{
			streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
				return streamInfo, nil
			},
			subscribe: func(
				subject string,
				cb nats.MsgHandler,
				_ ...nats.SubOpt,
			) (*nats.Subscription, error) {
				if subject == "chat.*" {
					subscribeIdx++
					if subscribeIdx == 1 {
						previousChatHandler = cb
					} else {
						freshChatHandler = cb
						deliverNak(h, previousChatHandler, 104, "msg-104")
						deliverAck(h, previousChatHandler, 105, "msg-105")
						deliverNak(h, freshChatHandler, 3, "msg-3")
						deliverAck(h, freshChatHandler, 4, "msg-4")
					}
					return &nats.Subscription{}, nil
				}
				return &nats.Subscription{}, nil
			},
		}

		streamInfo = &nats.StreamInfo{
			Created: created,
			State:   nats.StreamState{Msgs: 105, FirstSeq: 1, LastSeq: 105},
		}
		require.NoError(t, h.subscribeChat(ctx))
		require.NotNil(t, previousChatHandler)
		require.Equal(t, uint64(105), h.lastChatSeq.Load())

		streamInfo = &nats.StreamInfo{
			Created: recreatedAt,
			State:   nats.StreamState{Msgs: 2, FirstSeq: 1, LastSeq: 2},
		}
		require.NoError(t, h.resubscribeChat(ctx))
		h.clientEvictionWG.Wait()
		require.NotNil(t, freshChatHandler)

		assert.Equal(t, uint64(4), h.lastChatSeq.Load())
		assert.Equal(t, uint64(2), h.effectiveLastChatSeq())
		h.chatSeqMu.Lock()
		_, hasFreshNak := h.pendingChatSeqs[3]
		_, hasStaleNak := h.pendingChatSeqs[104]
		h.chatSeqMu.Unlock()
		assert.True(t, hasFreshNak)
		assert.False(t, hasStaleNak)

		deliverAck(h, previousChatHandler, 106, "msg-106")
		deliverNak(h, previousChatHandler, 107, "msg-107")
		assert.Equal(t, uint64(4), h.lastChatSeq.Load())
		assert.Equal(t, uint64(2), h.effectiveLastChatSeq())
		h.chatSeqMu.Lock()
		_, hasLateStaleNak := h.pendingChatSeqs[107]
		h.chatSeqMu.Unlock()
		assert.False(t, hasLateStaleNak)

		deliverAck(h, freshChatHandler, 5, "msg-5")
		assert.Equal(t, uint64(5), h.lastChatSeq.Load())
	})

	t.Run("uses stream state last seq when only previous consumer delivers", func(t *testing.T) {
		h, ctx := newHub()
		var streamInfo *nats.StreamInfo
		var subscribeIdx int
		var previousChatHandler nats.MsgHandler
		h.js = &scriptedSubscribeJetStream{
			streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
				return streamInfo, nil
			},
			subscribe: func(
				subject string,
				cb nats.MsgHandler,
				_ ...nats.SubOpt,
			) (*nats.Subscription, error) {
				if subject == "chat.*" {
					subscribeIdx++
					if subscribeIdx == 1 {
						previousChatHandler = cb
					} else if subscribeIdx == 2 {
						deliverAck(h, previousChatHandler, 105, "msg-105-only")
					}
					return &nats.Subscription{}, nil
				}
				return &nats.Subscription{}, nil
			},
		}

		streamInfo = &nats.StreamInfo{
			Created: created,
			State:   nats.StreamState{Msgs: 105, FirstSeq: 1, LastSeq: 105},
		}
		require.NoError(t, h.subscribeChat(ctx))

		streamInfo = &nats.StreamInfo{
			Created: recreatedAt,
			State:   nats.StreamState{Msgs: 2, FirstSeq: 1, LastSeq: 2},
		}
		require.NoError(t, h.resubscribeChat(ctx))
		h.clientEvictionWG.Wait()

		assert.Equal(t, uint64(2), h.lastChatSeq.Load())
	})

	t.Run("aborted replacement consumer ignores late acks and naks", func(t *testing.T) {
		h, ctx := newHub()
		var streamInfo *nats.StreamInfo
		var subscribeIdx int
		var abortedFreshHandler nats.MsgHandler
		h.js = &scriptedSubscribeJetStream{
			streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
				return streamInfo, nil
			},
			subscribe: func(
				subject string,
				cb nats.MsgHandler,
				_ ...nats.SubOpt,
			) (*nats.Subscription, error) {
				if subject == "chat.*" {
					subscribeIdx++
					if subscribeIdx == 2 {
						abortedFreshHandler = cb
						return nil, errors.New("synthetic chat subscribe failure")
					}
					return &nats.Subscription{}, nil
				}
				return &nats.Subscription{}, nil
			},
		}

		streamInfo = &nats.StreamInfo{
			Created: created,
			State:   nats.StreamState{Msgs: 10, FirstSeq: 1, LastSeq: 10},
		}
		require.NoError(t, h.subscribeChat(ctx))

		streamInfo = &nats.StreamInfo{
			Created: created,
			State:   nats.StreamState{Msgs: 12, FirstSeq: 1, LastSeq: 12},
		}
		err := h.resubscribeChat(ctx)
		require.ErrorContains(t, err, "resubscribe chat")
		require.NotNil(t, abortedFreshHandler)

		deliverAck(h, abortedFreshHandler, 20, "msg-20-aborted")
		deliverNak(h, abortedFreshHandler, 21, "msg-21-aborted")
		assert.Equal(t, uint64(10), h.lastChatSeq.Load())
		h.chatSeqMu.Lock()
		assert.Empty(t, h.pendingChatSeqs)
		h.chatSeqMu.Unlock()
	})
}

func TestResubscribeChatNonGapPreventsPreviousConsumerNakFromOrphaningHandledSeq(
	t *testing.T,
) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	msgData := []byte(`{"type":"new_message","room":"room-1",` +
		`"payload":{"chat_id":"room-1"}}`)

	stubInstantRecoveryDelay(t)
	acks, naks, terms := stubJetStreamCallbacks(t)
	h := setupTestHub()
	h.Nats = &nats.Conn{}
	h.enableJetStream = true
	enableSecureReplayForTest(h)
	h.Broadcast = make(chan *Message, 1)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	deliverAck := func(handler nats.MsgHandler, seq uint64) {
		handler(jetStreamChatMsg(seq, "chat.room-1", msgData, ""))
		<-h.Broadcast
	}
	deliverNak := func(handler nats.MsgHandler, seq uint64) {
		h.Broadcast <- &Message{Type: "filler"}
		handler(jetStreamChatMsg(seq, "chat.room-1", msgData, ""))
		<-h.Broadcast
	}

	var streamInfo *nats.StreamInfo
	var subscribeIdx int
	var previousChatHandler, freshChatHandler nats.MsgHandler
	h.js = &scriptedSubscribeJetStream{
		streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
			return streamInfo, nil
		},
		subscribe: func(
			subject string,
			cb nats.MsgHandler,
			_ ...nats.SubOpt,
		) (*nats.Subscription, error) {
			if subject == "chat.*" {
				subscribeIdx++
				if subscribeIdx == 1 {
					previousChatHandler = cb
				} else {
					freshChatHandler = cb
					deliverAck(freshChatHandler, 12)
					deliverNak(previousChatHandler, 12)
				}
				return &nats.Subscription{}, nil
			}
			return &nats.Subscription{}, nil
		},
	}

	streamInfo = &nats.StreamInfo{
		Created: created,
		State:   nats.StreamState{Msgs: 10, FirstSeq: 1, LastSeq: 10},
	}
	require.NoError(t, h.subscribeChat(ctx))
	require.NotNil(t, previousChatHandler)
	require.Equal(t, uint64(10), h.lastChatSeq.Load())

	streamInfo = &nats.StreamInfo{
		Created: created,
		State:   nats.StreamState{Msgs: 12, FirstSeq: 1, LastSeq: 12},
	}
	require.NoError(t, h.resubscribeChat(ctx))
	require.NotNil(t, freshChatHandler)
	require.Equal(t, int32(1), acks.Load())
	require.Equal(t, int32(1), naks.Load())
	require.Zero(t, terms.Load())

	h.chatSeqMu.Lock()
	_, orphaned := h.pendingChatSeqs[12]
	h.chatSeqMu.Unlock()
	assert.False(t, orphaned,
		"previous consumer NAK must not orphan sequence handled by fresh consumer")
	assert.GreaterOrEqual(t, h.effectiveLastChatSeq(), uint64(12))
}

func TestResubscribeChatNonGapDoesNotMutateHubSeqStateBeforeSubscribeError(
	t *testing.T,
) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	msgData := []byte(`{"type":"new_message","room":"room-1",` +
		`"payload":{"chat_id":"room-1"}}`)
	expectedPending := map[uint64]struct{}{8: {}}

	deliverAck := func(h *Hub, handler nats.MsgHandler, seq uint64) {
		handler(jetStreamChatMsg(seq, "chat.room-1", msgData, ""))
		<-h.Broadcast
	}
	deliverNak := func(h *Hub, handler nats.MsgHandler, seq uint64) {
		h.Broadcast <- &Message{Type: "filler"}
		handler(jetStreamChatMsg(seq, "chat.room-1", msgData, ""))
		<-h.Broadcast
	}
	snapshotPending := func(h *Hub) map[uint64]struct{} {
		h.chatSeqMu.Lock()
		defer h.chatSeqMu.Unlock()
		out := make(map[uint64]struct{}, len(h.pendingChatSeqs))
		for seq := range h.pendingChatSeqs {
			out[seq] = struct{}{}
		}
		return out
	}
	setupSubscribed := func(
		t *testing.T,
		onResubscribe func(*Hub, nats.MsgHandler) (*nats.Subscription, error),
	) (*Hub, context.Context, *atomic.Int32, *atomic.Int32, *atomic.Int32) {
		t.Helper()
		stubInstantRecoveryDelay(t)
		acks, naks, terms := stubJetStreamCallbacks(t)
		h := setupTestHub()
		h.Nats = &nats.Conn{}
		h.enableJetStream = true
		enableSecureReplayForTest(h)
		h.Broadcast = make(chan *Message, 1)
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)

		var streamInfo *nats.StreamInfo
		var subscribeIdx int
		h.js = &scriptedSubscribeJetStream{
			streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
				return streamInfo, nil
			},
			subscribe: func(
				subject string,
				cb nats.MsgHandler,
				_ ...nats.SubOpt,
			) (*nats.Subscription, error) {
				if subject == "chat.*" {
					subscribeIdx++
					if subscribeIdx == 2 {
						return onResubscribe(h, cb)
					}
					return &nats.Subscription{}, nil
				}
				return &nats.Subscription{}, nil
			},
		}

		streamInfo = &nats.StreamInfo{
			Created: created,
			State:   nats.StreamState{Msgs: 10, FirstSeq: 1, LastSeq: 10},
		}
		require.NoError(t, h.subscribeChat(ctx))
		h.recordChatStreamSeqNakFor(8, nil)
		require.Equal(t, uint64(10), h.lastChatSeq.Load())
		require.Equal(t, expectedPending, snapshotPending(h))

		streamInfo = &nats.StreamInfo{
			Created: created,
			State:   nats.StreamState{Msgs: 12, FirstSeq: 1, LastSeq: 12},
		}
		return h, ctx, acks, naks, terms
	}

	t.Run("ack before subscribe error", func(t *testing.T) {
		h, ctx, acks, naks, terms := setupSubscribed(
			t,
			func(h *Hub, cb nats.MsgHandler) (*nats.Subscription, error) {
				deliverAck(h, cb, 8)
				deliverAck(h, cb, 12)
				return nil, errors.New("synthetic chat subscribe failure")
			},
		)

		err := h.resubscribeChat(ctx)
		require.ErrorContains(t, err, "resubscribe chat")
		require.Equal(t, int32(2), acks.Load())
		require.Zero(t, naks.Load())
		require.Zero(t, terms.Load())
		assert.Equal(t, uint64(10), h.lastChatSeq.Load())
		assert.Equal(t, expectedPending, snapshotPending(h))
	})

	t.Run("nak before subscribe error", func(t *testing.T) {
		h, ctx, acks, naks, terms := setupSubscribed(
			t,
			func(h *Hub, cb nats.MsgHandler) (*nats.Subscription, error) {
				deliverNak(h, cb, 12)
				return nil, errors.New("synthetic chat subscribe failure")
			},
		)

		err := h.resubscribeChat(ctx)
		require.ErrorContains(t, err, "resubscribe chat")
		require.Zero(t, acks.Load())
		require.Equal(t, int32(1), naks.Load())
		require.Zero(t, terms.Load())
		assert.Equal(t, uint64(10), h.lastChatSeq.Load())
		assert.Equal(t, expectedPending, snapshotPending(h))
	})

	t.Run("ack and nak before hub stops", func(t *testing.T) {
		h, ctx, acks, naks, terms := setupSubscribed(
			t,
			func(h *Hub, cb nats.MsgHandler) (*nats.Subscription, error) {
				deliverNak(h, cb, 11)
				deliverAck(h, cb, 12)
				h.stopped.Store(true)
				return &nats.Subscription{}, nil
			},
		)

		err := h.resubscribeChat(ctx)
		require.ErrorContains(t, err, "hub is stopping")
		require.Equal(t, int32(1), acks.Load())
		require.Equal(t, int32(1), naks.Load())
		require.Zero(t, terms.Load())
		assert.Equal(t, uint64(10), h.lastChatSeq.Load())
		assert.Equal(t, expectedPending, snapshotPending(h))
	})
}

func TestResubscribeChatNonGapPreservesHandledAndPendingSeqsOnCommit(
	t *testing.T,
) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	msgData := []byte(`{"type":"new_message","room":"room-1",` +
		`"payload":{"chat_id":"room-1"}}`)

	stubInstantRecoveryDelay(t)
	acks, naks, terms := stubJetStreamCallbacks(t)
	h := setupTestHub()
	h.Nats = &nats.Conn{}
	h.enableJetStream = true
	enableSecureReplayForTest(h)
	h.Broadcast = make(chan *Message, 1)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	deliverAck := func(handler nats.MsgHandler, seq uint64) {
		handler(jetStreamChatMsg(seq, "chat.room-1", msgData, ""))
		<-h.Broadcast
	}
	deliverNak := func(handler nats.MsgHandler, seq uint64) {
		h.Broadcast <- &Message{Type: "filler"}
		handler(jetStreamChatMsg(seq, "chat.room-1", msgData, ""))
		<-h.Broadcast
	}

	var streamInfo *nats.StreamInfo
	var subscribeIdx int
	var freshChatHandler nats.MsgHandler
	h.js = &scriptedSubscribeJetStream{
		streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
			return streamInfo, nil
		},
		subscribe: func(
			subject string,
			cb nats.MsgHandler,
			_ ...nats.SubOpt,
		) (*nats.Subscription, error) {
			if subject == "chat.*" {
				subscribeIdx++
				if subscribeIdx == 2 {
					freshChatHandler = cb
					deliverNak(freshChatHandler, 11)
					deliverAck(freshChatHandler, 12)
				}
				return &nats.Subscription{}, nil
			}
			return &nats.Subscription{}, nil
		},
	}

	streamInfo = &nats.StreamInfo{
		Created: created,
		State:   nats.StreamState{Msgs: 10, FirstSeq: 1, LastSeq: 10},
	}
	require.NoError(t, h.subscribeChat(ctx))
	h.recordChatStreamSeqNakFor(9, nil)
	require.Equal(t, uint64(10), h.lastChatSeq.Load())

	streamInfo = &nats.StreamInfo{
		Created: created,
		State:   nats.StreamState{Msgs: 12, FirstSeq: 1, LastSeq: 12},
	}
	require.NoError(t, h.resubscribeChat(ctx))
	require.NotNil(t, freshChatHandler)
	require.Equal(t, int32(1), acks.Load())
	require.Equal(t, int32(1), naks.Load())
	require.Zero(t, terms.Load())

	assert.Equal(t, uint64(12), h.lastChatSeq.Load())
	assert.Equal(t, uint64(8), h.effectiveLastChatSeq())
	h.chatSeqMu.Lock()
	_, hasS0 := h.pendingChatSeqs[9]
	_, hasS1 := h.pendingChatSeqs[11]
	_, hasS2 := h.pendingChatSeqs[12]
	h.chatSeqMu.Unlock()
	assert.True(t, hasS0, "pre-existing unredelivered NAK must stay preserved")
	assert.True(t, hasS1, "NAK recorded by fresh consumer must be committed")
	assert.False(t, hasS2, "ACK recorded by fresh consumer must not be pending")
}

func TestActivateChatSeqTrackerKeepsItsUndeliveredMessagesOnAFreshHub(t *testing.T) {
	h := setupTestHub()
	t.Cleanup(h.Stop)
	h.pendingChatSeqs = nil
	tracker := h.newChatSeqTracker(true)
	tracker.maxSeq = 12
	tracker.pending = map[uint64]struct{}{11: {}}

	h.activateChatSeqTracker(tracker)

	assert.Equal(t, uint64(12), h.lastChatSeq.Load())
	assert.Equal(t, uint64(10), h.effectiveLastChatSeq())
	assert.Equal(t, map[uint64]struct{}{11: {}}, h.pendingChatSeqs)
}
