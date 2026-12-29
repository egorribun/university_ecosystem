package hub

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func contractChatJSMsg(seq uint64) *nats.Msg {
	return &nats.Msg{
		Subject: "chat.room-contract",
		Reply:   fmt.Sprintf("$JS.ACK.CHAT_EVENTS.ws-hub-chat.1.%d.%d.1700000000000000000.0", seq, seq),
		Data:    []byte(`{"type":"new_message","room":"room-contract","payload":{"type":"new_message","chat_id":"room-contract","content":"hi"}}`),
		Sub:     &nats.Subscription{},
	}
}

func contractNotifJSMsg(seq uint64) *nats.Msg {
	return &nats.Msg{
		Subject: "notifications.user-contract",
		Reply:   fmt.Sprintf("$JS.ACK.NOTIFICATIONS_EVENTS.ws-hub-notif.1.%d.%d.1700000000000000000.0", seq, seq),
		Data:    []byte(`{"type":"notification","to":"user-contract","payload":{"id":"n-1"}}`),
		Sub:     &nats.Subscription{},
	}
}

func TestHandleNATSCallbackPanic_TracksChatSeqOnly(t *testing.T) {
	oldTerm, oldNak := jetStreamTermFunc, jetStreamNakFunc
	t.Cleanup(func() {
		jetStreamTermFunc = oldTerm
		jetStreamNakFunc = oldNak
	})

	t.Run("term failure marks chat seq pending without clearing it", func(t *testing.T) {
		jetStreamTermFunc = func(*nats.Msg) error { return errors.New("term unavailable") }
		jetStreamNakFunc = func(*nats.Msg, time.Duration) error { return nil }

		h := setupTestHub()
		h.recordChatStreamSeq(20)

		h.handleNATSCallbackPanicFor(t.Context(), contractChatJSMsg(15), "chat", nil)
		assert.Equal(t, uint64(14), h.effectiveLastChatSeq())

		h.handleNATSCallbackPanicFor(t.Context(), contractNotifJSMsg(10), "notifications", nil)
		assert.Equal(t, uint64(14), h.effectiveLastChatSeq())
	})

	t.Run("term success advances chat seq only", func(t *testing.T) {
		jetStreamTermFunc = func(*nats.Msg) error { return nil }

		h := setupTestHub()
		h.handleNATSCallbackPanicFor(t.Context(), contractNotifJSMsg(30), "notifications", nil)
		assert.Equal(t, uint64(0), h.effectiveLastChatSeq())

		h.handleNATSCallbackPanicFor(t.Context(), contractChatJSMsg(30), "chat", nil)
		assert.Equal(t, uint64(30), h.effectiveLastChatSeq())
	})
}

func TestVerifyResumeToken_RejectsWhenReplayPermanentlyDisabled(t *testing.T) {
	h := setupTestHub()
	enableContractReplay(t, h)
	t.Cleanup(h.Stop)

	token, err := h.issueResumeToken("user-a", "room-a", h.streamChat, 11)
	require.NoError(t, err)

	h.chatReplayPermanentlyDisabled.Store(true)
	seq, err := h.verifyResumeToken(token, "user-a", "room-a")
	assert.Zero(t, seq)
	require.EqualError(t, err, "resume replay is disabled after stream recreation")
}

func TestFailRoomClientsList_LogsTransportCloseError(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baseline) })

	var logs lockedLogBuffer
	h := newPerUserLimitTestHub(t, slog.New(slog.NewJSONHandler(&logs, nil)), nil)
	client := newStalledTestClient(t, h, "fail-list-client", "user-fail-list", 1, &recordingSession{closeErr: errors.New("close failed")})
	h.handleRegister(t.Context(), client)

	h.failRoomClientsList([]*Client{client})
	assert.Contains(t, logs.String(), "Failed to close replay session")
}

func TestScheduleFailRoomClients_CloseReasonAndImmediateCancel(t *testing.T) {
	t.Run("stopped hub without run context sends resynchronization reason", func(t *testing.T) {
		baseline := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(baseline) })

		h := setupTestHub()
		t.Cleanup(h.Stop)
		sess := newBlockingCloseSession()
		sess.release()
		client := newStalledTestClient(t, h, "sync-resync-client", "user-sync-resync", 1, sess)
		h.handleRegister(t.Context(), client)
		client.JoinRoom("room-sync-reason")

		h.lifecycleMu.Lock()
		h.stopped.Store(true)
		h.ctx = nil
		h.lifecycleMu.Unlock()

		h.scheduleFailRoomClients("room-sync-reason")
		assert.Equal(t, websocket.CloseTryAgainLater, sess.closeCode())
		assert.Equal(t, "room resynchronization required", sess.closeReason())
	})

	t.Run("live hub cancels client and replays before sessionGate clears and sends resynchronization reason", func(t *testing.T) {
		baseline := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(baseline) })

		h := setupTestHub()
		t.Cleanup(h.Stop)
		sess := newBlockingCloseSession()
		sess.release()
		client := newStalledTestClient(t, h, "live-resync-client", "user-live-resync", 1, sess)
		h.handleRegister(t.Context(), client)
		client.JoinRoom("room-live-reason")

		replayCtx, replayCancel := context.WithCancel(t.Context())
		t.Cleanup(replayCancel)
		client.replayMu.Lock()
		client.replays = map[string]*roomReplayState{
			"room-live-reason": {ctx: replayCtx, cancel: replayCancel, buffered: make(map[uint64][]byte)},
		}
		client.replayMu.Unlock()

		client.sessionGate.RLock()
		unlocked := false
		unlockGate := func() {
			if !unlocked {
				client.sessionGate.RUnlock()
				unlocked = true
			}
		}
		t.Cleanup(unlockGate)

		h.scheduleFailRoomClients("room-live-reason")
		assert.Error(t, client.ctx.Err())
		assert.Error(t, replayCtx.Err())

		unlockGate()
		h.clientEvictionWG.Wait()
		assert.Equal(t, websocket.CloseTryAgainLater, sess.closeCode())
		assert.Equal(t, "room resynchronization required", sess.closeReason())
	})
}

func TestRejectRegistration_ClosesSynchronouslyForUnstartedOrStoppedHub(t *testing.T) {
	t.Run("unstarted non-stopped hub closes synchronously", func(t *testing.T) {
		h := setupTestHub()
		t.Cleanup(h.Stop)
		sess := newBlockingWriteSession(false)
		client := newStalledTestClient(t, h, "unstarted-reject", "user-unstarted", 1, sess)
		baselineGoroutines := testutil.ToFloat64(ActiveGoroutines)

		h.rejectRegistration(t.Context(), client, websocket.ClosePolicyViolation, "max connections per user reached", "")

		select {
		case <-sess.closed:
		default:
			t.Fatal("unstarted hub must close rejected transport synchronously")
		}
		assert.Equal(t, baselineGoroutines, testutil.ToFloat64(ActiveGoroutines))
	})

	t.Run("stopped hub with runStarted true closes synchronously", func(t *testing.T) {
		h := setupTestHub()
		t.Cleanup(h.Stop)
		h.lifecycleMu.Lock()
		h.runStarted = true
		h.stopped.Store(true)
		h.lifecycleMu.Unlock()

		sess := newBlockingWriteSession(false)
		client := newStalledTestClient(t, h, "stopped-started-reject", "user-stopped-started", 1, sess)
		baselineGoroutines := testutil.ToFloat64(ActiveGoroutines)

		h.rejectRegistration(t.Context(), client, websocket.ClosePolicyViolation, "max connections per user reached", "")

		select {
		case <-sess.closed:
		default:
			t.Fatal("stopped hub must close rejected transport synchronously even when runStarted is true")
		}
		assert.Equal(t, baselineGoroutines, testutil.ToFloat64(ActiveGoroutines))
	})
}

func TestRejectRegistration_LogsCloseFailuresForMaxClientsAndShutdown(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baseline) })

	t.Run("max clients close failure logs exact message", func(t *testing.T) {
		var logs lockedLogBuffer
		h := newPerUserLimitTestHub(t, slog.New(slog.NewJSONHandler(&logs, nil)), &config.Config{
			MaxClients:          1,
			BroadcastBufferSize: 4,
			BroadcastWorkers:    1,
		})
		first := newStalledTestClient(t, h, "cap-first", "user-cap-1", 1, &recordingSession{})
		h.handleRegister(t.Context(), first)

		second := newStalledTestClient(t, h, "cap-second", "user-cap-2", 1, &recordingSession{closeErr: errors.New("close failed")})
		h.handleRegister(t.Context(), second)

		assert.Contains(t, logs.String(), "Failed to close connection after max connections")
	})

	t.Run("hub shutdown close failure logs exact message", func(t *testing.T) {
		var logs lockedLogBuffer
		h := newPerUserLimitTestHub(t, slog.New(slog.NewJSONHandler(&logs, nil)), &config.Config{
			MaxClients:          10,
			BroadcastBufferSize: 4,
			BroadcastWorkers:    1,
		})
		h.stopped.Store(true)

		client := newStalledTestClient(t, h, "shut-reject", "user-shut", 1, &recordingSession{closeErr: errors.New("close failed")})
		h.handleRegister(t.Context(), client)

		assert.Contains(t, logs.String(), "Failed to close connection after hub shutdown")
	})
}

func TestHandleRegister_EmptyUserIDExemptAndGlobalCapTakesPrecedence(t *testing.T) {
	t.Run("empty user id is exempt from per-user limit", func(t *testing.T) {
		baseline := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(baseline) })

		h := newPerUserLimitTestHub(t, nil, &config.Config{
			MaxClients:            10,
			MaxConnectionsPerUser: 1,
			BroadcastBufferSize:   4,
			BroadcastWorkers:      1,
		})
		first := newStalledTestClient(t, h, "anon-1", "", 1, &recordingSession{})
		second := newStalledTestClient(t, h, "anon-2", "", 1, &recordingSession{})

		h.handleRegister(t.Context(), first)
		h.handleRegister(t.Context(), second)

		h.mu.RLock()
		count := len(h.Clients)
		h.mu.RUnlock()
		assert.Equal(t, 2, count)
	})

	t.Run("global maxClients fires before per-user limit", func(t *testing.T) {
		baseline := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(baseline) })
		beforePerUser := testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("max_connections_per_user"))

		h := newPerUserLimitTestHub(t, nil, &config.Config{
			MaxClients:            1,
			MaxConnectionsPerUser: 1,
			BroadcastBufferSize:   4,
			BroadcastWorkers:      1,
		})
		first := newStalledTestClient(t, h, "g1", "same-user", 1, &recordingSession{})
		h.handleRegister(t.Context(), first)

		sess2 := newBlockingCloseSession()
		sess2.release()
		second := newStalledTestClient(t, h, "g2", "same-user", 1, sess2)
		h.handleRegister(t.Context(), second)

		assert.Equal(t, beforePerUser, testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("max_connections_per_user")))
		assert.Zero(t, sess2.closeCode())
		assert.Empty(t, sess2.closeReason())
		h.mu.RLock()
		count := len(h.Clients)
		h.mu.RUnlock()
		assert.Equal(t, 1, count)
	})
}

func TestScheduleClientEviction_CancelsReplayImmediatelyAndSetsCloseReason(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baseline) })

	h := setupTestHub()
	t.Cleanup(h.Stop)
	sess := newBlockingCloseSession()
	sess.release()
	client := newStalledTestClient(t, h, "evict-reason-client", "user-evict-reason", 1, sess)
	h.handleRegister(t.Context(), client)

	replayCtx, replayCancel := context.WithCancel(t.Context())
	t.Cleanup(replayCancel)
	client.replayMu.Lock()
	client.replays = map[string]*roomReplayState{
		"r": {ctx: replayCtx, cancel: replayCancel, buffered: make(map[uint64][]byte)},
	}
	client.replayMu.Unlock()

	client.writeMu.Lock()
	unlocked := false
	unlockWrite := func() {
		if !unlocked {
			client.writeMu.Unlock()
			unlocked = true
		}
	}
	t.Cleanup(unlockWrite)

	h.scheduleClientEviction(client)
	assert.Error(t, client.ctx.Err())
	assert.Error(t, replayCtx.Err())

	unlockWrite()
	h.clientEvictionWG.Wait()
	assert.Equal(t, websocket.CloseTryAgainLater, sess.closeCode())
	assert.Equal(t, "slow client evicted", sess.closeReason())
}

func TestSubscribeToNATS_ResetsReplayDisabledIncarnationAndChatSeq(t *testing.T) {
	oldJS := jetStreamContextFunc
	t.Cleanup(func() { jetStreamContextFunc = oldJS })
	jetStreamContextFunc = func(*nats.Conn) (nats.JetStreamContext, error) {
		return nil, errors.New("jetstream unavailable")
	}

	h := setupTestHub()
	h.Nats = &nats.Conn{}
	h.enableJetStream = true
	enableContractReplay(t, h)
	t.Cleanup(h.Stop)

	token, err := h.issueResumeToken("u", "r", h.streamChat, 12)
	require.NoError(t, err)
	h.chatReplayPermanentlyDisabled.Store(true)
	h.recordChatStreamSeq(25)
	h.recordChatStreamSeqNakFor(10, nil)

	require.Error(t, h.SubscribeToNATS(t.Context()))
	assert.False(t, h.chatReplayPermanentlyDisabled.Load())
	assert.Empty(t, h.currentChatStreamIncarnation())
	_, verifyErr := h.verifyResumeToken(token, "u", "r")
	require.EqualError(t, verifyErr, "resume tokens are unavailable")
	assert.Zero(t, h.effectiveLastChatSeq())
	h.recordChatStreamSeq(12)
	assert.Equal(t, uint64(12), h.effectiveLastChatSeq())
}

func TestSubscribeJetStreamChatAndNotifications_RecordsLastSeqAndConsumerOptions(t *testing.T) {
	server := newMockNatsServer(t)
	var mu sync.Mutex
	createdConfigs := make(map[string]map[string]any)
	server.jetStreamResponder = func(subject string, payload []byte) []byte {
		switch {
		case subject == "$JS.API.STREAM.INFO.CHAT_EVENTS":
			return []byte(`{"type":"io.nats.jetstream.api.v1.stream_info_response","config":{"name":"CHAT_EVENTS","subjects":["chat.*"]},"created":"2026-12-01T08:00:00Z","state":{"messages":42,"bytes":100,"first_seq":1,"last_seq":42,"consumer_count":0}}`)
		case subject == "$JS.API.STREAM.NAMES":
			var req struct {
				Subject string `json:"subject"`
			}
			if err := json.Unmarshal(payload, &req); err != nil {
				return []byte(`{"type":"io.nats.jetstream.api.v1.stream_names_response","error":{"code":400,"description":"bad request"}}`)
			}
			stream := "CHAT_EVENTS"
			if req.Subject == "notifications.*" {
				stream = "NOTIFICATIONS_EVENTS"
			}
			return []byte(`{"type":"io.nats.jetstream.api.v1.stream_names_response","total":1,"offset":0,"limit":1024,"streams":["` + stream + `"]}`)
		case strings.HasPrefix(subject, "$JS.API.CONSUMER.CREATE."):
			var req struct {
				StreamName string          `json:"stream_name"`
				Config     json.RawMessage `json:"config"`
			}
			if err := json.Unmarshal(payload, &req); err != nil {
				return []byte(`{"type":"io.nats.jetstream.api.v1.consumer_create_response","error":{"code":400,"description":"bad request"}}`)
			}
			var cfg map[string]any
			if err := json.Unmarshal(req.Config, &cfg); err != nil {
				return []byte(`{"type":"io.nats.jetstream.api.v1.consumer_create_response","error":{"code":400,"description":"bad config"}}`)
			}
			mu.Lock()
			createdConfigs[req.StreamName] = cfg
			mu.Unlock()
			resp, err := json.Marshal(map[string]any{
				"type":        "io.nats.jetstream.api.v1.consumer_create_response",
				"stream_name": req.StreamName,
				"name":        "ephemeral-test",
				"created":     "2026-12-01T08:00:00Z",
				"config":      req.Config,
			})
			if err != nil {
				return []byte(`{"type":"io.nats.jetstream.api.v1.consumer_create_response","error":{"code":500,"description":"marshal failed"}}`)
			}
			return resp
		case strings.HasPrefix(subject, "$JS.API.CONSUMER.DELETE."):
			return []byte(`{"type":"io.nats.jetstream.api.v1.consumer_delete_response","success":true}`)
		default:
			return []byte(`{"type":"io.nats.jetstream.api.v1.consumer_create_response","error":{"code":404,"err_code":10059,"description":"unexpected JetStream request"}}`)
		}
	}

	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)
	js, err := nc.JetStream()
	require.NoError(t, err)

	h := setupTestHub()
	h.Nats = nc
	h.js = js
	h.enableJetStream = true
	h.internalSecret = strings.Repeat("s", 32)
	t.Cleanup(h.Stop)

	chatSub, notifSub, err := h.subscribeJetStreamChatAndNotifications(t.Context())
	require.NoError(t, err)
	t.Cleanup(func() {
		assert.NoError(t, chatSub.Unsubscribe())
		assert.NoError(t, notifSub.Unsubscribe())
	})

	assert.Equal(t, uint64(42), h.effectiveLastChatSeq())
	assert.Equal(t, "2026-12-01T08:00:00Z", h.currentChatStreamIncarnation())
	assert.True(t, h.chatReplayAvailable.Load())

	mu.Lock()
	defer mu.Unlock()
	for _, stream := range []string{"CHAT_EVENTS", "NOTIFICATIONS_EVENTS"} {
		cfg, ok := createdConfigs[stream]
		require.True(t, ok, "missing consumer create request for %s", stream)
		assert.Equal(t, "new", cfg["deliver_policy"], stream)
		assert.Equal(t, "explicit", cfg["ack_policy"], stream)
	}
}

func TestStoppedHubCallbacks_IgnoreDuplicatesAndMalformedInFlight(t *testing.T) {
	oldAck, oldUnmarshal := jetStreamAckFunc, hubJSONUnmarshalFunc
	t.Cleanup(func() {
		jetStreamAckFunc = oldAck
		hubJSONUnmarshalFunc = oldUnmarshal
	})

	t.Run("stopped hub ignores duplicate chat message", func(t *testing.T) {
		var acks int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }

		h := setupTestHub()
		h.enableJetStream = true
		h.dedupCache.Add("dup-chat", time.Now())
		h.Stop()

		msg := contractChatJSMsg(56)
		msg.Header = nats.Header{"Nats-Msg-Id": []string{"dup-chat"}}
		beforeDedup := testutil.ToFloat64(JetStreamDedupHitsTotal)

		h.handleChatDeliveryFor(t.Context(), h.enableJetStream, nil)(msg)

		assert.Zero(t, acks)
		assert.Equal(t, beforeDedup, testutil.ToFloat64(JetStreamDedupHitsTotal))
		assert.Zero(t, h.effectiveLastChatSeq())
	})

	t.Run("stopped hub ignores duplicate notification", func(t *testing.T) {
		var acks int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }

		h := setupTestHub()
		h.enableJetStream = true
		h.dedupCache.Add("dup-notif", time.Now())
		h.Stop()

		msg := contractNotifJSMsg(58)
		msg.Header = nats.Header{"Nats-Msg-Id": []string{"dup-notif"}}
		beforeDedup := testutil.ToFloat64(JetStreamDedupHitsTotal)

		h.handleNotifications(t.Context())(msg)

		assert.Zero(t, acks)
		assert.Equal(t, beforeDedup, testutil.ToFloat64(JetStreamDedupHitsTotal))
	})

	t.Run("chat malformed unmarshal racing stop does not ack or advance seq", func(t *testing.T) {
		var acks int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
		h := setupTestHub()
		hubJSONUnmarshalFunc = func([]byte, any) error {
			h.stopped.Store(true)
			return errors.New("malformed")
		}

		h.processChatDeliveryFor(t.Context(), contractChatJSMsg(57), true, nil)

		assert.Zero(t, acks)
		assert.Zero(t, h.effectiveLastChatSeq())
	})

	t.Run("notification malformed unmarshal racing stop does not ack", func(t *testing.T) {
		var acks int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
		h := setupTestHub()
		hubJSONUnmarshalFunc = func([]byte, any) error {
			h.stopped.Store(true)
			return errors.New("malformed")
		}

		got, valid := h.decodeNotification(t.Context(), contractNotifJSMsg(59))
		assert.Nil(t, got)
		assert.False(t, valid)
		assert.Zero(t, acks)
	})
}

func TestProcessChatDelivery_TracksSeqForDuplicateAndMalformedMessages(t *testing.T) {
	oldAck := jetStreamAckFunc
	t.Cleanup(func() { jetStreamAckFunc = oldAck })
	jetStreamAckFunc = func(*nats.Msg) error { return nil }

	h := setupTestHub()
	h.dedupCache.Add("dup-seq", time.Now())

	dupJS := contractChatJSMsg(18)
	dupJS.Header = nats.Header{"Nats-Msg-Id": []string{"dup-seq"}}
	h.processChatDeliveryFor(t.Context(), dupJS, true, nil)
	assert.Equal(t, uint64(18), h.effectiveLastChatSeq())

	dupCore := contractChatJSMsg(25)
	dupCore.Header = nats.Header{"Nats-Msg-Id": []string{"dup-seq"}}
	h.processChatDeliveryFor(t.Context(), dupCore, false, nil)
	assert.Equal(t, uint64(18), h.effectiveLastChatSeq())

	badJS := contractChatJSMsg(22)
	badJS.Data = []byte("{broken")
	h.processChatDeliveryFor(t.Context(), badJS, true, nil)
	assert.Equal(t, uint64(22), h.effectiveLastChatSeq())

	badCore := contractChatJSMsg(30)
	badCore.Data = []byte("{broken")
	h.processChatDeliveryFor(t.Context(), badCore, false, nil)
	assert.Equal(t, uint64(22), h.effectiveLastChatSeq())
}

func TestTerminateChatMessage_RecordsSeqOrNak(t *testing.T) {
	oldTerm, oldNak := jetStreamTermFunc, jetStreamNakFunc
	t.Cleanup(func() {
		jetStreamTermFunc = oldTerm
		jetStreamNakFunc = oldNak
	})

	t.Run("term failure records pending nak without clearing it", func(t *testing.T) {
		jetStreamTermFunc = func(*nats.Msg) error { return errors.New("term fail") }
		jetStreamNakFunc = func(*nats.Msg, time.Duration) error { return nil }

		h := setupTestHub()
		h.recordChatStreamSeq(20)

		h.terminateChatMessageFor(t.Context(), contractChatJSMsg(15), "binding mismatch", nil)
		assert.Equal(t, uint64(14), h.effectiveLastChatSeq())
	})

	t.Run("term success advances seq", func(t *testing.T) {
		jetStreamTermFunc = func(*nats.Msg) error { return nil }

		h := setupTestHub()
		h.terminateChatMessageFor(t.Context(), contractChatJSMsg(25), "binding mismatch", nil)
		assert.Equal(t, uint64(25), h.effectiveLastChatSeq())
	})
}

func TestChatStreamSeqTracking_MonotonicAndPendingNakSemantics(t *testing.T) {
	h := setupTestHub()
	h.recordChatStreamSeq(20)
	h.recordChatStreamSeqNakFor(10, nil)
	assert.Equal(t, uint64(9), h.effectiveLastChatSeq())

	h.recordChatStreamSeq(10)
	assert.Equal(t, uint64(20), h.effectiveLastChatSeq())

	h.recordChatStreamSeqNakFor(0, nil)
	assert.Equal(t, uint64(20), h.effectiveLastChatSeq())
	_, hasZero := h.pendingChatSeqs[0]
	assert.False(t, hasZero)

	h.recordChatStreamSeqNakFor(15, nil)
	h.recordChatStreamSeqNakFor(8, nil)
	assert.Equal(t, uint64(7), h.effectiveLastChatSeq())

	h.resetChatStreamSeq(5)
	assert.Equal(t, uint64(5), h.effectiveLastChatSeq())
	h.recordChatStreamSeq(6)
	assert.Equal(t, uint64(6), h.effectiveLastChatSeq())

	h.recordChatStreamSeq(20)
	h.recordChatStreamSeqNakFor(10, nil)
	h.finishChatRecovery(nil, 15, false)
	assert.Equal(t, uint64(20), h.effectiveLastChatSeq())
	h.finishChatRecovery(nil, 30, false)
	assert.Equal(t, uint64(30), h.effectiveLastChatSeq())

	fresh := setupTestHub()
	fresh.recordChatStreamSeq(5)
	fresh.recordChatStreamSeqNakFor(12, nil)
	assert.Equal(t, uint64(5), fresh.effectiveLastChatSeq())
}

func TestChatStreamSeqFromMsg_HandlesNilInvalidAndZeroSeq(t *testing.T) {
	zeroSeqMsg := contractChatJSMsg(0)
	coreMsg := &nats.Msg{Subject: "chat.room-contract"}

	hNak := setupTestHub()
	hNak.recordChatStreamSeq(20)
	hNak.recordChatStreamSeqNakFromMsgFor(nil, nil)
	hNak.recordChatStreamSeqNakFromMsgFor(coreMsg, nil)
	hNak.recordChatStreamSeqNakFromMsgFor(zeroSeqMsg, nil)
	assert.Equal(t, uint64(20), hNak.effectiveLastChatSeq())
	hNak.recordChatStreamSeqNakFromMsgFor(contractChatJSMsg(12), nil)
	assert.Equal(t, uint64(11), hNak.effectiveLastChatSeq())

	hSeq := setupTestHub()
	hSeq.recordChatStreamSeqFromMsgFor(nil, nil)
	hSeq.recordChatStreamSeqFromMsgFor(coreMsg, nil)
	hSeq.recordChatStreamSeqFromMsgFor(zeroSeqMsg, nil)
	assert.Zero(t, hSeq.effectiveLastChatSeq())
	hSeq.recordChatStreamSeqFromMsgFor(contractChatJSMsg(7), nil)
	assert.Equal(t, uint64(7), hSeq.effectiveLastChatSeq())
}

func TestReplaceOversizedChatPayload_EdgeContracts(t *testing.T) {
	oldMarshal := hubJSONMarshalFunc
	t.Cleanup(func() { hubJSONMarshalFunc = oldMarshal })

	t.Run("checkpoint marshal failure returns exact reason", func(t *testing.T) {
		hubJSONMarshalFunc = func(any) ([]byte, error) {
			return nil, errors.New("checkpoint error")
		}
		wsMsg := &Message{Type: "new_message", Room: "room-a"}
		assert.Equal(t, "checkpoint marshal failed", replaceOversizedChatPayload(wsMsg))
	})

	t.Run("clears stale marshaled bytes before revalidation", func(t *testing.T) {
		calls := 0
		hubJSONMarshalFunc = func(value any) ([]byte, error) {
			calls++
			if calls == 2 {
				return nil, errors.New("revalidation marshal error")
			}
			return json.Marshal(value)
		}
		wsMsg := &Message{Type: "new_message", Room: "room-a", marshaledData: []byte("stale")}
		assert.Equal(t, "marshal failed", replaceOversizedChatPayload(wsMsg))
		assert.Nil(t, wsMsg.marshaledData)
	})

	t.Run("revalidates oversized checkpoint frame", func(t *testing.T) {
		hubJSONMarshalFunc = json.Marshal
		wsMsg := &Message{
			Type:                  "new_message",
			Room:                  strings.Repeat("r", maxBroadcastBytes),
			marshaledData:         []byte("stale"),
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 1, Stream: "CHAT_EVENTS"},
		}
		assert.Equal(t, "oversized", replaceOversizedChatPayload(wsMsg))
		assert.Nil(t, wsMsg.marshaledData)
	})
}

func TestEnqueueChatDelivery_RecordsSeqAndNakOnlyWhenRequired(t *testing.T) {
	oldAck, oldNak := jetStreamAckFunc, jetStreamNakFunc
	t.Cleanup(func() {
		jetStreamAckFunc = oldAck
		jetStreamNakFunc = oldNak
	})

	t.Run("success branch records sequence only when required", func(t *testing.T) {
		var acks int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }

		h := setupTestHub()
		h.Broadcast = make(chan *Message, 1)

		msg42 := &Message{
			Type:                  "new_message",
			Room:                  "room-contract",
			Payload:               []byte(`{"type":"new_message","chat_id":"room-contract"}`),
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 42, Stream: "CHAT_EVENTS"},
		}
		h.enqueueChatDeliveryFor(t.Context(), contractChatJSMsg(42), msg42, "", true, nil)
		assert.Equal(t, 1, acks)
		assert.Equal(t, uint64(42), h.effectiveLastChatSeq())
		<-h.Broadcast

		msg50 := &Message{
			Type:                  "new_message",
			Room:                  "room-contract",
			Payload:               []byte(`{"type":"new_message","chat_id":"room-contract"}`),
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 50, Stream: "CHAT_EVENTS"},
		}
		h.enqueueChatDeliveryFor(t.Context(), contractChatJSMsg(50), msg50, "", false, nil)
		assert.Equal(t, 2, acks)
		assert.Equal(t, uint64(42), h.effectiveLastChatSeq())
		<-h.Broadcast
	})

	t.Run("full broadcast queue records pending nak when required", func(t *testing.T) {
		var acks, naks int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
		jetStreamNakFunc = func(*nats.Msg, time.Duration) error { naks++; return nil }

		h := setupTestHub()
		h.Broadcast = make(chan *Message, 1)
		h.recordChatStreamSeq(50)
		h.Broadcast <- &Message{Type: "filler"}

		msg40 := &Message{
			Type:                  "new_message",
			Room:                  "room-contract",
			Payload:               []byte(`{"type":"new_message","chat_id":"room-contract"}`),
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 40, Stream: "CHAT_EVENTS"},
		}
		h.enqueueChatDeliveryFor(t.Context(), contractChatJSMsg(40), msg40, "", true, nil)

		assert.Zero(t, acks)
		assert.Equal(t, 1, naks)
		assert.Equal(t, uint64(39), h.effectiveLastChatSeq())
	})
}

func TestEnqueueChatDelivery_UnsequencedOversizedChat(t *testing.T) {
	oldAck, oldTerm, oldMarshal := jetStreamAckFunc, jetStreamTermFunc, hubJSONMarshalFunc
	t.Cleanup(func() {
		jetStreamAckFunc = oldAck
		jetStreamTermFunc = oldTerm
		hubJSONMarshalFunc = oldMarshal
	})

	oversizedPayload := json.RawMessage(
		fmt.Sprintf(`{"type":"new_message","chat_id":"room-contract","content":"%s"}`, strings.Repeat("a", maxBroadcastBytes)),
	)

	t.Run("replaces oversized payload with replay checkpoint", func(t *testing.T) {
		var acks, terms int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
		jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }
		hubJSONMarshalFunc = json.Marshal

		h := setupTestHub()
		h.Broadcast = make(chan *Message, 1)

		wsMsg := &Message{
			Type:    "new_message",
			Room:    "room-contract",
			Payload: oversizedPayload,
		}
		h.enqueueChatDeliveryFor(t.Context(), contractChatJSMsg(60), wsMsg, "", false, nil)

		assert.Equal(t, 1, acks)
		assert.Zero(t, terms)
		assert.Zero(t, h.effectiveLastChatSeq())
		require.Len(t, h.Broadcast, 1)
		got := <-h.Broadcast
		assert.Equal(t, "new_message", got.Type)
		assert.Equal(t, "room-contract", got.Room)
		assert.Nil(t, got.MessageReplayMetadata)
		assert.NotEmpty(t, got.marshaledData)
		assert.LessOrEqual(t, len(got.marshaledData), maxBroadcastBytes)

		var payload map[string]any
		require.NoError(t, json.Unmarshal(got.Payload, &payload))
		assert.Equal(t, map[string]any{
			"type":             "replay_checkpoint",
			"chat_id":          "room-contract",
			"refresh_required": true,
		}, payload)
	})

	t.Run("checkpoint marshal failure drops and resynchronizes room without terminating", func(t *testing.T) {
		baseline := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(baseline) })
		beforeDrops := testutil.ToFloat64(BroadcastDropsTotal)

		var acks, terms int
		jetStreamAckFunc = func(*nats.Msg) error { acks++; return nil }
		jetStreamTermFunc = func(*nats.Msg) error { terms++; return nil }

		h := setupTestHub()
		t.Cleanup(h.Stop)
		h.Broadcast = make(chan *Message, 1)

		sess := newBlockingCloseSession()
		sess.release()
		client := newStalledTestClient(t, h, "unseq-oversized-fail", "user-unseq-fail", 1, sess)
		h.handleRegister(t.Context(), client)
		client.JoinRoom("room-contract")

		calls := 0
		hubJSONMarshalFunc = func(value any) ([]byte, error) {
			calls++
			if calls == 2 {
				return nil, errors.New("checkpoint error")
			}
			return json.Marshal(value)
		}

		wsMsg := &Message{
			Type:    "new_message",
			Room:    "room-contract",
			Payload: oversizedPayload,
		}
		h.enqueueChatDeliveryFor(t.Context(), contractChatJSMsg(61), wsMsg, "", false, nil)
		h.clientEvictionWG.Wait()

		assert.Equal(t, 2, calls)
		assert.Equal(t, beforeDrops+1, testutil.ToFloat64(BroadcastDropsTotal))
		assert.Equal(t, websocket.CloseTryAgainLater, sess.closeCode())
		assert.Equal(t, "room resynchronization required", sess.closeReason())
		assert.Zero(t, terms)
		assert.Zero(t, acks)
		assert.Empty(t, h.Broadcast)
		assert.Zero(t, h.effectiveLastChatSeq())
	})
}

func TestSignedByBackend_ReturnsExactVerdictForAllFailureModes(t *testing.T) {
	oldMarshal, oldHMACWrite := hubJSONMarshalFunc, hmacWriteFunc
	t.Cleanup(func() {
		hubJSONMarshalFunc = oldMarshal
		hmacWriteFunc = oldHMACWrite
	})

	data := map[string]string{"action": "disconnect", "user_id": "u1"}
	encoded, err := json.Marshal(data)
	require.NoError(t, err)
	mac := hmac.New(sha256.New, []byte(strings.Repeat("k", 32)))
	_, err = mac.Write(encoded)
	require.NoError(t, err)
	validSig := hex.EncodeToString(mac.Sum(nil))

	h := setupTestHub()
	h.internalSecret = ""
	assert.False(t, h.signedByBackend(t.Context(), data, validSig))

	h.internalSecret = strings.Repeat("k", 32)
	assert.True(t, h.signedByBackend(t.Context(), data, validSig))
	assert.False(t, h.signedByBackend(t.Context(), data, "zz"))
	assert.False(t, h.signedByBackend(t.Context(), data, strings.Repeat("00", 32)))

	hubJSONMarshalFunc = func(any) ([]byte, error) { return nil, errors.New("marshal failed") }
	assert.False(t, h.signedByBackend(t.Context(), data, validSig))

	hubJSONMarshalFunc = json.Marshal
	hmacWriteFunc = func(hash.Hash, []byte) (int, error) { return 0, errors.New("hmac write failed") }
	assert.False(t, h.signedByBackend(t.Context(), data, validSig))
}
