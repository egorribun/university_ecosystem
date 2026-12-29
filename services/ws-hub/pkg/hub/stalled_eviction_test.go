package hub

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type blockingWriteSession struct {
	*recordingSession
	mu               sync.Mutex
	writeEntered     chan struct{}
	writeEnteredOnce sync.Once
	releaseWrite     chan struct{}
	closed           chan struct{}
	closedOnce       sync.Once
	recordedCode     int
}

func newBlockingWriteSession(blockWrites bool) *blockingWriteSession {
	releaseWrite := make(chan struct{})
	if !blockWrites {
		close(releaseWrite)
	}
	return &blockingWriteSession{
		recordingSession: &recordingSession{},
		writeEntered:     make(chan struct{}),
		releaseWrite:     releaseWrite,
		closed:           make(chan struct{}),
	}
}

func (s *blockingWriteSession) WriteMessage(messageType int, data []byte) error {
	if messageType == websocket.CloseMessage {
		s.mu.Lock()
		if len(data) >= 2 {
			s.recordedCode = int(binary.BigEndian.Uint16(data[:2]))
		}
		s.mu.Unlock()
		return nil
	}
	s.writeEnteredOnce.Do(func() { close(s.writeEntered) })
	<-s.releaseWrite
	return nil
}

func (s *blockingWriteSession) Close() error {
	s.closedOnce.Do(func() { close(s.closed) })
	return nil
}

func (s *blockingWriteSession) closeCode() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.recordedCode
}

func newStalledTestClient(t *testing.T, h *Hub, id, userID string, sendCap int, sess Session) *Client {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	return &Client{
		ID:               id,
		UserID:           userID,
		SessionJTI:       id + "-session",
		SessionExpiresAt: time.Now().Add(time.Hour),
		Hub:              h,
		Rooms:            make(map[string]bool),
		Send:             make(chan []byte, sendCap),
		Conn:             sess,
		ctx:              ctx,
		cancel:           cancel,
	}
}

func waitForSignal(t *testing.T, ch <-chan struct{}, description string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for %s", description)
	}
}

func TestStalledBroadcastRecipientDoesNotBlockShardOrDuplicateEviction(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	h := setupTestHub()
	enableSecureReplayForTest(h)
	t.Cleanup(h.Stop)

	const room = "room-stalled"
	stalledSess := newBlockingWriteSession(true)
	var releaseOnce sync.Once
	releaseWrite := func() { releaseOnce.Do(func() { close(stalledSess.releaseWrite) }) }
	healthySess := newBlockingWriteSession(false)

	stalled := newStalledTestClient(t, h, "stalled-client", audienceFixtureID(1), 1, stalledSess)
	healthy := newStalledTestClient(t, h, "healthy-client", audienceFixtureID(2), 2, healthySess)
	h.handleRegister(t.Context(), stalled)
	h.handleRegister(t.Context(), healthy)
	stalled.JoinRoom(room)
	healthy.JoinRoom(room)

	stalled.Send <- []byte(`{"type":"inflight"}`)
	writePumpDone := make(chan struct{})
	go func() {
		stalled.WritePump()
		close(writePumpDone)
	}()
	deliverDone := make(chan struct{})
	deliverStarted := false
	t.Cleanup(func() {
		releaseWrite()
		if deliverStarted {
			select {
			case <-deliverDone:
			case <-time.After(time.Second):
				t.Error("deliverBroadcastRecipient did not finish during cleanup")
			}
		}
		select {
		case <-writePumpDone:
		case <-time.After(time.Second):
			t.Error("WritePump did not exit during cleanup")
		}
	})
	waitForSignal(t, stalledSess.writeEntered, "blocked socket write")

	// Fill the queue after WritePump popped the in-flight frame so enqueue returns backpressure.
	stalled.Send <- []byte(`{"type":"queued"}`)

	msg1 := &Message{
		Type:                  "new_message",
		Room:                  room,
		Payload:               json.RawMessage(`{"type":"new_message","chat_id":"room-stalled","content":"first"}`),
		MessageReplayMetadata: &MessageReplayMetadata{Seq: 1, Stream: h.streamChat},
	}
	data1, err := json.Marshal(msg1)
	require.NoError(t, err)

	deliverStarted = true
	go func() {
		h.deliverBroadcastRecipient(t.Context(), msg1, data1, recipient{client: stalled})
		close(deliverDone)
	}()
	waitForSignal(t, deliverDone, "deliverBroadcastRecipient for stalled recipient")

	// Healthy peer must receive the message immediately while the stalled write is still blocked.
	h.deliverBroadcastRecipient(t.Context(), msg1, data1, recipient{client: healthy})
	select {
	case raw := <-healthy.Send:
		var frame map[string]any
		require.NoError(t, json.Unmarshal(raw, &frame))
		assert.Equal(t, float64(1), frame["seq"])
		token, ok := frame["resume_token"].(string)
		require.True(t, ok)
		verifiedSeq, verifyErr := h.verifyResumeToken(token, healthy.UserID, room)
		require.NoError(t, verifyErr)
		assert.Equal(t, uint64(1), verifiedSeq)
	default:
		t.Fatal("healthy peer did not receive the broadcast frame")
	}

	assert.Error(t, stalled.ctx.Err(), "stalled recipient must be cancelled immediately")

	goroutinesAfterFirst := testutil.ToFloat64(ActiveGoroutines)
	msg2 := &Message{
		Type:                  "new_message",
		Room:                  room,
		Payload:               json.RawMessage(`{"type":"new_message","chat_id":"room-stalled","content":"second"}`),
		MessageReplayMetadata: &MessageReplayMetadata{Seq: 2, Stream: h.streamChat},
	}
	data2, err := json.Marshal(msg2)
	require.NoError(t, err)
	h.deliverBroadcastRecipient(t.Context(), msg2, data2, recipient{client: stalled})
	assert.Equal(t, goroutinesAfterFirst, testutil.ToFloat64(ActiveGoroutines),
		"duplicate eviction must not spawn a second teardown goroutine")

	releaseWrite()
	waitForSignal(t, stalledSess.closed, "stalled socket close")
	waitForSignal(t, writePumpDone, "WritePump exit")

	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, inClients := h.Clients[stalled.ID]
		_, inRoom := h.Rooms[room][stalled]
		return !inClients && !inRoom
	}, time.Second, time.Millisecond, "stalled client must unregister cleanly")
	assert.Equal(t, websocket.CloseTryAgainLater, stalledSess.closeCode())

	h.handleUnregister(t.Context(), healthy)
	assert.Equal(t, baselineConnections, testutil.ToFloat64(ActiveConnections))
}

func TestStalledRoomClientDoesNotBlockHubRunOrHealthyRoomPeer(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	h := setupTestHub()
	t.Cleanup(h.Stop)
	h.broadcastWorkers = 1
	h.Broadcast = make(chan *Message, 1)

	const room = "room-overflow"
	stalledSess := newBlockingWriteSession(false)
	healthySess := newBlockingWriteSession(false)
	bystanderSess := newBlockingWriteSession(false)
	probeSess := newBlockingWriteSession(false)

	stalled := newStalledTestClient(t, h, "stalled-overflow", audienceFixtureID(3), 1, stalledSess)
	healthy := newStalledTestClient(t, h, "healthy-overflow", audienceFixtureID(4), 1, healthySess)
	bystander := newStalledTestClient(t, h, "bystander", audienceFixtureID(5), 1, bystanderSess)
	probe := newStalledTestClient(t, h, "probe", audienceFixtureID(6), 1, probeSess)

	h.handleRegister(t.Context(), stalled)
	h.handleRegister(t.Context(), healthy)
	h.handleRegister(t.Context(), bystander)
	stalled.JoinRoom(room)
	healthy.JoinRoom(room)
	bystander.JoinRoom("other-room")

	// Hold sessionGate and writeMu on a helper goroutine to simulate an in-flight blocked write.
	stalledLocked := make(chan struct{})
	releaseStalledCh := make(chan struct{})
	stalledUnlocked := make(chan struct{})
	var releaseStalledOnce sync.Once
	releaseStalled := func() { releaseStalledOnce.Do(func() { close(releaseStalledCh) }) }
	go func() {
		defer close(stalledUnlocked)
		stalled.sessionGate.RLock()
		defer stalled.sessionGate.RUnlock()
		stalled.writeMu.Lock()
		defer stalled.writeMu.Unlock()
		close(stalledLocked)
		<-releaseStalledCh
	}()
	waitForSignal(t, stalledLocked, "stalled client write lock acquisition")

	workerEntered := make(chan struct{})
	workerReleaseCh := make(chan struct{})
	var releaseWorkerOnce sync.Once
	releaseWorker := func() { releaseWorkerOnce.Do(func() { close(workerReleaseCh) }) }

	oldBroadcast := broadcastMessageFunc
	broadcastMessageFunc = func(_ *Hub, _ context.Context, msg *Message) {
		if msg.Seq == 1 {
			close(workerEntered)
			<-workerReleaseCh
		}
	}

	ctx, cancelRun := context.WithCancel(t.Context())
	runDone := make(chan struct{})
	go func() {
		h.Run(ctx)
		close(runDone)
	}()
	t.Cleanup(func() {
		releaseStalled()
		releaseWorker()
		cancelRun()
		select {
		case <-stalledUnlocked:
		case <-time.After(time.Second):
			t.Error("stalled client lock holder did not exit during cleanup")
		}
		select {
		case <-runDone:
		case <-time.After(time.Second):
			t.Error("hub run loop did not exit during cleanup")
		}
		broadcastMessageFunc = oldBroadcast
	})
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)

	sequenced := func(seq uint64) *Message {
		return &Message{
			Type:                  "new_message",
			Room:                  room,
			MessageReplayMetadata: &MessageReplayMetadata{Seq: seq, Stream: "CHAT_EVENTS"},
		}
	}
	h.Broadcast <- sequenced(1)
	waitForSignal(t, workerEntered, "sequenced shard worker entry")
	h.Broadcast <- sequenced(2)
	h.Broadcast <- sequenced(3)

	// Hub.Run must stay responsive while the stalled peer still holds sessionGate and writeMu.
	select {
	case h.Register <- probe:
	case <-time.After(time.Second):
		t.Fatal("Hub.Run blocked on stalled room client during overflow teardown")
	}
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, inClients := h.Clients[probe.ID]
		return inClients
	}, time.Second, time.Millisecond, "probe client must register while stalled peer is blocked")

	// Healthy peer in the same failed room must be fenced and torn down immediately.
	waitForSignal(t, healthySess.closed, "healthy room peer close")
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, inClients := h.Clients[healthy.ID]
		_, inRoom := h.Rooms[room][healthy]
		return !inClients && !inRoom
	}, time.Second, time.Millisecond, "healthy room peer must unregister without waiting for stalled peer")
	assert.True(t, healthy.sessionRevoked.Load())
	assert.Error(t, healthy.ctx.Err())
	assert.NoError(t, bystander.ctx.Err())
	assert.False(t, bystander.sessionRevoked.Load())

	releaseStalled()
	waitForSignal(t, stalledUnlocked, "stalled client release")
	releaseWorker()
	waitForSignal(t, stalledSess.closed, "stalled room peer close")
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, inClients := h.Clients[stalled.ID]
		_, inRoom := h.Rooms[room][stalled]
		return !inClients && !inRoom
	}, time.Second, time.Millisecond, "stalled room peer must unregister after release")
	assert.True(t, stalled.sessionRevoked.Load())
	assert.Error(t, stalled.ctx.Err())
	assert.Equal(t, baselineConnections+2, testutil.ToFloat64(ActiveConnections))

	h.unregisterClient(t.Context(), bystander)
	h.unregisterClient(t.Context(), probe)
	require.Eventually(t, func() bool {
		return testutil.ToFloat64(ActiveConnections) == baselineConnections
	}, time.Second, time.Millisecond)
}

func TestScheduleFailRoomClientsHandlesEmptyAndShutdownStates(t *testing.T) {
	t.Run("empty room name and empty room are no-ops", func(t *testing.T) {
		h := setupTestHub()
		t.Cleanup(h.Stop)
		baselineConnections := testutil.ToFloat64(ActiveConnections)
		baselineGoroutines := testutil.ToFloat64(ActiveGoroutines)

		h.scheduleFailRoomClients("")
		h.scheduleFailRoomClients("empty-room")

		assert.Equal(t, baselineConnections, testutil.ToFloat64(ActiveConnections))
		assert.Equal(t, baselineGoroutines, testutil.ToFloat64(ActiveGoroutines))
	})

	t.Run("stopped hub with active run context reserves close 1001 and cancels without closing", func(t *testing.T) {
		baselineConnections := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })
		h := setupTestHub()
		t.Cleanup(h.Stop)

		const room = "room-shutdown-run"
		sess := newBlockingWriteSession(false)
		client := newStalledTestClient(t, h, "shutdown-run-client", audienceFixtureID(7), 1, sess)
		h.handleRegister(t.Context(), client)
		client.JoinRoom(room)

		h.lifecycleMu.Lock()
		h.stopped.Store(true)
		h.ctx = t.Context()
		h.lifecycleMu.Unlock()

		h.scheduleFailRoomClients(room)

		assert.Error(t, client.ctx.Err())
		client.transportCloseStateMu.Lock()
		assert.True(t, client.controlCloseRequested)
		assert.Equal(t, websocket.CloseGoingAway, client.controlCloseCode)
		assert.Equal(t, "server shutting down", client.controlCloseReason)
		assert.False(t, client.transportCloseStarted)
		client.transportCloseStateMu.Unlock()
		select {
		case <-sess.closed:
			t.Fatal("shutdown with active run context must not close transport immediately")
		default:
		}
		h.mu.RLock()
		_, inClients := h.Clients[client.ID]
		_, inRoom := h.Rooms[room][client]
		h.mu.RUnlock()
		assert.True(t, inClients)
		assert.True(t, inRoom)
	})

	t.Run("stopped hub without run context tears down synchronously", func(t *testing.T) {
		baselineConnections := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })
		h := setupTestHub()
		t.Cleanup(h.Stop)

		const room = "room-shutdown-sync"
		sess := newBlockingWriteSession(false)
		client := newStalledTestClient(t, h, "shutdown-sync-client", audienceFixtureID(8), 1, sess)
		h.handleRegister(t.Context(), client)
		client.JoinRoom(room)

		h.lifecycleMu.Lock()
		h.stopped.Store(true)
		h.ctx = nil
		h.lifecycleMu.Unlock()

		h.scheduleFailRoomClients(room)

		assert.Error(t, client.ctx.Err())
		assert.True(t, client.sessionRevoked.Load())
		select {
		case <-sess.closed:
		default:
			t.Fatal("stopped hub without run context must close transport synchronously")
		}
		h.mu.RLock()
		_, inClients := h.Clients[client.ID]
		_, inRoom := h.Rooms[room][client]
		h.mu.RUnlock()
		assert.False(t, inClients)
		assert.False(t, inRoom)
		assert.Equal(t, baselineConnections, testutil.ToFloat64(ActiveConnections))
		assert.Equal(t, websocket.CloseTryAgainLater, sess.closeCode())
	})
}

func TestScheduleFailRoomClientsReservesTryAgainLaterOnLiveHub(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	h := setupTestHub()
	t.Cleanup(h.Stop)

	const room = "room-live-fail"
	sess := newBlockingWriteSession(false)
	client := newStalledTestClient(t, h, "live-fail-client", audienceFixtureID(10), 1, sess)
	h.handleRegister(t.Context(), client)
	client.JoinRoom(room)

	h.scheduleFailRoomClients(room)
	h.clientEvictionWG.Wait()

	assert.Equal(t, websocket.CloseTryAgainLater, sess.closeCode())
}

func TestScheduleFailRoomClientsDeduplicatesStalledClients(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	h := setupTestHub()
	t.Cleanup(h.Stop)

	const room = "room-dedup"
	stalledSess := newBlockingWriteSession(false)
	stalled := newStalledTestClient(t, h, "stalled-dedup", audienceFixtureID(9), 1, stalledSess)
	h.handleRegister(t.Context(), stalled)
	stalled.JoinRoom(room)

	locked := make(chan struct{})
	releaseCh := make(chan struct{})
	unlocked := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseCh) }) }
	go func() {
		defer close(unlocked)
		stalled.sessionGate.RLock()
		defer stalled.sessionGate.RUnlock()
		stalled.writeMu.Lock()
		defer stalled.writeMu.Unlock()
		close(locked)
		<-releaseCh
	}()
	t.Cleanup(func() {
		release()
		select {
		case <-unlocked:
		case <-time.After(time.Second):
			t.Error("stalled client lock holder did not exit during cleanup")
		}
	})
	waitForSignal(t, locked, "stalled client lock acquisition")

	h.scheduleFailRoomClients(room)
	require.Eventually(t, func() bool {
		if stalled.sessionGate.TryRLock() {
			stalled.sessionGate.RUnlock()
			return false
		}
		return true
	}, time.Second, time.Millisecond, "first eviction must block on stalled client sessionGate")

	goroutinesAfterFirst := testutil.ToFloat64(ActiveGoroutines)
	for range 50 {
		h.scheduleFailRoomClients(room)
	}
	assert.Equal(t, goroutinesAfterFirst, testutil.ToFloat64(ActiveGoroutines),
		"repeated room failure calls must not spawn duplicate eviction goroutines")

	release()
	waitForSignal(t, unlocked, "stalled client lock release")
	h.clientEvictionWG.Wait()

	h.mu.RLock()
	_, inClients := h.Clients[stalled.ID]
	_, inRoom := h.Rooms[room][stalled]
	h.mu.RUnlock()
	assert.False(t, inClients)
	assert.False(t, inRoom)
	assert.Equal(t, baselineConnections, testutil.ToFloat64(ActiveConnections))
}
