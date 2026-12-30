package hub

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func disconnectableNATS(t *testing.T) *nats.Conn {
	t.Helper()
	server := newMockNatsServer(t)
	conn, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(func() {
		conn.Close()
		server.mu.Lock()
		defer server.mu.Unlock()
		for _, peer := range server.conns {
			if closeErr := peer.Close(); closeErr != nil && !errors.Is(closeErr, net.ErrClosed) {
				t.Errorf("close mock NATS peer: %v", closeErr)
			}
		}
		server.conns = nil
	})
	return conn
}

// admissionSocket runs the production reader against an already-established WebSocket.
// The queued heartbeat is a completion marker for all preceding client commands.
func admissionSocket(t *testing.T, h *Hub, id string) (*Client, *websocket.Conn) {
	t.Helper()
	return socketWithSetup(t, h, id, nil)
}

func socketWithSetup(t *testing.T, h *Hub, id string, setup func(*Client)) (*Client, *websocket.Conn) {
	t.Helper()
	server, socket := newConnPair(t)
	client := newClientOn(h, server, id, rdUser)
	if setup != nil {
		setup(client)
	}
	h.handleRegister(context.Background(), client)
	done := make(chan struct{})
	go func() {
		defer close(done)
		client.ReadPump(client.ctx)
	}()
	t.Cleanup(func() {
		_ = socket.Close()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("WebSocket reader did not stop")
		}
		h.handleUnregister(context.Background(), client)
	})
	return client, socket
}

func sendJoin(t *testing.T, socket *websocket.Conn, room string) {
	t.Helper()
	sendText(t, socket, `{"type":"join","room":"`+room+`"}`)
	sendText(t, socket, `{"type":"heartbeat_ping","nonce":"`+validNonce()+`"}`)
}

func waitForJoin(t *testing.T, client *Client) {
	t.Helper()
	select {
	case frame := <-client.Send:
		require.JSONEq(t, `{"type":"heartbeat_pong","nonce":"`+validNonce()+`"}`, string(frame))
	case <-time.After(3 * time.Second):
		t.Fatal("WebSocket join did not finish")
	}
}

func waitForRetryClose(t *testing.T, socket *websocket.Conn) {
	t.Helper()
	require.NoError(t, socket.SetReadDeadline(time.Now().Add(2*time.Second)))
	_, _, err := socket.ReadMessage()
	var closeErr *websocket.CloseError
	require.ErrorAs(t, err, &closeErr, "temporary room admission failure must close the socket")
	require.NotNil(t, closeErr)
	require.Equal(t, websocket.CloseTryAgainLater, closeErr.Code)
}

func TestTemporaryJoinFailureClosesForRetryAndRejoins(t *testing.T) {
	server, calls := backendAnswer(t, http.StatusOK)
	auth := mustNewTestAuthClient(t, server.URL, "", nil)
	h := setupTestHub()
	h.authClient = auth
	h.authCacheTracked.Store(true)
	var connected atomic.Bool
	connected.Store(true)
	h.revocationConnected = func(*nats.Conn) bool { return connected.Load() }
	t.Cleanup(h.Stop)
	first, socket := admissionSocket(t, h, "retry-close")

	connected.Store(false)
	sendText(t, socket, `{"type":"join","room":"`+rdRoom+`"}`)
	waitForRetryClose(t, socket)
	require.False(t, first.isInRoom(rdRoom))
	require.Zero(t, calls.Load())

	connected.Store(true)
	require.NoError(t, h.completeAuthCacheReset(context.Background()))
	replacement, retrySocket := admissionSocket(t, h, "retry-reconnected")
	sendJoin(t, retrySocket, rdRoom)
	waitForJoin(t, replacement)
	require.True(t, replacement.isInRoom(rdRoom), "the replacement socket must rejoin after recovery")
	require.EqualValues(t, 1, calls.Load())
}

func TestDisconnectBeforeMembershipPublicationRejectsJoin(t *testing.T) {
	server, _ := backendAnswer(t, http.StatusOK)
	cache := mustNewTestAuthClient(t, server.URL, "", nil)
	require.True(t, cache.CanJoinRoom(context.Background(), rdUser, rdRoom))
	auth := &heldCacheAnswer{
		InternalAPIAuthClient: cache,
		started:               make(chan struct{}),
		release:               make(chan struct{}),
	}
	nc := disconnectableNATS(t)
	h := setupTestHub()
	h.Nats = nc
	h.authClient = auth
	h.authCacheTracked.Store(true)
	t.Cleanup(h.Stop)
	client, socket := admissionSocket(t, h, "blocked-commit")
	var releaseAuth sync.Once
	t.Cleanup(func() { releaseAuth.Do(func() { close(auth.release) }) })
	sendText(t, socket, `{"type":"join","room":"`+rdRoom+`"}`)
	waitRoomMembershipSignal(t, auth.started, "cached authorization did not finish")

	// The generation read lock identifies the final authorization section.
	// Holding Hub.mu forces the join to pause before publishing membership.
	h.mu.Lock()
	var unlockHub sync.Once
	defer unlockHub.Do(h.mu.Unlock)
	releaseAuth.Do(func() { close(auth.release) })
	require.Eventually(t, func() bool {
		if cache.genMu.TryLock() {
			cache.genMu.Unlock()
			return false
		}
		return true
	}, 2*time.Second, time.Millisecond, "join did not reach the final authorization section")
	nc.Close()
	unlockHub.Do(h.mu.Unlock)
	waitForRetryClose(t, socket)
	require.False(t, client.isInRoom(rdRoom), "a disconnected hub must not publish membership after the fence")
}

func TestNewWebSocketRejectsImmediatelyOnNATSDisconnect(t *testing.T) {
	mr, redisClient := newMiniredisClient(t)
	require.NoError(t, mr.Set(wsTicketKeyPrefix+validTicket, rdUser+":"+validSessionJTI+":9999999999"))
	nc := disconnectableNATS(t)
	h := setupTestHub()
	h.Nats = nc
	h.revocationRedisClient = redisClient
	h.authCacheTracked.Store(true)
	t.Cleanup(h.Stop)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("hub run loop did not stop")
		}
	})
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, 2*time.Second, time.Millisecond)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.HandleWebSocket(w, r, &config.Config{SendBufferSize: 8})
	}))
	t.Cleanup(server.Close)

	// This is the interval before either watchdog updates its admission flag.
	nc.Close()
	require.False(t, nc.IsConnected())
	socket, response, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"?ticket="+validTicket, nil)
	if socket != nil {
		_ = socket.Close()
	}
	if response != nil && response.Body != nil {
		defer response.Body.Close()
	}
	require.Error(t, err, "an upgrade during the NATS outage must be refused")
	require.NotNil(t, response)
	require.Equal(t, http.StatusServiceUnavailable, response.StatusCode)
	require.True(t, mr.Exists(wsTicketKeyPrefix+validTicket), "a refused upgrade must preserve its one-time ticket")
}

func TestExistingSocketRejectsCachedAllowImmediatelyOnNATSDisconnect(t *testing.T) {
	server, calls := backendAnswer(t, http.StatusOK)
	auth := mustNewTestAuthClient(t, server.URL, "", nil)
	require.True(t, auth.CanJoinRoom(context.Background(), rdUser, rdRoom))

	nc := disconnectableNATS(t)
	h := setupTestHub()
	h.Nats = nc
	h.authClient = auth
	h.authCacheTracked.Store(true)
	t.Cleanup(h.Stop)
	client, socket := admissionSocket(t, h, "cached")

	// Close the real NATS connection before either admission watchdog polls it.
	// The cached allow must not authorize an action on the existing socket.
	nc.Close()
	require.False(t, nc.IsConnected())
	sendText(t, socket, `{"type":"join","room":"`+rdRoom+`"}`)
	waitForRetryClose(t, socket)
	require.False(t, client.isInRoom(rdRoom), "a cached allow must not admit a join during a NATS outage")
	require.EqualValues(t, 1, calls.Load(), "the test must begin with a cached allow")
}

type heldCacheAnswer struct {
	*InternalAPIAuthClient
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (a *heldCacheAnswer) CanJoinRoom(ctx context.Context, userID, roomID string) bool {
	allowed := a.InternalAPIAuthClient.CanJoinRoom(ctx, userID, roomID)
	a.once.Do(func() { close(a.started) })
	select {
	case <-a.release:
		return allowed
	case <-ctx.Done():
		return false
	}
}

// CheckRoomJoin routes the hub's status lookup through the held CanJoinRoom, so
// the wrapper still controls when the answer reaches the join.
func (a *heldCacheAnswer) CheckRoomJoin(ctx context.Context, userID, roomID string) (allowed, unavailable bool) {
	return a.CanJoinRoom(ctx, userID, roomID), false
}

func TestExistingSocketRejectsCachedAnswerRetiredBeforeCommit(t *testing.T) {
	server, calls := backendAnswer(t, http.StatusOK)
	cache := mustNewTestAuthClient(t, server.URL, "", nil)
	require.True(t, cache.CanJoinRoom(context.Background(), rdUser, rdRoom))
	auth := &heldCacheAnswer{
		InternalAPIAuthClient: cache,
		started:               make(chan struct{}),
		release:               make(chan struct{}),
	}
	var releaseOnce sync.Once
	h := setupTestHub()
	h.authClient = auth
	h.authCacheTracked.Store(true)
	h.revocationConnected = func(*nats.Conn) bool { return true }
	t.Cleanup(h.Stop)
	client, socket := admissionSocket(t, h, "held-cache")
	t.Cleanup(func() { releaseOnce.Do(func() { close(auth.release) }) })

	sendText(t, socket, `{"type":"join","room":"`+rdRoom+`"}`)
	waitRoomMembershipSignal(t, auth.started, "cached authorization did not finish")
	// Keep the NATS count constant to isolate the cache-generation fence from
	// the separate reconnect-count check.
	require.NoError(t, h.completeAuthCacheReset(context.Background()))
	releaseOnce.Do(func() { close(auth.release) })
	waitForRetryClose(t, socket)
	require.False(t, client.isInRoom(rdRoom), "the generation fence must reject an allow returned before reset")
	require.EqualValues(t, 1, calls.Load())

	// A reconnected socket obtains a fresh allow in the current generation.
	replacement, replacementSocket := admissionSocket(t, h, "held-cache-reconnected")
	sendJoin(t, replacementSocket, rdRoom)
	waitForJoin(t, replacement)
	require.True(t, replacement.isInRoom(rdRoom))
	require.EqualValues(t, 2, calls.Load())
}

func TestExistingSocketHonorsEachAdmissionBarrier(t *testing.T) {
	server, calls := backendAnswer(t, http.StatusOK)
	auth := mustNewTestAuthClient(t, server.URL, "", nil)
	require.True(t, auth.CanJoinRoom(context.Background(), rdUser, rdRoom))
	h := setupTestHub()
	h.authClient = auth
	h.authCacheTracked.Store(true)
	h.revocationConnected = func(*nats.Conn) bool { return true }
	var reconnects atomic.Uint64
	h.natsReconnectCount = func(*nats.Conn) uint64 { return reconnects.Load() }
	t.Cleanup(h.Stop)
	replayClient, replaySocket := admissionSocket(t, h, "replay-barrier")
	resetClient, resetSocket := admissionSocket(t, h, "reset-barrier")
	reconnectClient, reconnectSocket := admissionSocket(t, h, "reconnect-barrier")

	h.revocationCatchingUp.Store(true)
	sendText(t, replaySocket, `{"type":"join","room":"`+rdRoom+`"}`)
	waitForRetryClose(t, replaySocket)
	require.False(t, replayClient.isInRoom(rdRoom), "revocation replay must also gate existing joins")
	h.revocationCatchingUp.Store(false)
	h.authCacheAdmissionClosed.Store(true)
	sendText(t, resetSocket, `{"type":"join","room":"`+rdRoom+`"}`)
	waitForRetryClose(t, resetSocket)
	require.False(t, resetClient.isInRoom(rdRoom), "an incomplete reset must gate existing joins")
	h.authCacheAdmissionClosed.Store(false)
	reconnects.Add(1)
	sendText(t, reconnectSocket, `{"type":"join","room":"`+rdRoom+`"}`)
	waitForRetryClose(t, reconnectSocket)
	require.False(t, reconnectClient.isInRoom(rdRoom), "a newly observed reconnect must close admission before the watcher")
	require.EqualValues(t, 1, calls.Load())
}

func TestAuthoritativeDenialLeavesSocketOpen(t *testing.T) {
	server, calls := backendAnswer(t, http.StatusForbidden)
	h := setupTestHub()
	h.authClient = mustNewTestAuthClient(t, server.URL, "", nil)
	h.authCacheTracked.Store(true)
	h.revocationConnected = func(*nats.Conn) bool { return true }
	t.Cleanup(h.Stop)
	client, socket, _ := startClientWithBeforePumps(t, h, 8, true, func(client *Client, _ <-chan struct{}) {
		client.UserID = rdUser
	})

	sendJoin(t, socket, rdRoom)
	_, response := readJSON(t, socket)
	require.Equal(t, "heartbeat_pong", response["type"], "an ordinary denial must not close the socket")
	require.False(t, client.isInRoom(rdRoom))
	require.EqualValues(t, 1, calls.Load())
}

func TestEmptyReplayDoesNotCreateRoomMembership(t *testing.T) {
	h := setupTestHub()
	t.Cleanup(h.Stop)
	client, _ := admissionSocket(t, h, "empty-replay")
	h.mu.Lock()
	replay := client.prepareRoomReplayLocked(client.ctx, "")
	h.mu.Unlock()
	require.NotNil(t, replay)
	require.False(t, client.isInRoom(""))
	h.mu.RLock()
	_, registered := h.Rooms[""]
	h.mu.RUnlock()
	require.False(t, registered)
	client.cancelRoomReplay("")
}

type observedFlight struct {
	*InternalAPIAuthClient
	requests atomic.Int32
	waiter   *flightContext
}

type flightContext struct {
	context.Context
	armed    atomic.Bool
	observed chan struct{}
	once     sync.Once
}

func (c *flightContext) Done() <-chan struct{} {
	if c.armed.Load() {
		c.once.Do(func() { close(c.observed) })
	}
	return c.Context.Done()
}

func (a *observedFlight) CanJoinRoom(ctx context.Context, userID, roomID string) bool {
	if a.requests.Add(1) == 2 {
		a.waiter.armed.Store(true)
	}
	return a.InternalAPIAuthClient.CanJoinRoom(ctx, userID, roomID)
}

// CheckRoomJoin keeps the hub's status lookup on the counted CanJoinRoom path.
func (a *observedFlight) CheckRoomJoin(ctx context.Context, userID, roomID string) (allowed, unavailable bool) {
	return a.CanJoinRoom(ctx, userID, roomID), false
}

func TestExistingSocketsRejectSingleFlightAllowAcrossReset(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusForbidden)
	}))
	t.Cleanup(server.Close)
	auth := &observedFlight{
		InternalAPIAuthClient: mustNewTestAuthClient(t, server.URL, "", nil),
	}
	h := setupTestHub()
	h.authClient = auth
	h.authCacheTracked.Store(true)
	var connected atomic.Bool
	connected.Store(true)
	h.revocationConnected = func(*nats.Conn) bool { return connected.Load() }
	var reconnects atomic.Uint64
	h.natsReconnectCount = func(*nats.Conn) uint64 { return reconnects.Load() }
	t.Cleanup(h.Stop)
	first, socket1 := admissionSocket(t, h, "first")
	waiter, socket2 := socketWithSetup(t, h, "waiter", func(client *Client) {
		auth.waiter = &flightContext{Context: client.ctx, observed: make(chan struct{})}
		client.ctx = auth.waiter
	})
	afterReset, socket3 := admissionSocket(t, h, "after-reset")
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })

	sendText(t, socket1, `{"type":"join","room":"`+rdRoom+`"}`)
	waitRoomMembershipSignal(t, started, "backend authorization did not start")
	sendText(t, socket2, `{"type":"join","room":"`+rdRoom+`"}`)
	waitRoomMembershipSignal(t, auth.waiter.observed, "second socket did not attach to the flight")
	require.EqualValues(t, 1, calls.Load(), "the waiter must share the first backend request")

	connected.Store(false)
	reconnects.Add(1)
	h.closeAndObserveNATSSession(reconnects.Load())
	connected.Store(true)
	require.NoError(t, h.completeAuthCacheReset(context.Background()))
	// This test exercises cache single-flight behavior after both admission barriers clear.
	oldConsumerInfo := revocationConsumerInfoFunc
	t.Cleanup(func() { revocationConsumerInfoFunc = oldConsumerInfo })
	revocationConsumerInfoFunc = func(*nats.Subscription) (*nats.ConsumerInfo, error) {
		return &nats.ConsumerInfo{}, nil
	}
	reason := ""
	h.checkRevocationCatchUp(context.Background(), nil, &reason)
	require.False(t, h.AdmissionClosed())

	// The post-reset join must start a new flight without waiting for the old
	// allow, and the current backend denial must leave this socket open.
	sendJoin(t, socket3, rdRoom)
	waitForJoin(t, afterReset)
	require.False(t, afterReset.isInRoom(rdRoom))
	require.EqualValues(t, 2, calls.Load(), "the post-reset join must use a new backend request")
	releaseOnce.Do(func() { close(release) })
	waitForRetryClose(t, socket1)
	waitForRetryClose(t, socket2)
	require.False(t, first.isInRoom(rdRoom))
	require.False(t, waiter.isInRoom(rdRoom))
}

// TestJoinDuringAnInvalidationJoinsOnTheSameSocket: a member whose join meets a
// running invalidation joins once it ends, without a new connection.
func TestJoinDuringAnInvalidationJoinsOnTheSameSocket(t *testing.T) {
	_, rc := newMiniredisClient(t)
	deleted, release := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	rc.AddHook(targetedInvalidationDeleteHook{after: func() {
		close(deleted)
		<-release
	}})
	server, calls := backendAnswer(t, http.StatusOK)
	auth := mustNewTestAuthClient(t, server.URL, "", rc)
	waiting := make(chan struct{})
	var waitingOnce sync.Once
	auth.barrierWait = func(ctx context.Context, lifted <-chan struct{}) bool {
		waitingOnce.Do(func() { close(waiting) })
		return waitForRoomBarrier(ctx, lifted)
	}
	h := setupTestHub()
	h.authClient = auth
	h.authCacheTracked.Store(true)
	h.revocationConnected = func(*nats.Conn) bool { return true }
	t.Cleanup(h.Stop)
	client, socket := admissionSocket(t, h, "join-during-invalidation")
	invalidated := make(chan error, 1)
	go func() {
		invalidated <- auth.invalidateRoomAuthorizationCache(context.Background(), rdUser, rdRoom)
	}()
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	waitRoomMembershipSignal(t, deleted, "invalidation did not reach DEL")

	sendJoin(t, socket, rdRoom)
	waitRoomMembershipSignal(t, waiting, "the join did not wait for the invalidation")
	require.False(t, client.isInRoom(rdRoom))
	releaseOnce.Do(func() { close(release) })
	require.NoError(t, <-invalidated)

	// The pong follows the join on the same, still open socket.
	waitForJoin(t, client)
	require.True(t, client.isInRoom(rdRoom))
	require.EqualValues(t, 1, calls.Load())
}
