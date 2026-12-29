package hub

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/testutil"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

type blockingLifecycleLogHandler struct {
	started chan struct{}
	release <-chan struct{}
	once    sync.Once
}

func (h *blockingLifecycleLogHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *blockingLifecycleLogHandler) Handle(context.Context, slog.Record) error {
	h.once.Do(func() { close(h.started) })
	<-h.release
	return nil
}

func (h *blockingLifecycleLogHandler) WithAttrs([]slog.Attr) slog.Handler { return h }

func (h *blockingLifecycleLogHandler) WithGroup(string) slog.Handler { return h }

type gatedDoneContext struct {
	context.Context
	entered chan struct{}
	release <-chan struct{}
	once    sync.Once
}

func (c *gatedDoneContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.entered) })
	<-c.release
	return c.Context.Done()
}

type blockingShutdownSession struct {
	readStarted chan struct{}
	closed      chan struct{}
	startOnce   sync.Once
	closeOnce   sync.Once
}

func newBlockingShutdownSession() *blockingShutdownSession {
	return &blockingShutdownSession{
		readStarted: make(chan struct{}),
		closed:      make(chan struct{}),
	}
}

func (s *blockingShutdownSession) ReadMessage() (int, []byte, error) {
	s.startOnce.Do(func() { close(s.readStarted) })
	<-s.closed
	return 0, nil, io.EOF
}

func (s *blockingShutdownSession) WriteMessage(int, []byte) error { return nil }

func (s *blockingShutdownSession) Close() error {
	s.closeOnce.Do(func() { close(s.closed) })
	return nil
}

func (s *blockingShutdownSession) RemoteAddr() net.Addr { return &net.TCPAddr{} }

func (s *blockingShutdownSession) SetReadLimit(int64) {}

func (s *blockingShutdownSession) SetReadDeadline(time.Time) error { return nil }

func (s *blockingShutdownSession) SetWriteDeadline(time.Time) error { return nil }

func (s *blockingShutdownSession) SetPongHandler(func(string) error) {}

func TestHubStopWaitsForDetachedReplayWorker(t *testing.T) {
	h := setupTestHub()
	pullStarted := make(chan struct{})
	releasePull := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releasePull) }) }
	baseline := testutil.ToFloat64(ActiveGoroutines)
	var pullCalls atomic.Int32
	t.Cleanup(func() {
		release()
		h.Stop()
	})

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	client := &Client{
		ID:     "detached-replay-stop-client",
		UserID: "detached-replay-stop-user",
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		Hub:    h,
		ctx:    ctx,
		cancel: cancel,
	}
	h.handleRegister(context.Background(), client)

	h.js = &scriptedPullSubscription{pull: func(string, string, ...nats.SubOpt) (*nats.Subscription, error) {
		if pullCalls.Add(1) == 1 {
			close(pullStarted)
		}
		<-releasePull
		return &nats.Subscription{}, nil
	}}
	const room = "detached-replay-stop-room"
	replayCtx, state := client.prepareRoomReplay(ctx, room)
	client.runRoomReplay(replayCtx, room, 0, "", state)
	require.Eventually(t, func() bool {
		select {
		case <-pullStarted:
			return true
		default:
			return false
		}
	}, time.Second, time.Millisecond)

	// The replay worker is now running, but its client leaves the active set
	// before shutdown takes its snapshot. Stop must still join that worker.
	h.handleUnregister(context.Background(), client)
	h.mu.RLock()
	_, stillActive := h.Clients[client.ID]
	h.mu.RUnlock()
	require.False(t, stillActive, "fixture must place the replay worker outside Stop's active-client snapshot")

	stopDone := make(chan struct{})
	go func() {
		h.Stop()
		close(stopDone)
	}()
	require.Eventually(t, func() bool { return h.stopped.Load() }, time.Second, time.Millisecond)

	// Once shutdown seals admission, the production launch path must discard
	// a prepared replay instead of adding work after Stop begins waiting.
	lateParentCtx, cancelLateParent := context.WithCancel(context.Background())
	t.Cleanup(cancelLateParent)
	lateStateContext, cancelLateState := context.WithCancel(lateParentCtx)
	t.Cleanup(cancelLateState)
	lateState := &roomReplayState{
		ctx:      lateStateContext,
		cancel:   cancelLateState,
		buffered: make(map[uint64][]byte),
	}
	client.replayMu.Lock()
	client.replays[room+"-late"] = lateState
	client.replayMu.Unlock()
	require.True(t, h.stopped.Load(), "late replay setup must observe sealed shutdown admission")
	require.NoError(t, lateParentCtx.Err(), "late replay caller must remain live to exercise shutdown admission")
	require.NoError(t, lateStateContext.Err(), "prepared replay state must remain live before admission")
	client.runRoomReplay(lateParentCtx, room+"-late", 0, "", lateState)
	client.replayMu.Lock()
	_, retainedLateState := client.replays[room+"-late"]
	client.replayMu.Unlock()
	require.False(t, retainedLateState, "replay admission rejected by Stop must clear its prepared barrier")
	require.Equal(t, int32(1), pullCalls.Load(), "a rejected late replay must not start a second PullSubscribe worker")

	stopReturnedBeforeReplayCleanup := false
	select {
	case <-stopDone:
		stopReturnedBeforeReplayCleanup = true
	case <-time.After(150 * time.Millisecond):
	}
	release()
	require.Eventually(t, func() bool { return testutil.ToFloat64(ActiveGoroutines) == baseline-1 }, 2*time.Second, time.Millisecond)
	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Stop did not complete after replay cleanup")
	}

	cancelledReplayContext, cancelReplay := context.WithCancel(context.Background())
	cancelReplay()
	_, completed := client.replayOfflineMessagesContext(cancelledReplayContext, room, 0, "")
	require.False(t, completed, "cancelled replay must stop before creating a pull subscription")
	require.Equal(t, int32(1), pullCalls.Load(), "a replay cancelled before setup must not create another pull subscription")
	require.False(t, stopReturnedBeforeReplayCleanup, "Stop returned while a detached replay worker still owned its PullSubscribe setup")
}

func TestHubStop_ClosesActiveClientAndStopsItsPumps(t *testing.T) {
	h := setupTestHub()
	t.Cleanup(h.Stop)

	runDone := make(chan struct{})
	go func() {
		h.Run(context.Background())
		close(runDone)
	}()
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)

	clientCtx, clientCancel := context.WithCancel(context.Background())
	session := newBlockingShutdownSession()
	client := &Client{
		ID:     "shutdown-client",
		UserID: "shutdown-user",
		Conn:   session,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		Hub:    h,
		ctx:    clientCtx,
		cancel: clientCancel,
	}
	require.True(t, h.registerClient(client), "hub should admit the test client before shutdown")
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return h.Clients[client.ID] == client
	}, time.Second, time.Millisecond)

	readDone := make(chan struct{})
	writeDone := make(chan struct{})
	StartTrackedGoroutine(func() {
		defer h.clientPumpWG.Done()
		defer close(readDone)
		client.ReadPump(clientCtx)
	})
	StartTrackedGoroutine(func() {
		defer h.clientPumpWG.Done()
		defer close(writeDone)
		client.WritePump()
	})
	select {
	case <-session.readStarted:
	case <-time.After(time.Second):
		t.Fatal("read pump did not start reading the session")
	}

	stopDone := make(chan struct{})
	go func() {
		h.Stop()
		close(stopDone)
	}()
	select {
	case <-stopDone:
	case <-time.After(time.Second):
		clientCancel()
		_ = session.Close()
		safeClose(client.Send)
		<-stopDone
		t.Fatal("Hub.Stop did not finish after closing its active clients")
	}
	select {
	case <-runDone:
	case <-time.After(time.Second):
		t.Fatal("hub run loop did not stop")
	}
	for name, done := range map[string]<-chan struct{}{
		"read pump":  readDone,
		"write pump": writeDone,
	} {
		select {
		case <-done:
		case <-time.After(time.Second):
			// Keep the regression failure from leaking the test pumps.
			clientCancel()
			_ = session.Close()
			safeClose(client.Send)
			t.Fatalf("%s remained blocked after Hub.Stop", name)
		}
	}

	assert.ErrorIs(t, clientCtx.Err(), context.Canceled)
	select {
	case <-session.closed:
	default:
		t.Fatal("Hub.Stop left the active session open")
	}
	h.mu.RLock()
	_, stillRegistered := h.Clients[client.ID]
	h.mu.RUnlock()
	assert.False(t, stillRegistered, "Hub.Stop must remove the stopped client")
}

func TestClientDisconnectAfterRunExitSynchronouslyCleansMembership(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	h := setupTestHub()
	t.Cleanup(h.Stop)

	runCtx, cancelRun := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		h.Run(runCtx)
		close(runDone)
	}()
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)

	client := &Client{
		ID:     "disconnect-after-run-exit",
		UserID: "disconnect-after-run-exit-user",
		Conn:   &recordingSession{},
		Hub:    h,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		ctx:    context.Background(),
	}
	h.handleRegister(context.Background(), client)
	client.JoinRoom("disconnect-after-run-exit-room")

	cancelRun()
	select {
	case <-runDone:
	case <-time.After(time.Second):
		t.Fatal("hub run loop did not exit after its lifecycle context was cancelled")
	}
	require.Nil(t, hubLifecycleContext(h), "Run must clear its lifecycle context before later client cleanup")

	client.Disconnect(1000, "peer closed")

	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	roomCount := len(h.Rooms)
	h.mu.RUnlock()
	assert.False(t, registered, "disconnect after Run exit must not wait for a receiver that no longer exists")
	assert.Zero(t, roomCount, "disconnect after Run exit must clear the room index")
	client.mu.Lock()
	assert.Empty(t, client.Rooms, "disconnect after Run exit must clear client membership")
	client.mu.Unlock()
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveConnections), "disconnect after Run exit must decrement the active gauge exactly once")
	_, open := <-client.Send
	assert.False(t, open, "disconnect after Run exit must close the send queue")
}

func TestHubHandleRegister_RejectsClientAfterStopBegins(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	h := setupTestHub()
	h.Stop()
	t.Cleanup(h.Stop)
	t.Cleanup(func() { ActiveConnections.Set(baseline) })

	session := newBlockingShutdownSession()
	client := &Client{
		ID:    "late-register-client",
		Hub:   h,
		Conn:  session,
		Rooms: make(map[string]bool),
		Send:  make(chan []byte, 1),
	}
	h.handleRegister(context.Background(), client)

	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	h.mu.RUnlock()
	assert.False(t, registered, "a late register event must not become active after Stop wins")
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveConnections), "rejected late registration must not change the active-connection gauge")
	select {
	case <-client.Send:
		// The rejected client's write pump, if already reserved, must be able to exit.
	default:
		t.Fatal("late registration must close the send queue")
	}
	select {
	case <-session.closed:
	default:
		t.Fatal("late registration must close its upgraded transport")
	}
}

func TestHubHandleRegister_RejectsClientAfterRunContextCancellation(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	h := setupTestHub()
	runCtx, runCancel, started := h.beginRun(context.Background())
	require.True(t, started)
	runCancel()
	t.Cleanup(func() {
		h.endRun(runCancel)
		h.Stop()
		ActiveConnections.Set(baseline)
	})

	session := newBlockingShutdownSession()
	client := &Client{
		ID:    "cancelled-run-register-client",
		Hub:   h,
		Conn:  session,
		Rooms: make(map[string]bool),
		Send:  make(chan []byte, 1),
	}
	h.handleRegister(runCtx, client)

	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	h.mu.RUnlock()
	assert.False(t, registered, "a pending register must be rejected once the Run lifecycle context is cancelled")
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveConnections), "cancelled-run registration must not change the active-connection gauge")
	select {
	case <-client.Send:
	default:
		t.Fatal("cancelled-run registration must close the send queue")
	}
	select {
	case <-session.closed:
	default:
		t.Fatal("cancelled-run registration must close its upgraded transport")
	}
}

func TestHubHandleRegister_RejectsNilRunContext(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	h := setupTestHub()
	t.Cleanup(func() { ActiveConnections.Set(baseline) })
	t.Cleanup(h.Stop)

	session := newBlockingShutdownSession()
	client := &Client{
		ID:    "nil-run-context-register-client",
		Hub:   h,
		Conn:  session,
		Rooms: make(map[string]bool),
		Send:  make(chan []byte, 1),
	}
	var nilRunCtx context.Context
	h.handleRegister(nilRunCtx, client)

	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	h.mu.RUnlock()
	assert.False(t, registered, "registration without a Run context must be rejected")
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveConnections), "missing-context registration must not change the active gauge")
	select {
	case <-client.Send:
	default:
		t.Fatal("missing-context registration must close the send queue")
	}
	select {
	case <-session.closed:
	default:
		t.Fatal("missing-context registration must close its upgraded transport")
	}
}

func TestHubStop_WaitsForClientEvictionStartedBeforeShutdown(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	h := setupTestHub()
	releaseDone := make(chan struct{})
	var releaseOnce sync.Once
	releaseGate := func() { releaseOnce.Do(func() { close(releaseDone) }) }
	t.Cleanup(func() { ActiveConnections.Set(baseline) })
	t.Cleanup(h.Stop)
	t.Cleanup(releaseGate)

	baseCtx, cancelBase := context.WithCancel(context.Background())
	cancelObserved := make(chan struct{})
	var cancelOnce sync.Once
	h.lifecycleMu.Lock()
	h.ctx = &gatedDoneContext{
		Context: baseCtx,
		entered: make(chan struct{}),
		release: releaseDone,
	}
	h.ctxCancel = func() {
		cancelBase()
		cancelOnce.Do(func() { close(cancelObserved) })
	}
	gateEntered := h.ctx.(*gatedDoneContext).entered
	h.lifecycleMu.Unlock()

	client := &Client{
		ID:    "eviction-shutdown-client",
		Hub:   h,
		Rooms: make(map[string]bool),
		Send:  make(chan []byte, 1),
		ctx:   context.Background(),
	}
	h.handleRegister(context.Background(), client)
	h.scheduleClientEviction(client)
	select {
	case <-gateEntered:
	case <-time.After(time.Second):
		t.Fatal("eviction worker did not reach the controlled lifecycle-context gate")
	}

	stopDone := make(chan struct{})
	go func() {
		h.Stop()
		close(stopDone)
	}()
	select {
	case <-cancelObserved:
	case <-time.After(time.Second):
		t.Fatal("Hub.Stop did not cancel the lifecycle context")
	}
	select {
	case <-stopDone:
		t.Fatal("Hub.Stop returned while a tracked client-eviction worker was still blocked")
	case <-time.After(25 * time.Millisecond):
	}

	releaseGate()
	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("Hub.Stop did not finish after the client-eviction worker was released")
	}
}

func TestHandleWebSocket_RejectsUpgradeWhenStopRacesTicketValidation(t *testing.T) {
	h := setupTestHub()
	t.Cleanup(h.Stop)

	validationStarted := make(chan struct{})
	continueValidation := make(chan struct{})
	oldValidate := validateUpgradeTicketIdentityFunc
	validateUpgradeTicketIdentityFunc = func(*Hub, context.Context, string) (upgradeTicketIdentity, error) {
		close(validationStarted)
		<-continueValidation
		return upgradeTicketIdentity{UserID: "user", SessionJTI: "session", SessionExpiresAt: time.Unix(9999999999, 0)}, nil
	}
	t.Cleanup(func() { validateUpgradeTicketIdentityFunc = oldValidate })

	handlerDone := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(handlerDone)
		h.HandleWebSocket(w, r, &config.Config{SendBufferSize: 1})
	}))
	t.Cleanup(server.Close)

	result := make(chan struct {
		conn       *websocket.Conn
		statusCode int
		hasResp    bool
		err        error
	}, 1)
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/ws?ticket=test-ticket"
	go func() {
		conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
		resultValue := struct {
			conn       *websocket.Conn
			statusCode int
			hasResp    bool
			err        error
		}{conn: conn, err: err}
		if resp != nil {
			resultValue.hasResp = true
			resultValue.statusCode = resp.StatusCode
			if resp.Body != nil {
				defer resp.Body.Close() //nolint:errcheck // test response cleanup
			}
		}
		result <- resultValue
	}()
	select {
	case <-validationStarted:
	case <-time.After(time.Second):
		t.Fatal("upgrade handler did not begin ticket validation")
	}

	h.Stop()
	close(continueValidation)

	var dialResult struct {
		conn       *websocket.Conn
		statusCode int
		hasResp    bool
		err        error
	}
	select {
	case dialResult = <-result:
	case <-time.After(time.Second):
		t.Fatal("upgrade request did not finish after Stop")
	}
	if dialResult.conn != nil {
		defer func() { _ = dialResult.conn.Close() }()
	}
	select {
	case <-handlerDone:
	case <-time.After(time.Second):
		t.Fatal("upgrade handler remained blocked while registering after Stop")
	}
	require.Error(t, dialResult.err, "stopped hubs must reject before websocket upgrade")
	require.True(t, dialResult.hasResp)
	assert.Equal(t, http.StatusServiceUnavailable, dialResult.statusCode)
}

func TestHandleWebSocket_ClosesUpgradeWhenStopWinsBeforeRegistration(t *testing.T) {
	connectionBaseline := testutil.ToFloat64(ActiveConnections)
	goroutineBaseline := testutil.ToFloat64(ActiveGoroutines)
	h := setupTestHub()
	runCtx, runCancel, started := h.beginRun(context.Background())
	require.True(t, started)
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		<-runCtx.Done()
		h.endRun(runCancel)
	}()

	oldValidate := validateUpgradeTicketIdentityFunc
	validateUpgradeTicketIdentityFunc = func(*Hub, context.Context, string) (upgradeTicketIdentity, error) {
		return upgradeTicketIdentity{UserID: "user", SessionJTI: "session", SessionExpiresAt: time.Unix(9999999999, 0)}, nil
	}
	t.Cleanup(func() { validateUpgradeTicketIdentityFunc = oldValidate })

	handlerDone := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(handlerDone)
		h.HandleWebSocket(w, r, &config.Config{SendBufferSize: 1})
	}))
	t.Cleanup(server.Close)
	t.Cleanup(func() {
		h.Stop()
		select {
		case <-runDone:
		case <-time.After(time.Second):
			t.Error("Run lifecycle helper did not exit during test cleanup")
		}
	})

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/ws?ticket=test-ticket"
	clientConn, response, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if response != nil && response.Body != nil {
		defer response.Body.Close() //nolint:errcheck // test response cleanup
	}
	require.NoError(t, err, "the request must complete the upgrade before shutdown wins")
	defer func() { _ = clientConn.Close() }()

	stopDone := make(chan struct{})
	go func() {
		h.Stop()
		close(stopDone)
	}()
	select {
	case <-handlerDone:
	case <-time.After(time.Second):
		t.Fatal("upgraded handler remained blocked after Stop cancelled registration")
	}
	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("Stop did not finish after the unregistered upgrade was closed")
	}

	_, _, err = clientConn.ReadMessage()
	require.Error(t, err, "the upgraded socket must be closed when registration loses the shutdown race")
	assert.True(t, websocket.IsCloseError(err, websocket.CloseTryAgainLater), "rejected post-upgrade registration should use the retryable close code")

	h.mu.RLock()
	clientCount := len(h.Clients)
	h.mu.RUnlock()
	assert.Zero(t, clientCount, "a client rejected after upgrade must never enter the hub")
	assert.Equal(t, connectionBaseline, testutil.ToFloat64(ActiveConnections), "rejected upgrade must not leak the active-connection gauge")
	assert.Equal(t, goroutineBaseline, testutil.ToFloat64(ActiveGoroutines), "rejected upgrade must not start client pumps")
}

func TestEnqueueRoomBroadcast_DropsFramesAfterClientDisconnect(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	send := make(chan []byte, 1)
	client := &Client{ctx: ctx, Send: send}

	result := client.enqueueRoomBroadcast(&Message{Room: "private-room"}, []byte(`{"type":"message","room":"private-room"}`))

	assert.Equal(t, roomEnqueueReplayFatal, result, "a disconnected client must not accept a late room frame")
	assert.Empty(t, send, "the stale room frame must not be queued for a disconnected client")
}

func TestRegisterClientRejectsMissingOrCancelledRunContext(t *testing.T) {
	t.Run("run not started", func(t *testing.T) {
		h := setupTestHub()
		require.False(t, h.registerClient(&Client{ID: "before-run", Send: make(chan []byte, 1)}))
		waitDone := make(chan struct{})
		go func() {
			h.clientPumpWG.Wait()
			close(waitDone)
		}()
		select {
		case <-waitDone:
		case <-time.After(time.Second):
			t.Fatal("rejected pre-Run registration leaked reserved client-pump wait-group entries")
		}
		h.Stop()
	})

	t.Run("run context cancelled", func(t *testing.T) {
		h := setupTestHub()
		_, runCancel, started := h.beginRun(context.Background())
		require.True(t, started)
		t.Cleanup(func() {
			h.endRun(runCancel)
			h.Stop()
		})
		runCancel()

		require.False(t, h.registerClient(&Client{ID: "cancelled-run", Send: make(chan []byte, 1)}))
		waitDone := make(chan struct{})
		go func() {
			h.clientPumpWG.Wait()
			close(waitDone)
		}()
		select {
		case <-waitDone:
		case <-time.After(time.Second):
			t.Fatal("cancelled Run registration leaked reserved client-pump wait-group entries")
		}
	})
}

func TestHubRunRejectsDuplicateAndPostStopStarts(t *testing.T) {
	h := setupTestHub()
	_, runCancel, started := h.beginRun(context.Background())
	require.True(t, started)
	_, duplicateCancel, duplicateStarted := h.beginRun(context.Background())
	assert.False(t, duplicateStarted, "a second Run lifecycle must not be admitted")
	assert.Nil(t, duplicateCancel)

	runDone := make(chan struct{})
	go func() {
		h.Run(context.Background())
		close(runDone)
	}()
	select {
	case <-runDone:
	case <-time.After(time.Second):
		t.Fatal("a duplicate Run call did not return promptly")
	}
	h.endRun(runCancel)
	h.Stop()

	_, stoppedCancel, restarted := h.beginRun(context.Background())
	assert.False(t, restarted, "a stopped hub must not restart its Run lifecycle")
	assert.Nil(t, stoppedCancel)
	postStopRunDone := make(chan struct{})
	go func() {
		h.Run(context.Background())
		close(postStopRunDone)
	}()
	select {
	case <-postStopRunDone:
	case <-time.After(time.Second):
		t.Fatal("Run on a stopped hub did not return promptly")
	}
}

func TestScheduleClientEvictionAfterStopUsesSynchronousCleanup(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	h := setupTestHub()
	session := newBlockingShutdownSession()
	ctx, cancel := context.WithCancel(context.Background())
	client := &Client{
		ID:     "post-stop-eviction",
		UserID: "post-stop-user",
		Hub:    h,
		Conn:   session,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		ctx:    ctx,
		cancel: cancel,
	}
	h.handleRegister(context.Background(), client)
	h.Stop()
	baselineGoroutines := testutil.ToFloat64(ActiveGoroutines)

	done := make(chan struct{})
	go func() {
		h.scheduleClientEviction(client)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("post-stop eviction did not clean up synchronously")
	}

	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	h.mu.RUnlock()
	assert.False(t, registered)
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveConnections))
	assert.Equal(t, baselineGoroutines, testutil.ToFloat64(ActiveGoroutines), "post-stop eviction must not launch an untracked cleanup worker")
}

func TestRoomMembershipLock_StaleLeaseDoesNotTouchReplacementEntry(t *testing.T) {
	registry := &roomMembershipLockRegistry{}
	key := roomMembershipKey{userID: "user", roomID: "room"}
	lease := registry.acquire(key)
	lease.Lock()
	replacement := &roomMembershipLockEntry{references: 2}
	registry.mu.Lock()
	registry.entries[key] = replacement
	registry.mu.Unlock()

	lease.Unlock()

	registry.mu.Lock()
	defer registry.mu.Unlock()
	assert.Same(t, replacement, registry.entries[key], "releasing a stale membership-lock lease must not erase a replacement entry")
	assert.Equal(t, 2, replacement.references, "a stale lease must not decrement another entry's reference count")
}

func TestHubStopWaitsForLimiterCleanupWorker(t *testing.T) {
	h := setupTestHub()
	baseline := testutil.ToFloat64(ActiveGoroutines)
	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseWorker := func() { releaseOnce.Do(func() { close(release) }) }
	defer releaseWorker()
	h.Logger = slog.New(&blockingLifecycleLogHandler{started: started, release: release})
	h.limiterCleanupInterval = time.Millisecond
	h.msgLimiters.Store("orphaned-limiter", struct{}{})
	h.StartLimiterCleanup(context.Background())
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("limiter cleanup worker did not reach the controlled blocking log call")
	}

	stopStarted := make(chan struct{})
	stopDone := make(chan struct{})
	go func() {
		close(stopStarted)
		h.Stop()
		close(stopDone)
	}()
	<-stopStarted
	select {
	case <-stopDone:
		t.Fatal("Hub.Stop returned while its limiter cleanup worker was still running")
	case <-time.After(25 * time.Millisecond):
	}

	releaseWorker()
	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("Hub.Stop did not finish after limiter cleanup was released")
	}
	expected := baseline - 1 // setupTestHub owns one tracked upgrade-limiter GC worker.
	var current float64
	require.Eventually(t, func() bool {
		current = testutil.ToFloat64(ActiveGoroutines)
		return current == expected
	}, time.Second, time.Millisecond, "Hub.Stop must join its limiter cleanup and upgrade-limiter goroutines (expected=%v current=%v)", expected, current)
}

func TestHubStartLimiterCleanupAfterStopDoesNotStartWorker(t *testing.T) {
	h := setupTestHub()
	h.Stop()
	baseline := testutil.ToFloat64(ActiveGoroutines)

	h.StartLimiterCleanup(context.Background())
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveGoroutines), "stopped hubs must reject new background workers")

	h.lifecycleMu.Lock()
	cancel := h.limiterCancel
	h.lifecycleMu.Unlock()
	if cancel != nil {
		cancel()
	}
	require.Eventually(t, func() bool {
		return testutil.ToFloat64(ActiveGoroutines) == baseline
	}, time.Second, time.Millisecond, "test cleanup must leave no limiter goroutine behind")
}

func TestHubStopWaitsForRendezvousedRegistrationBeforeFallback(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	h := setupTestHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan struct{})
	go func() {
		h.Run(ctx)
		close(runDone)
	}()
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)
	runCtx := hubLifecycleContext(h)
	require.NotNil(t, runCtx)

	// Holding Hub.mu pauses Run after the unbuffered Register rendezvous but
	// before the admission decision. Stop must still mark/cancel the lifecycle.
	h.mu.Lock()
	unlockHub := sync.OnceFunc(h.mu.Unlock)
	t.Cleanup(unlockHub)

	session := newBlockingShutdownSession()
	client := &Client{
		ID:    "rendezvoused-stop-race",
		Hub:   h,
		Conn:  session,
		Rooms: make(map[string]bool),
		Send:  make(chan []byte, 1),
		ctx:   context.Background(),
	}
	require.True(t, h.registerClient(client), "Run must receive the reserved registration")
	h.startClientPumps(client, client.ctx)
	select {
	case <-session.readStarted:
	case <-time.After(time.Second):
		t.Fatal("client read pump did not start")
	}

	beforeWait := make(chan struct{}, 4)
	afterWait := make(chan struct{}, 4)
	h.registrationWaitTestHook = func(_ *Client, completed bool) {
		if completed {
			afterWait <- struct{}{}
			return
		}
		beforeWait <- struct{}{}
	}

	unregisterDone := make(chan struct{})
	go func() {
		h.unregisterClient(context.Background(), client)
		close(unregisterDone)
	}()
	stopDone := make(chan struct{})
	go func() {
		h.Stop()
		close(stopDone)
	}()

	select {
	case <-runCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("Stop could not cancel Run while admission was paused on Hub.mu")
	}
	select {
	case <-beforeWait:
	case <-time.After(time.Second):
		t.Fatal("synchronous unregister fallback did not reach the registration barrier")
	}
	select {
	case <-afterWait:
		t.Fatal("fallback passed the registration barrier before Run decided admission")
	case <-time.After(200 * time.Millisecond):
	}
	select {
	case <-unregisterDone:
		t.Fatal("fallback returned before the pending registration decision")
	default:
	}

	unlockHub()
	for name, done := range map[string]<-chan struct{}{
		"Run":                 runDone,
		"Stop":                stopDone,
		"fallback unregister": unregisterDone,
	} {
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatalf("%s did not finish after admission was released", name)
		}
	}

	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	h.mu.RUnlock()
	assert.False(t, registered, "shutdown-rejected client must not remain in Hub.Clients")
	assert.False(t, client.registrationAdmitted.Load(), "shutdown-rejected client must not own an active gauge slot")
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveConnections), "rejected client must not decrement an unowned gauge slot")
	select {
	case <-session.closed:
	default:
		t.Fatal("rejected client's transport was not closed")
	}
	select {
	case _, open := <-client.Send:
		assert.False(t, open, "rejected client's send queue must be closed")
	default:
		t.Fatal("rejected client's send queue remained open")
	}
}

func TestRegisterClientCancelledSendCompletesAdmissionReservation(t *testing.T) {
	h := setupTestHub()
	parent, cancel := context.WithCancel(context.Background())
	defer cancel()
	entered := make(chan struct{})
	release := make(chan struct{})
	gate := &gatedDoneContext{Context: parent, entered: entered, release: release}
	h.lifecycleMu.Lock()
	h.ctx, h.ctxCancel, h.runStarted = gate, cancel, true
	h.lifecycleMu.Unlock()

	client := &Client{ID: "cancelled-registration-reservation", Hub: h, Send: make(chan []byte, 1)}
	result := make(chan bool, 1)
	go func() { result <- h.registerClient(client) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("registration did not evaluate the cancellation branch")
	}
	cancel()
	close(release)
	select {
	case admitted := <-result:
		assert.False(t, admitted, "a canceled unreceived registration must fail")
	case <-time.After(time.Second):
		t.Fatal("registerClient remained blocked after its run context was canceled")
	}
	waitDone := make(chan struct{})
	go func() {
		client.registrationWG.Wait()
		h.clientPumpWG.Wait()
		close(waitDone)
	}()
	select {
	case <-waitDone:
	case <-time.After(time.Second):
		t.Fatal("canceled send leaked a registration or pump reservation")
	}
	h.Stop()
}

func TestRegisterClientRejectsDuplicateClientReservation(t *testing.T) {
	baseline := testutil.ToFloat64(ActiveConnections)
	h := setupTestHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan struct{})
	go func() {
		h.Run(ctx)
		close(runDone)
	}()
	t.Cleanup(func() {
		cancel()
		h.Stop()
		ActiveConnections.Set(baseline)
	})
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)

	session := newBlockingShutdownSession()
	client := &Client{
		ID:    "duplicate-registration-reservation",
		Hub:   h,
		Conn:  session,
		Rooms: make(map[string]bool),
		Send:  make(chan []byte, 1),
		ctx:   context.Background(),
	}
	require.True(t, h.registerClient(client))
	h.startClientPumps(client, client.ctx)
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return h.Clients[client.ID] == client
	}, time.Second, time.Millisecond)
	before := testutil.ToFloat64(ActiveConnections)
	assert.False(t, h.registerClient(client), "a Client can reserve admission only once")
	assert.Equal(t, before, testutil.ToFloat64(ActiveConnections), "duplicate reservation must not create a second metric increment")

	client.Disconnect(1000, "test complete")
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, exists := h.Clients[client.ID]
		return !exists
	}, time.Second, time.Millisecond)
	cancel()
	select {
	case <-runDone:
	case <-time.After(time.Second):
		t.Fatal("Run did not exit after duplicate-reservation test")
	}
	assert.Equal(t, baseline, testutil.ToFloat64(ActiveConnections))
}

type closeNotifyingSession struct {
	*recordingSession
	closed chan struct{}
	once   sync.Once
}

func (s *closeNotifyingSession) Close() error {
	s.once.Do(func() { close(s.closed) })
	return s.recordingSession.Close()
}

func TestCloseClientTransportsInParallelDoesNotWaitForEarlierSocket(t *testing.T) {
	blockedSession := &closeNotifyingSession{recordingSession: &recordingSession{}, closed: make(chan struct{})}
	readySession := &closeNotifyingSession{recordingSession: &recordingSession{}, closed: make(chan struct{})}
	blocked := &Client{Conn: blockedSession}
	ready := &Client{Conn: readySession}
	blocked.writeMu.Lock()
	done := make(chan struct{})
	go func() {
		closeClientTransportsInParallel([]*Client{blocked, ready}, func(client *Client) {
			client.closeTransportWithControlFrame(1001, "test shutdown")
		})
		close(done)
	}()
	select {
	case <-readySession.closed:
		blocked.writeMu.Unlock()
	case <-time.After(time.Second):
		blocked.writeMu.Unlock()
		<-done
		t.Fatal("a socket waiting on writeMu serialized another transport close")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("parallel transport close did not finish after releasing writeMu")
	}
}

func TestDisconnectSessionContextRevokesAllTargetsBeforeTransportCloses(t *testing.T) {
	h := setupTestHub()
	t.Cleanup(h.Stop)
	clients := make([]*Client, 0, 2)
	for _, id := range []string{"revocation-fanout-a", "revocation-fanout-b"} {
		clientCtx, cancel := context.WithCancel(context.Background())
		client := &Client{
			ID:         id,
			UserID:     "revocation-fanout-user",
			SessionJTI: "revocation-fanout-jti",
			Conn:       &recordingSession{},
			Rooms:      make(map[string]bool),
			Send:       make(chan []byte, 1),
			Hub:        h,
			ctx:        clientCtx,
			cancel:     cancel,
		}
		client.writeMu.Lock()
		clients = append(clients, client)
		h.mu.Lock()
		h.Clients[id] = client
		h.mu.Unlock()
	}
	unlocked := false
	unlockWrites := func() {
		if unlocked {
			return
		}
		for _, client := range clients {
			client.writeMu.Unlock()
		}
		unlocked = true
	}
	defer unlockWrites()
	done := make(chan struct{})
	go func() {
		h.disconnectSessionContext(context.Background(), "revocation-fanout-jti", 1008, "revoked")
		close(done)
	}()
	deadline := time.NewTimer(time.Second)
	defer deadline.Stop()
	for _, client := range clients {
		select {
		case <-client.ctx.Done():
		case <-deadline.C:
			unlockWrites()
			<-done
			t.Fatal("a blocked earlier socket delayed cancellation of another revoked session")
		}
	}
	for _, client := range clients {
		if !client.sessionRevoked.Load() {
			unlockWrites()
			<-done
			t.Fatal("session teardown cancelled a client before revoking every matching action gate")
		}
	}
	select {
	case <-done:
		unlockWrites()
		t.Fatal("session teardown completed while transport write locks were held")
	default:
	}
	unlockWrites()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("session teardown did not finish after transport locks were released")
	}
}

func TestScheduleClientEvictionDuringStopDefersCloseUntilRunDrains(t *testing.T) {
	h := setupTestHub()
	t.Cleanup(h.Stop)
	session := &closeNotifyingSession{recordingSession: &recordingSession{}, closed: make(chan struct{})}
	clientCtx, cancel := context.WithCancel(context.Background())
	client := &Client{
		ID:     "stopping-eviction-client",
		UserID: "stopping-eviction-user",
		Conn:   session,
		Hub:    h,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		ctx:    clientCtx,
		cancel: cancel,
	}
	h.mu.Lock()
	h.Clients[client.ID] = client
	h.mu.Unlock()
	h.lifecycleMu.Lock()
	h.ctx = context.Background()
	h.stopped.Store(true)
	h.lifecycleMu.Unlock()
	client.writeMu.Lock()
	unlocked := false
	unlockWrite := func() {
		if !unlocked {
			client.writeMu.Unlock()
			unlocked = true
		}
	}
	defer unlockWrite()
	done := make(chan struct{})
	go func() {
		h.scheduleClientEviction(client)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		unlockWrite()
		<-done
		t.Fatal("eviction blocked Run on a socket write after Stop began")
	}
	assert.ErrorIs(t, clientCtx.Err(), context.Canceled)
	select {
	case <-session.closed:
		t.Fatal("stopping eviction closed its transport before Stop drained Run")
	default:
	}
	h.mu.RLock()
	_, registered := h.Clients[client.ID]
	h.mu.RUnlock()
	assert.True(t, registered, "Stop owns unregister after Run drains")
	unlockWrite()
	h.closeActiveClients(context.Background())
	select {
	case <-session.closed:
	case <-time.After(time.Second):
		t.Fatal("Stop-owned close did not close the deferred eviction")
	}
}

func TestCloseClientTransportsInParallelBoundsWorkerCount(t *testing.T) {
	clients := make([]*Client, maxParallelClientCloses+1)
	for i := range clients {
		clients[i] = &Client{}
	}
	entered := make(chan *Client, len(clients))
	release := make(chan struct{})
	done := make(chan struct{})
	go func() {
		closeClientTransportsInParallel(clients, func(client *Client) {
			entered <- client
			<-release
		})
		close(done)
	}()
	released := false
	finished := false
	defer func() {
		if !released {
			close(release)
		}
		if !finished {
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Error("close worker goroutine remained blocked during test cleanup")
			}
		}
	}()
	for worker := 0; worker < maxParallelClientCloses; worker++ {
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("bounded close workers did not start")
		}
	}
	select {
	case <-entered:
		t.Fatal("close worker limit was exceeded")
	default:
	}
	close(release)
	released = true
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("remaining close job did not start after a worker was released")
	}
	select {
	case <-done:
		finished = true
	case <-time.After(time.Second):
		t.Fatal("bounded close workers did not finish")
	}
}

type replyMockNatsServer struct {
	listener net.Listener
	addr     string
	mu       sync.Mutex
	conns    []net.Conn
}

func newReplyMockNatsServer(t *testing.T) *replyMockNatsServer {
	t.Helper()
	var lc net.ListenConfig
	l, err := lc.Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	s := &replyMockNatsServer{
		listener: l,
		addr:     l.Addr().String(),
	}
	t.Cleanup(func() {
		if closeErr := l.Close(); closeErr != nil && !errors.Is(closeErr, net.ErrClosed) {
			t.Logf("reply mock NATS listener close failed: %v", closeErr)
		}
		s.mu.Lock()
		for _, c := range s.conns {
			if closeErr := c.Close(); closeErr != nil && !errors.Is(closeErr, net.ErrClosed) {
				t.Logf("reply mock NATS conn close failed: %v", closeErr)
			}
		}
		s.mu.Unlock()
	})
	go s.run()
	return s
}

func (s *replyMockNatsServer) Addr() string {
	return "nats://" + s.addr
}

func (s *replyMockNatsServer) run() {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		s.conns = append(s.conns, conn)
		s.mu.Unlock()
		go s.handleConn(conn)
	}
}

func (s *replyMockNatsServer) handleConn(c net.Conn) {
	defer func() {
		if err := c.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
			return
		}
	}()
	info := `INFO {"server_id":"MOCK","version":"2.0.0","host":"127.0.0.1","port":4222,"auth_required":false,"max_payload":1048576}` + "\r\n"
	if _, err := c.Write([]byte(info)); err != nil {
		return
	}
	reader := bufio.NewReader(c)
	subscriptions := make(map[string][]string)
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		if !s.processLine(c, reader, line, subscriptions) {
			return
		}
	}
}

func (s *replyMockNatsServer) processLine(c net.Conn, reader *bufio.Reader, line string, subscriptions map[string][]string) bool {
	if strings.HasPrefix(line, "PING") {
		_, err := c.Write([]byte("PONG\r\n"))
		return err == nil
	}
	fields := strings.Fields(line)
	if len(fields) < 3 {
		return true
	}
	switch fields[0] {
	case "SUB":
		subject := fields[1]
		sid := fields[len(fields)-1]
		subscriptions[subject] = append(subscriptions[subject], sid)
		return true
	case "PUB":
		return s.handlePub(c, reader, fields, subscriptions)
	default:
		return true
	}
}

func (s *replyMockNatsServer) handlePub(c net.Conn, reader *bufio.Reader, fields []string, subscriptions map[string][]string) bool {
	size, parseErr := strconv.Atoi(fields[len(fields)-1])
	if parseErr != nil || size < 0 {
		return false
	}
	payloadWithCRLF := make([]byte, size+2)
	if _, readErr := io.ReadFull(reader, payloadWithCRLF); readErr != nil {
		return false
	}
	payload := payloadWithCRLF[:size]
	reply := ""
	if len(fields) == 4 {
		reply = fields[2]
	}
	for _, sid := range subscriptions[fields[1]] {
		var header string
		if reply != "" {
			header = "MSG " + fields[1] + " " + sid + " " + reply + " " + strconv.Itoa(size) + "\r\n"
		} else {
			header = "MSG " + fields[1] + " " + sid + " " + strconv.Itoa(size) + "\r\n"
		}
		frame := append([]byte(header), payload...)
		frame = append(frame, '\r', '\n')
		if _, writeErr := c.Write(frame); writeErr != nil {
			return false
		}
	}
	return true
}

func TestHubStop_DrainedChatAndNotificationMessagesAreNotBroadcastOrAcked(t *testing.T) {
	oldAck := jetStreamAckFunc
	t.Cleanup(func() { jetStreamAckFunc = oldAck })
	var acks atomic.Int64
	jetStreamAckFunc = func(*nats.Msg) error {
		acks.Add(1)
		return nil
	}

	t.Run("drained chat message during Stop is not broadcast or acked", func(t *testing.T) {
		acks.Store(0)
		server := newReplyMockNatsServer(t)
		nc, err := nats.Connect(server.Addr())
		require.NoError(t, err)
		t.Cleanup(nc.Close)

		h := setupTestHub()
		h.Nats = nc
		h.enableJetStream = true

		var firstEntered atomic.Bool
		msg1Entered := make(chan struct{})
		releaseMsg1 := make(chan struct{})
		var releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(releaseMsg1) }) }
		t.Cleanup(release)

		oldUnmarshal := hubJSONUnmarshalFunc
		t.Cleanup(func() { hubJSONUnmarshalFunc = oldUnmarshal })
		hubJSONUnmarshalFunc = func(data []byte, v any) error {
			if firstEntered.CompareAndSwap(false, true) {
				close(msg1Entered)
				<-releaseMsg1
			}
			return json.Unmarshal(data, v)
		}

		sub, err := nc.Subscribe("chat.room-drain", h.handleChatDeliveryFor(context.Background(), h.enableJetStream, nil))
		require.NoError(t, err)
		h.subs = append(h.subs, sub)
		require.NoError(t, nc.Flush())

		msg1 := []byte(`{"type":"new_message","room":"room-drain","payload":{"type":"new_message","chat_id":"room-drain","content":"first"}}`)
		msg2 := []byte(`{"type":"new_message","room":"room-drain","payload":{"type":"new_message","chat_id":"room-drain","content":"second"}}`)
		require.NoError(t, nc.PublishMsg(&nats.Msg{
			Subject: "chat.room-drain",
			Reply:   "$JS.ACK.CHAT_EVENTS.ws-hub-chat.1.54.54.1700000000000000000.0",
			Data:    msg1,
		}))
		require.NoError(t, nc.PublishMsg(&nats.Msg{
			Subject: "chat.room-drain",
			Reply:   "$JS.ACK.CHAT_EVENTS.ws-hub-chat.1.55.55.1700000000000000000.0",
			Data:    msg2,
		}))
		require.NoError(t, nc.Flush())

		waitForSignal(t, msg1Entered, "first chat message to enter unmarshal")

		stopDone := make(chan struct{})
		go func() {
			h.Stop()
			close(stopDone)
		}()
		require.Eventually(t, func() bool { return h.stopped.Load() }, 2*time.Second, time.Millisecond)

		release()
		select {
		case <-stopDone:
		case <-time.After(2 * time.Second):
			t.Fatal("Hub.Stop did not finish after releasing first chat message")
		}

		for {
			select {
			case got, ok := <-h.Broadcast:
				if !ok {
					assert.Zero(t, acks.Load())
					assert.Zero(t, h.lastChatSeq.Load())
					return
				}
				t.Fatalf("unexpected chat broadcast during Stop: %+v", got)
			default:
				assert.Zero(t, acks.Load())
				assert.Zero(t, h.lastChatSeq.Load())
				return
			}
		}
	})

	t.Run("in-flight notification during Stop is not broadcast or acked", func(t *testing.T) {
		acks.Store(0)
		server := newReplyMockNatsServer(t)
		nc, err := nats.Connect(server.Addr())
		require.NoError(t, err)
		t.Cleanup(nc.Close)

		h := setupTestHub()
		h.Nats = nc
		h.enableJetStream = true

		var entered atomic.Bool
		notifEntered := make(chan struct{})
		releaseNotif := make(chan struct{})
		var releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(releaseNotif) }) }
		t.Cleanup(release)

		oldUnmarshal := hubJSONUnmarshalFunc
		t.Cleanup(func() { hubJSONUnmarshalFunc = oldUnmarshal })
		hubJSONUnmarshalFunc = func(data []byte, v any) error {
			if entered.CompareAndSwap(false, true) {
				close(notifEntered)
				<-releaseNotif
			}
			return json.Unmarshal(data, v)
		}

		sub, err := nc.Subscribe("notifications.user-1", h.handleNotifications(context.Background()))
		require.NoError(t, err)
		h.subs = append(h.subs, sub)
		require.NoError(t, nc.Flush())

		require.NoError(t, nc.PublishMsg(&nats.Msg{
			Subject: "notifications.user-1",
			Reply:   "$JS.ACK.NOTIFICATIONS.ws-hub-notif.1.58.58.1700000000000000000.0",
			Data:    []byte(`{"type":"notification","to":"user-1","payload":{"id":"n-1"}}`),
		}))
		require.NoError(t, nc.Flush())

		waitForSignal(t, notifEntered, "notification to enter unmarshal")

		stopDone := make(chan struct{})
		go func() {
			h.Stop()
			close(stopDone)
		}()
		require.Eventually(t, func() bool { return h.stopped.Load() }, 2*time.Second, time.Millisecond)

		release()
		select {
		case <-stopDone:
		case <-time.After(2 * time.Second):
			t.Fatal("Hub.Stop did not finish after releasing notification")
		}

		assert.Empty(t, h.Broadcast)
		assert.Zero(t, acks.Load())
	})

	t.Run("direct callbacks after Stop are not broadcast or acked", func(t *testing.T) {
		acks.Store(0)
		h := setupTestHub()
		h.enableJetStream = true
		h.Stop()

		chatMsg := &nats.Msg{
			Subject: "chat.room-drain",
			Reply:   "$JS.ACK.CHAT_EVENTS.ws-hub-chat.1.56.56.1700000000000000000.0",
			Data:    []byte(`{"type":"new_message","room":"room-drain","payload":{"type":"new_message","chat_id":"room-drain","content":"late"}}`),
		}
		notifMsg := &nats.Msg{
			Subject: "notifications.user-1",
			Reply:   "$JS.ACK.NOTIFICATIONS.ws-hub-notif.1.57.57.1700000000000000000.0",
			Data:    []byte(`{"type":"notification","to":"user-1","payload":{"id":"n-1"}}`),
		}

		h.handleChatDeliveryFor(context.Background(), h.enableJetStream, nil)(chatMsg)
		h.handleNotifications(context.Background())(notifMsg)

		assert.Empty(t, h.Broadcast)
		assert.Zero(t, acks.Load())
		assert.Zero(t, h.lastChatSeq.Load())
	})

	t.Run("handleNotifications after stopped flag set before drain closes is not broadcast or acked", func(t *testing.T) {
		acks.Store(0)
		h := setupTestHub()
		require.NotNil(t, h.dedupCache)
		h.dedupCache.Add("dup-stopped-id", time.Now())
		h.stopped.Store(true)

		notifMsg := &nats.Msg{
			Subject: "notifications.user-1",
			Reply:   "$JS.ACK.NOTIFICATIONS.ws-hub-notif.1.57.57.1700000000000000000.0",
			Header:  nats.Header{"Nats-Msg-Id": []string{"dup-stopped-id"}},
			Data:    []byte(`{"type":"notification","to":"user-1","payload":{"id":"n-1"}}`),
		}

		h.handleNotifications(context.Background())(notifMsg)

		assert.Empty(t, h.Broadcast)
		assert.Zero(t, acks.Load())
	})

	t.Run("enqueueChatDelivery after Stop is not broadcast or acked", func(t *testing.T) {
		acks.Store(0)
		h := setupTestHub()
		h.enableJetStream = true
		h.Stop()

		chatMsg := &nats.Msg{
			Subject: "chat.room-drain",
			Reply:   "$JS.ACK.CHAT_EVENTS.ws-hub-chat.1.59.59.1700000000000000000.0",
		}
		wsMsg := &Message{
			Type:                  "new_message",
			Room:                  "room-drain",
			Payload:               []byte(`{"type":"new_message","chat_id":"room-drain","content":"stopped"}`),
			MessageReplayMetadata: &MessageReplayMetadata{Seq: 59, Stream: "CHAT_EVENTS"},
		}

		h.enqueueChatDeliveryFor(context.Background(), chatMsg, wsMsg, "msg-stopped", true, nil)

		assert.Empty(t, h.Broadcast)
		assert.Zero(t, acks.Load())
		assert.Zero(t, h.lastChatSeq.Load())
	})
}

func TestHandleWebSocket_StoppedHubPreservesTicket(t *testing.T) {
	mr := miniredis.RunT(t)
	redisClient := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { require.NoError(t, redisClient.Close()) })

	ticket := strings.Repeat("a", 64)
	ticketKey := wsTicketKeyPrefix + ticket
	expiresAt := strconv.FormatInt(time.Now().Add(time.Minute).Unix(), 10)
	require.NoError(t, mr.Set(ticketKey, "user-1:550e8400-e29b-41d4-a716-446655440000:"+expiresAt))

	cfg := &config.Config{SendBufferSize: 1}
	h := mustNewTestHub(t, nil, newTestLogger(), nil, cfg, nil, redisClient)
	h.Stop()

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/ws?ticket="+ticket, nil)
	h.HandleWebSocket(rec, req, cfg)

	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.True(t, mr.Exists(ticketKey), "stopped hub must refuse before consuming the upgrade ticket")
}

func TestAuthorizePostOriginUpgrade_StoppedHubPreservesTicket(t *testing.T) {
	mr := miniredis.RunT(t)
	redisClient := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { require.NoError(t, redisClient.Close()) })

	validTicket := strings.Repeat("b", 64)
	ticketKey := wsTicketKeyPrefix + validTicket
	expiresAt := strconv.FormatInt(time.Now().Add(time.Minute).Unix(), 10)
	require.NoError(t, mr.Set(ticketKey, "user-1:550e8400-e29b-41d4-a716-446655440000:"+expiresAt))

	cfg := &config.Config{SendBufferSize: 1}
	h := mustNewTestHub(t, nil, newTestLogger(), nil, cfg, nil, redisClient)
	t.Cleanup(func() {
		if h.UpgradeLimiter != nil {
			h.UpgradeLimiter.Stop()
		}
	})
	h.stopped.Store(true)

	rec := httptest.NewRecorder()
	_, ok := h.authorizePostOriginUpgrade(context.Background(), rec, validTicket)

	assert.False(t, ok)
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.True(t, mr.Exists(ticketKey), "stopped hub must refuse before consuming the upgrade ticket")
}
