// Hub lifecycle, metrics, JetStream, and tracing contracts.
package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"hash"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
	"go.opentelemetry.io/otel"
)

func TestSafeJetStreamHelpers_RecordSuccessfulOperations(t *testing.T) {
	oldAck := jetStreamAckFunc
	oldNak := jetStreamNakFunc
	t.Cleanup(func() {
		jetStreamAckFunc = oldAck
		jetStreamNakFunc = oldNak
	})
	jetStreamAckFunc = func(*nats.Msg) error { return nil }
	jetStreamNakFunc = func(*nats.Msg, time.Duration) error { return nil }

	beforeAck := testutil.ToFloat64(JetStreamAcksTotal)
	beforeNak := testutil.ToFloat64(JetStreamNaksTotal)
	safeAck(&nats.Msg{})
	safeNakWithDelay(&nats.Msg{}, time.Second)
	assert.Equal(t, beforeAck+1, testutil.ToFloat64(JetStreamAcksTotal))
	assert.Equal(t, beforeNak+1, testutil.ToFloat64(JetStreamNaksTotal))
}

// Oversized sequenced chat messages are replaced with a replay checkpoint and
// acknowledged. Other undeliverable sequenced messages must not be
// acknowledged, because the ACK would advance JetStream past a message no
// client receives and leave a silent gap in the replay sequence.
func TestEnqueueChatDelivery_UndeliverableSequencedMessageIsNotAcknowledged(t *testing.T) {
	sequencedMessage := func(payloadBytes int) (*nats.Msg, *Message) {
		payload := json.RawMessage(`"` + strings.Repeat("x", payloadBytes) + `"`)
		wsMsg := &Message{
			Type:                  "chat_message",
			Room:                  "room-1",
			Payload:               payload,
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 42, Stream: "CHAT_EVENTS"},
		}
		natsMsg := &nats.Msg{
			Subject: "chat.room-1",
			Reply:   "$JS.ACK.CHAT_EVENTS.ws-hub-chat.1.42.42.1700000000000000000.0",
		}
		return natsMsg, wsMsg
	}

	newHub := func(t *testing.T) *Hub {
		t.Helper()
		h := mustNewTestHub(t, nil, slog.New(slog.NewTextHandler(os.Stderr, nil)), nil,
			&config.Config{BroadcastBufferSize: 4, InternalSecret: strings.Repeat("cfg-", 16)}, nil)
		t.Cleanup(h.Stop)
		return h
	}

	t.Run("oversized sequenced message is replaced with replay checkpoint and acknowledged", func(t *testing.T) {
		oldAck, oldTerm := jetStreamAckFunc, jetStreamTermFunc
		t.Cleanup(func() { jetStreamAckFunc, jetStreamTermFunc = oldAck, oldTerm })
		var acks, terms int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
		jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }

		h := newHub(t)
		// 60 KB payload plus the Message envelope exceeds the broadcast limit.
		natsMsg, wsMsg := sequencedMessage(60 * 1024)
		before := testutil.ToFloat64(BroadcastDropsTotal)
		h.enqueueChatDelivery(t.Context(), natsMsg, wsMsg, "", true)

		assert.Equal(t, 1, acks, "an oversized sequenced message replaced with a checkpoint must be acknowledged")
		assert.Equal(t, 0, terms, "an oversized sequenced message must not be terminated")
		require.Len(t, h.Broadcast, 1, "the replacement checkpoint must reach the broadcast queue")
		assert.Equal(t, before, testutil.ToFloat64(BroadcastDropsTotal))
		queued := <-h.Broadcast
		assert.JSONEq(t, `{"type":"replay_checkpoint","chat_id":"room-1","refresh_required":true}`, string(queued.Payload))
		require.NotNil(t, queued.MessageReplayMetadata)
		assert.Equal(t, uint64(42), queued.Seq)
		assert.Equal(t, "CHAT_EVENTS", queued.Stream)
	})

	t.Run("deliverable sequenced message is enqueued and acknowledged", func(t *testing.T) {
		oldAck, oldTerm := jetStreamAckFunc, jetStreamTermFunc
		t.Cleanup(func() { jetStreamAckFunc, jetStreamTermFunc = oldAck, oldTerm })
		var acks, terms int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
		jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }

		h := newHub(t)
		natsMsg, wsMsg := sequencedMessage(1024)
		h.enqueueChatDelivery(t.Context(), natsMsg, wsMsg, "", true)

		assert.Equal(t, 1, acks)
		assert.Equal(t, 0, terms)
		assert.Len(t, h.Broadcast, 1)
	})

	t.Run("sequenced message that cannot be marshaled fails closed", func(t *testing.T) {
		oldAck, oldTerm, oldMarshal := jetStreamAckFunc, jetStreamTermFunc, hubJSONMarshalFunc
		t.Cleanup(func() {
			jetStreamAckFunc, jetStreamTermFunc, hubJSONMarshalFunc = oldAck, oldTerm, oldMarshal
		})
		var acks, terms int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
		jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }
		hubJSONMarshalFunc = func(any) ([]byte, error) { return nil, errors.New("synthetic marshal failure") }

		h := newHub(t)
		natsMsg, wsMsg := sequencedMessage(16)
		h.enqueueChatDelivery(t.Context(), natsMsg, wsMsg, "", true)

		assert.Equal(t, 0, acks)
		assert.Equal(t, 1, terms)
		assert.Empty(t, h.Broadcast)
	})
}

func TestNewHub_UsesConfiguredJetStreamAndRateSettings(t *testing.T) {
	cfg := &config.Config{
		BroadcastBufferSize: 7,
		MaxClients:          9,
		BroadcastWorkers:    3,
		InternalSecret:      strings.Repeat("cfg-", 16),
		ClientMsgRateLimit:  2,
		ClientMsgRateBurst:  4,
		NatsStreamChat:      "chat-stream",
		EnableJetStream:     true,
	}
	h := mustNewTestHub(t, nil, slog.New(slog.NewTextHandler(os.Stderr, nil)), nil, cfg, nil)
	t.Cleanup(h.Stop)
	assert.Equal(t, 7, cap(h.Broadcast))
	assert.Equal(t, 9, h.maxClients)
	assert.Equal(t, 3, h.broadcastWorkers)
	assert.Equal(t, strings.Repeat("cfg-", 16), h.internalSecret)
	assert.Equal(t, 2.0, h.clientMsgRateLimit)
	assert.Equal(t, 4, h.clientMsgRateBurst)
	assert.Equal(t, "chat-stream", h.streamChat)
	assert.True(t, h.enableJetStream)
}

func TestNewHub_LoadsJetStreamContextWhenAvailable(t *testing.T) {
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	oldJetStream := jetStreamContextFunc
	t.Cleanup(func() { jetStreamContextFunc = oldJetStream })
	_, jetStreamErr := oldJetStream(nc)
	require.NoError(t, jetStreamErr)
	jetStreamContextFunc = func(*nats.Conn) (nats.JetStreamContext, error) {
		return &scriptedJetStream{}, nil
	}
	h := mustNewTestHub(t, nc, slog.New(slog.NewTextHandler(os.Stderr, nil)), nil, &config.Config{EnableJetStream: true}, nil)
	t.Cleanup(h.Stop)
	assert.NotNil(t, h.js)
}

// hubLifecycleContext returns the hub's lifecycle context under lifecycleMu so
// tests can wait for Run to publish it without racing the writer.
func hubLifecycleContext(h *Hub) context.Context {
	h.lifecycleMu.Lock()
	defer h.lifecycleMu.Unlock()
	return h.ctx
}

func TestHubRun_UsesSafeWorkerMinimumAndQueueTicker(t *testing.T) {
	h := setupTestHub()
	h.broadcastWorkers = 0
	oldInterval := queueDepthInterval
	queueDepthInterval = time.Millisecond
	t.Cleanup(func() { queueDepthInterval = oldInterval })

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { h.Run(ctx); close(done) }()
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)
	select {
	case <-time.After(20 * time.Millisecond):
	case <-done:
		t.Fatal("hub stopped before ticker branch could run")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("hub did not stop after context cancellation")
	}
}

func TestHubRun_DropsWhenWorkerQueueIsFull(t *testing.T) {
	h := setupTestHub()
	h.Broadcast = make(chan *Message, 1)
	started := make(chan struct{})
	release := make(chan struct{})
	oldBroadcast := broadcastMessageFunc
	t.Cleanup(func() { broadcastMessageFunc = oldBroadcast })
	broadcastMessageFunc = func(*Hub, context.Context, *Message) {
		select {
		case <-started:
		default:
			close(started)
		}
		<-release
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { h.Run(ctx); close(done) }()
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)
	h.Broadcast <- &Message{Type: "first"}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("worker did not receive the first message")
	}
	before := testutil.ToFloat64(BroadcastDropsTotal)
	h.Broadcast <- &Message{Type: "queued"}
	h.Broadcast <- &Message{Type: "dropped"}
	require.Eventually(t, func() bool { return testutil.ToFloat64(BroadcastDropsTotal) >= before+1 }, time.Second, time.Millisecond)
	close(release)
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("hub did not stop after queue test")
	}
}

func TestHubRun_DropsSequencedBroadcastAndCleansRoomWithoutBlocking(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baseline) })

	h := setupTestHub()
	t.Cleanup(h.Stop)
	h.Broadcast = make(chan *Message, 1)
	h.broadcastWorkers = 1
	room := "sequenced-overflow-room"
	clientCtx, cancelClient := context.WithCancel(context.Background())
	t.Cleanup(cancelClient)
	client := &Client{
		ID:     "sequenced-overflow-client",
		UserID: "sequenced-overflow-user",
		Hub:    h,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		ctx:    clientCtx,
		cancel: cancelClient,
	}
	h.handleRegister(context.Background(), client)
	client.JoinRoom(room)

	workerStarted := make(chan struct{})
	workerRelease := make(chan struct{})
	var releaseOnce sync.Once
	releaseWorker := func() { releaseOnce.Do(func() { close(workerRelease) }) }

	oldBroadcast := broadcastMessageFunc
	t.Cleanup(func() { broadcastMessageFunc = oldBroadcast })
	broadcastMessageFunc = func(_ *Hub, _ context.Context, msg *Message) {
		if msg.Seq == 1 {
			close(workerStarted)
			<-workerRelease
		}
	}

	ctx, cancelRun := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		h.Run(ctx)
		close(runDone)
	}()
	t.Cleanup(func() {
		releaseWorker()
		cancelRun()
		select {
		case <-runDone:
		case <-time.After(time.Second):
			t.Error("hub run loop did not exit during test cleanup")
		}
	})
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)

	broadcast := func(sequence uint64) *Message {
		return &Message{
			Type: "new_message",
			Room: room,
			MessageReplayMetadata: &MessageReplayMetadata{
				Seq:    sequence,
				Stream: "CHAT_EVENTS",
			},
		}
	}
	dropsBefore := testutil.ToFloat64(BroadcastDropsTotal)
	h.Broadcast <- broadcast(1)
	select {
	case <-workerStarted:
	case <-time.After(time.Second):
		t.Fatal("sequenced broadcast worker did not start")
	}
	h.Broadcast <- broadcast(2)
	h.Broadcast <- broadcast(3)

	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, registered := h.Clients[client.ID]
		return !registered && len(h.Rooms[room]) == 0 &&
			testutil.ToFloat64(BroadcastDropsTotal) >= dropsBefore+1
	}, time.Second, time.Millisecond, "overflow must evict affected room clients without blocking Run")

	releaseWorker()
	cancelRun()
	select {
	case <-runDone:
	case <-time.After(time.Second):
		t.Fatal("hub run loop did not stop after context cancellation")
	}
	_, sendOpen := <-client.Send
	assert.False(t, sendOpen, "overflow cleanup must close the evicted client's send queue")
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveConnections))
}

type blockedRoomJoinAuth struct {
	started chan struct{}
	allow   chan struct{}
}

func (a *blockedRoomJoinAuth) CanJoinRoom(context.Context, string, string) bool {
	close(a.started)
	<-a.allow
	return true
}

func (*blockedRoomJoinAuth) Invalidate(string, string) {}

func TestFailRoomClientsFencesInFlightAuthorizedJoin(t *testing.T) {
	activeBefore := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(activeBefore) })

	h := setupTestHub()
	auth := &blockedRoomJoinAuth{started: make(chan struct{}), allow: make(chan struct{})}
	h.authClient = auth
	var releaseOnce sync.Once
	releaseAuthorization := func() { releaseOnce.Do(func() { close(auth.allow) }) }
	joinFinished := make(chan struct{})
	failDone := make(chan struct{})
	failStarted := false
	t.Cleanup(func() {
		releaseAuthorization()
		select {
		case <-joinFinished:
		case <-time.After(time.Second):
			t.Error("authorized join did not finish during cleanup")
		}
		if failStarted {
			select {
			case <-failDone:
			case <-time.After(time.Second):
				t.Error("room failure cleanup did not finish during cleanup")
			}
		}
	})

	clientCtx, cancelClient := context.WithCancel(context.Background())
	t.Cleanup(cancelClient)
	client := &Client{
		ID:               "overflow-join-race",
		UserID:           "overflow-join-user",
		SessionJTI:       "overflow-join-session",
		SessionExpiresAt: time.Now().Add(time.Hour),
		Hub:              h,
		Rooms:            make(map[string]bool),
		Send:             make(chan []byte, 1),
		ctx:              clientCtx,
		cancel:           cancelClient,
	}
	h.handleRegister(context.Background(), client)
	client.JoinRoom("overflow-room")

	joinDone := make(chan error, 1)
	go func() {
		joinDone <- client.authorizeAndHandleIncomingMessage(
			clientCtx,
			Message{Type: "join", Room: "new-room"},
			nil,
		)
		close(joinFinished)
	}()
	select {
	case <-auth.started:
	case <-time.After(time.Second):
		t.Fatal("room authorization did not enter the controlled join")
	}

	failStarted = true
	go func() {
		h.scheduleFailRoomClients("overflow-room")
		// Wait for the asynchronous eviction worker before closing failDone.
		h.clientEvictionWG.Wait()
		close(failDone)
	}()
	require.Eventually(t, func() bool {
		if client.sessionGate.TryRLock() {
			client.sessionGate.RUnlock()
			return false
		}
		return true
	}, time.Second, time.Millisecond, "room failure must fence the active authorized action")

	releaseAuthorization()
	select {
	case err := <-joinDone:
		require.NoError(t, err)
	case <-time.After(time.Second):
		t.Fatal("authorized join did not finish after its authorization was released")
	}
	select {
	case <-failDone:
	case <-time.After(time.Second):
		t.Fatal("room failure cleanup remained blocked after the action finished")
	}

	require.Error(t, client.ctx.Err(), "room failure must cancel the client's session")
	require.True(t, client.sessionRevoked.Load(), "room failure must revoke future authorized actions")

	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	_, failedRoomPresent := h.Rooms["overflow-room"]
	_, newRoomPresent := h.Rooms["new-room"]
	h.mu.RUnlock()
	assert.False(t, registered, "failed client must leave the client registry")
	assert.False(t, failedRoomPresent, "failed room membership must be removed")
	assert.False(t, newRoomPresent, "an in-flight join must not reinsert the failed client")

	client.mu.Lock()
	assert.Empty(t, client.Rooms)
	client.mu.Unlock()
	_, sendOpen := <-client.Send
	assert.False(t, sendOpen, "failed client's send queue must be closed")
	assert.Equal(t, activeBefore, testutil.ToFloat64(ActiveConnections))
}

func TestHubBroadcast_TraceAndMarshalErrorBranches(t *testing.T) {
	h := setupTestHub()
	_, span := otel.Tracer("hub-lifecycle").Start(context.Background(), "lifecycle")
	assert.Nil(t, h.collectRecipients(&Message{To: "missing"}, span))
	span.End()

	oldMarshal := hubJSONMarshalFunc
	t.Cleanup(func() { hubJSONMarshalFunc = oldMarshal })
	hubJSONMarshalFunc = func(any) ([]byte, error) { return nil, errors.New("marshal failed") }
	h.broadcastMessage(context.Background(), &Message{})
}

func TestHubNATSHandlers_RecoverPanicsAndContainHMACFailures(t *testing.T) {
	//nolint:gosec // test-only HMAC secret
	const secret = "handler-lifecycle-secret" // pragma: allowlist secret
	auth := &recordingAuthClient{}
	var logBuf bytes.Buffer
	h := newNatsTestHub(auth, secret, 10)
	h.Logger = slog.New(slog.NewTextHandler(&logBuf, nil))
	ctx := context.Background()
	activeBefore := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(activeBefore) })
	clientCtx, cancelClient := context.WithCancel(ctx)
	t.Cleanup(cancelClient)
	client := &Client{
		ID:     "client-1",
		UserID: "user",
		Hub:    h,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		Conn:   &recordingSession{},
		ctx:    clientCtx,
		cancel: cancelClient,
	}
	h.handleRegister(ctx, client)
	t.Cleanup(func() { h.handleUnregister(ctx, client) })
	oldUnmarshal := hubJSONUnmarshalFunc
	oldMarshal := hubJSONMarshalFunc
	oldHMACWrite := hmacWriteFunc
	t.Cleanup(func() {
		hubJSONUnmarshalFunc = oldUnmarshal
		hubJSONMarshalFunc = oldMarshal
		hmacWriteFunc = oldHMACWrite
	})

	hubJSONUnmarshalFunc = func([]byte, any) error { panic("synthetic decoder panic") }
	assert.NotPanics(t, func() {
		h.handleChat(ctx)(&nats.Msg{Subject: "chat.room", Data: []byte(`{"type":"message"}`)})
		h.handleNotifications(ctx)(&nats.Msg{Subject: "notifications.user", Data: []byte(`{"type":"message"}`)})
		h.handleCacheInvalidation(ctx)(&nats.Msg{Subject: "cache.invalidate", Data: []byte(`{"data":{},"signature":""}`)})
		h.handleControlMessage(ctx)(&nats.Msg{Subject: "ws_hub.control", Data: []byte(`{"data":{},"signature":""}`)})
	})

	hubJSONUnmarshalFunc = json.Unmarshal
	oldAck := jetStreamAckFunc
	oldTerm := jetStreamTermFunc
	var ackCalls, termCalls int
	t.Cleanup(func() {
		jetStreamAckFunc = oldAck
		jetStreamTermFunc = oldTerm
	})
	jetStreamAckFunc = func(*nats.Msg) error { ackCalls++; return nil }
	jetStreamTermFunc = func(*nats.Msg) error { termCalls++; return nil }

	cachePayload := signedInvalidationPayload(t, secret, invalidationData{
		RoomID: "22222222-2222-2222-2222-222222222222",
		UserID: "11111111-1111-1111-1111-111111111111",
	})
	controlPayload := signedControlPayload(t, secret, testControlData{Action: "disconnect", UserID: "user"})
	cases := []struct {
		name         string
		setup        func()
		subject      string
		payload      []byte
		handler      nats.MsgHandler
		expectedTerm int
		expectedLogs []string
	}{
		{
			name: "cache invalidation marshal failure",
			setup: func() {
				hubJSONMarshalFunc = func(any) ([]byte, error) { return nil, errors.New("synthetic marshal failure") }
				hmacWriteFunc = oldHMACWrite
			},
			subject:      "cache.invalidate",
			payload:      cachePayload,
			handler:      h.handleCacheInvalidation(ctx),
			expectedTerm: 1,
			expectedLogs: []string{"Failed to marshal validation data", "synthetic marshal failure"},
		},
		{
			name: "control marshal failure",
			setup: func() {
				hubJSONMarshalFunc = func(any) ([]byte, error) { return nil, errors.New("synthetic marshal failure") }
				hmacWriteFunc = oldHMACWrite
			},
			subject:      "ws_hub.control",
			payload:      controlPayload,
			handler:      h.handleControlMessage(ctx),
			expectedTerm: 0,
			expectedLogs: []string{"Failed to marshal control payload data for HMAC verification", "synthetic marshal failure"},
		},
		{
			name: "cache invalidation HMAC write failure",
			setup: func() {
				hubJSONMarshalFunc = json.Marshal
				hmacWriteFunc = func(hash.Hash, []byte) (int, error) { return 0, errors.New("synthetic HMAC write failure") }
			},
			subject:      "cache.invalidate",
			payload:      cachePayload,
			handler:      h.handleCacheInvalidation(ctx),
			expectedTerm: 1,
			expectedLogs: []string{"Failed to write data to HMAC", "synthetic HMAC write failure"},
		},
		{
			name: "control HMAC write failure",
			setup: func() {
				hubJSONMarshalFunc = json.Marshal
				hmacWriteFunc = func(hash.Hash, []byte) (int, error) { return 0, errors.New("synthetic HMAC write failure") }
			},
			subject:      "ws_hub.control",
			payload:      controlPayload,
			handler:      h.handleControlMessage(ctx),
			expectedTerm: 0,
			expectedLogs: []string{"Failed to write data to HMAC", "synthetic HMAC write failure"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			logBuf.Reset()
			ackCalls, termCalls = 0, 0
			invalidationsBefore := testutil.ToFloat64(CacheInvalidationsTotal)
			revocationsBefore := testutil.ToFloat64(SessionsRevokedTotal)
			tc.setup()

			tc.handler(&nats.Msg{Subject: tc.subject, Data: tc.payload})

			assert.Equal(t, tc.expectedTerm, termCalls)
			assert.Zero(t, ackCalls)
			assert.Empty(t, auth.calls())
			h.mu.RLock()
			_, connected := h.Clients[client.ID]
			h.mu.RUnlock()
			assert.True(t, connected)
			assert.Equal(t, invalidationsBefore, testutil.ToFloat64(CacheInvalidationsTotal))
			assert.Equal(t, revocationsBefore, testutil.ToFloat64(SessionsRevokedTotal))
			logged := logBuf.String()
			for _, expected := range tc.expectedLogs {
				assert.Contains(t, logged, expected)
			}
		})
	}

	h.DisconnectUser("", 4401, "ignored")
}

func TestHubHandleRegister_LogsConnectionCloseFailureAtCapacity(t *testing.T) {
	h := setupTestHub()
	h.maxClients = 1
	h.Clients["existing"] = &Client{}
	c := &Client{ID: "rejected", Send: make(chan []byte, 1), Conn: &recordingSession{closeErr: errors.New("close failed")}}
	h.handleRegister(context.Background(), c)
	_, open := <-c.Send
	assert.False(t, open)
}

func TestHubLimiterCleanup_DefaultIntervalAndPanicRecovery(t *testing.T) {
	h := setupTestHub()
	h.limiterCleanupInterval = 0
	ctx, cancel := context.WithCancel(context.Background())
	h.StartLimiterCleanup(ctx)
	time.Sleep(5 * time.Millisecond)
	cancel()

	h.limiterCleanupInterval = time.Millisecond
	h.msgLimiters.Store("orphan", "valid-key-type")
	ctx, cancel = context.WithCancel(context.Background())
	h.StartLimiterCleanup(ctx)
	require.Eventually(t, func() bool {
		_, loaded := h.msgLimiters.Load("orphan")
		return !loaded
	}, time.Second, time.Millisecond)
	cancel()

	panicHub := setupTestHub()
	panicHub.limiterCleanupInterval = time.Millisecond
	panicHub.msgLimiters.Store(123, "wrong-key-type")
	panicCtx, panicCancel := context.WithCancel(context.Background())
	panicHub.StartLimiterCleanup(panicCtx)
	time.Sleep(20 * time.Millisecond)
	panicCancel()
}

func TestHubStop_CancelsLifecycleAndJWKS(t *testing.T) {
	h := setupTestHub()
	ctx := context.Background()
	done := make(chan struct{})
	go func() { h.Run(ctx); close(done) }()
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)
	cancelled := false
	h.jwksCacheCancel = func() { cancelled = true }
	h.StartLimiterCleanup(context.Background())
	h.Stop()
	assert.True(t, cancelled)
	assert.Nil(t, h.limiterCancel)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("hub run loop did not stop")
	}
}

func TestSubscribeToNATS_CoreSubscriptionFailuresAndRotationCallback(t *testing.T) {
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	for _, subject := range []string{"notifications.*", "ws_hub.control"} {
		t.Run(subject, func(t *testing.T) {
			oldSubscribe := coreNATSSubscribeFunc
			t.Cleanup(func() { coreNATSSubscribeFunc = oldSubscribe })
			coreNATSSubscribeFunc = func(conn *nats.Conn, candidate string, handler nats.MsgHandler) (*nats.Subscription, error) {
				if candidate == subject {
					return nil, errors.New("scripted subscription failure")
				}
				return conn.Subscribe(candidate, handler)
			}
			h := setupTestHub()
			h.Nats = nc
			err := h.SubscribeToNATS(context.Background())
			assert.Error(t, err)
			h.Stop()
		})
	}

	t.Run("keys rotation subscription failure is advisory", func(t *testing.T) {
		oldSubscribe := coreNATSSubscribeFunc
		t.Cleanup(func() { coreNATSSubscribeFunc = oldSubscribe })
		coreNATSSubscribeFunc = func(conn *nats.Conn, subject string, handler nats.MsgHandler) (*nats.Subscription, error) {
			if subject == "keys.rotated" {
				return nil, errors.New("rotation subscription unavailable")
			}
			return conn.Subscribe(subject, handler)
		}
		h := setupTestHub()
		h.Nats = nc
		require.NoError(t, h.SubscribeToNATS(context.Background()))
		h.Stop()
	})

	t.Run("keys rotation callback", func(t *testing.T) {
		oldSubscribe := coreNATSSubscribeFunc
		previousRefresh := _lastJWKSForceRefreshUnix.Load()
		t.Cleanup(func() {
			coreNATSSubscribeFunc = oldSubscribe
			_lastJWKSForceRefreshUnix.Store(previousRefresh)
		})
		var rotationHandler nats.MsgHandler
		coreNATSSubscribeFunc = func(conn *nats.Conn, subject string, handler nats.MsgHandler) (*nats.Subscription, error) {
			if subject == "keys.rotated" {
				rotationHandler = handler
			}
			return conn.Subscribe(subject, handler)
		}
		var hits atomic.Int32
		jwksServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"keys":[]}`))
		}))
		t.Cleanup(jwksServer.Close)

		var logBuf lockedLifecycleLogBuffer
		h := setupTestHub()
		t.Cleanup(h.Stop)
		h.Nats = nc
		h.Logger = slog.New(slog.NewTextHandler(&logBuf, nil))
		require.NoError(t, h.SetupJWKS(context.Background(), jwksServer.URL))
		hits.Store(0)
		logBuf.Reset()
		_lastJWKSForceRefreshUnix.Store(0)

		require.NoError(t, h.SubscribeToNATS(context.Background()))
		require.NotNil(t, rotationHandler)
		rotationHandler(&nats.Msg{})
		assert.Equal(t, 1, strings.Count(logBuf.String(), "JWKS rotation event received"))
		h.Stop()

		assert.GreaterOrEqual(t, hits.Load(), int32(1))
		assert.Equal(t, 1, strings.Count(logBuf.String(), "JWKS rotation event received"))

		hitsAfterStop := hits.Load()
		rotationHandler(&nats.Msg{})
		assert.Equal(t, hitsAfterStop, hits.Load())
		assert.Equal(t, 1, strings.Count(logBuf.String(), "JWKS rotation event received"))
	})
}

type lockedLifecycleLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedLifecycleLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedLifecycleLogBuffer) Reset() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf.Reset()
}

func (b *lockedLifecycleLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestStop_WaitsForInFlightNATSCallback(t *testing.T) {
	h := setupTestHub()
	entered := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseCallback := func() { releaseOnce.Do(func() { close(release) }) }

	callbackDone := make(chan struct{})
	go func() {
		defer close(callbackDone)
		h.runNATSCallbackWithPanicRecovery(context.Background(), &nats.Msg{}, "cache.invalidate", func() {
			close(entered)
			<-release
		})
	}()

	enterTimer := time.NewTimer(2 * time.Second)
	defer enterTimer.Stop()
	select {
	case <-entered:
	case <-enterTimer.C:
		releaseCallback()
		<-callbackDone
		t.Fatal("timed out waiting for NATS callback to start")
	}

	stopDone := make(chan struct{})
	go func() {
		defer close(stopDone)
		h.Stop()
	}()

	t.Cleanup(func() {
		releaseCallback()
		cbTimer := time.NewTimer(2 * time.Second)
		defer cbTimer.Stop()
		select {
		case <-callbackDone:
		case <-cbTimer.C:
			t.Error("NATS callback did not exit during cleanup")
		}
		stTimer := time.NewTimer(2 * time.Second)
		defer stTimer.Stop()
		select {
		case <-stopDone:
		case <-stTimer.C:
			t.Error("Stop did not exit during cleanup")
		}
	})

	holdTimer := time.NewTimer(100 * time.Millisecond)
	defer holdTimer.Stop()
	select {
	case <-stopDone:
		t.Fatal("Stop returned while a NATS callback was still in flight")
	case <-holdTimer.C:
	}

	releaseCallback()

	stopTimer := time.NewTimer(2 * time.Second)
	defer stopTimer.Stop()
	select {
	case <-stopDone:
	case <-stopTimer.C:
		t.Fatal("Stop did not return after the in-flight NATS callback completed")
	}

	callbackTimer := time.NewTimer(2 * time.Second)
	defer callbackTimer.Stop()
	select {
	case <-callbackDone:
	case <-callbackTimer.C:
		t.Fatal("in-flight NATS callback did not return after release")
	}

	h.runNATSCallbackWithPanicRecovery(context.Background(), &nats.Msg{}, "cache.invalidate", func() {
		t.Fatal("NATS callback must not run after Stop")
	})
}

func TestStop_WaitsForNATSSubscriptionClosed(t *testing.T) {
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	sub, err := nc.Subscribe("cache.invalidate", func(*nats.Msg) {})
	require.NoError(t, err)
	require.True(t, sub.IsValid())

	h := setupTestHub()
	h.subsMu.Lock()
	h.subs = append(h.subs, sub)
	h.subsMu.Unlock()

	h.Stop()

	assert.False(t, sub.IsValid(), "subscription must be closed before Stop returns")
}

func TestStop_TimesOutWaitingForNATSSubscriptionDrain(t *testing.T) {
	oldTimeout := natsDrainTimeout
	natsDrainTimeout = 20 * time.Millisecond
	t.Cleanup(func() { natsDrainTimeout = oldTimeout })

	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	entered := make(chan struct{})
	release := make(chan struct{})
	var enterOnce, releaseOnce sync.Once
	releaseCallback := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(releaseCallback)

	sub, err := nc.Subscribe("drain.timeout", func(*nats.Msg) {
		enterOnce.Do(func() { close(entered) })
		<-release
	})
	require.NoError(t, err)
	require.NoError(t, nc.Publish("drain.timeout", []byte("one")))
	require.NoError(t, nc.Publish("drain.timeout", []byte("two")))
	require.NoError(t, nc.Flush())

	enterTimer := time.NewTimer(2 * time.Second)
	defer enterTimer.Stop()
	select {
	case <-entered:
	case <-enterTimer.C:
		t.Fatal("timed out waiting for NATS message handler to start")
	}
	require.Eventually(t, func() bool {
		pending, _, err := sub.Pending()
		return err == nil && pending >= 1
	}, 2*time.Second, time.Millisecond)

	var logBuf bytes.Buffer
	h := setupTestHub()
	h.Logger = slog.New(slog.NewTextHandler(&logBuf, nil))
	h.subsMu.Lock()
	h.subs = append(h.subs, sub)
	h.subsMu.Unlock()

	h.Stop()

	assert.Contains(t, logBuf.String(), "NATS subscription drain timed out")
	releaseCallback()
	closed := sub.StatusChanged(nats.SubscriptionClosed)
	closeTimer := time.NewTimer(2 * time.Second)
	defer closeTimer.Stop()
	select {
	case <-closed:
	case <-closeTimer.C:
		t.Fatal("subscription did not close after releasing blocked handler")
	}
}

func TestStop_TimesOutWaitingForInFlightNATSCallback(t *testing.T) {
	oldTimeout := natsDrainTimeout
	natsDrainTimeout = 20 * time.Millisecond
	t.Cleanup(func() { natsDrainTimeout = oldTimeout })

	var logBuf bytes.Buffer
	h := setupTestHub()
	h.Logger = slog.New(slog.NewTextHandler(&logBuf, nil))

	entered := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseCallback := func() { releaseOnce.Do(func() { close(release) }) }

	callbackDone := make(chan struct{})
	go func() {
		defer close(callbackDone)
		h.runNATSCallbackWithPanicRecovery(context.Background(), &nats.Msg{}, "cache.invalidate", func() {
			close(entered)
			<-release
		})
	}()
	t.Cleanup(func() {
		releaseCallback()
		cbTimer := time.NewTimer(2 * time.Second)
		defer cbTimer.Stop()
		select {
		case <-callbackDone:
		case <-cbTimer.C:
			t.Error("NATS callback did not exit during cleanup")
		}
	})

	enterTimer := time.NewTimer(2 * time.Second)
	defer enterTimer.Stop()
	select {
	case <-entered:
	case <-enterTimer.C:
		t.Fatal("timed out waiting for NATS callback to start")
	}

	h.Stop()

	assert.Contains(t, logBuf.String(), "Timed out waiting for in-flight NATS callbacks")
	h.natsCallbackMu.Lock()
	idle := h.natsCallbacksIdle
	h.natsCallbackMu.Unlock()
	require.NotNil(t, idle)
	select {
	case <-idle:
		t.Fatal("natsCallbacksIdle closed while a NATS callback was still in flight")
	default:
	}

	releaseCallback()
	callbackTimer := time.NewTimer(2 * time.Second)
	defer callbackTimer.Stop()
	select {
	case <-callbackDone:
	case <-callbackTimer.C:
		t.Fatal("in-flight NATS callback did not return after release")
	}

	idleTimer := time.NewTimer(2 * time.Second)
	defer idleTimer.Stop()
	select {
	case <-idle:
	case <-idleTimer.C:
		t.Fatal("natsCallbacksIdle did not close after the in-flight NATS callback finished")
	}
	h.natsCallbackMu.Lock()
	remainingIdle := h.natsCallbacksIdle
	remainingActive := h.natsCallbacksActive
	h.natsCallbackMu.Unlock()
	assert.Nil(t, remainingIdle)
	assert.Zero(t, remainingActive)
}

func TestStartAdmissionWatcher_CleansFinishedWatchersAndCancelsActiveOnStop(t *testing.T) {
	h := setupTestHub()
	t.Cleanup(h.Stop)
	ctx := context.Background()

	for range 1000 {
		h.startAdmissionWatcher(ctx, func(context.Context) {})
	}
	h.admissionWatchWG.Wait()

	h.lifecycleMu.Lock()
	finishedCount := len(h.admissionWatchCancels)
	h.lifecycleMu.Unlock()
	assert.Zero(t, finishedCount)

	started := make(chan struct{})
	canceled := make(chan struct{})
	h.startAdmissionWatcher(ctx, func(watchCtx context.Context) {
		close(started)
		<-watchCtx.Done()
		close(canceled)
	})

	startTimer := time.NewTimer(2 * time.Second)
	defer startTimer.Stop()
	select {
	case <-started:
	case <-startTimer.C:
		t.Fatal("timed out waiting for admission watcher to start")
	}

	h.Stop()

	cancelTimer := time.NewTimer(2 * time.Second)
	defer cancelTimer.Stop()
	select {
	case <-canceled:
	case <-cancelTimer.C:
		t.Fatal("timed out waiting for admission watcher to cancel on Stop")
	}

	h.lifecycleMu.Lock()
	afterStopCount := len(h.admissionWatchCancels)
	h.lifecycleMu.Unlock()
	assert.Zero(t, afterStopCount)
}

func TestDrainSubscriptions_IgnoresNilSubscription(t *testing.T) {
	var logs bytes.Buffer
	h := setupTestHub()
	h.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
	assert.NotPanics(t, func() { h.drainSubscriptions(context.Background(), []*nats.Subscription{nil}) })
	assert.Empty(t, logs.String())
}
