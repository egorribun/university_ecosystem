package hub

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func newPerUserLimitTestHub(t *testing.T, logger *slog.Logger, cfg *config.Config) *Hub {
	t.Helper()
	h, err := NewHub(nil, logger, &mockAuthClient{allowed: true}, cfg, nil)
	require.NoError(t, err)
	h.sessionRevocationCheck = func(context.Context, string) error { return nil }
	t.Cleanup(h.Stop)
	return h
}

func startHubLoopForTest(t *testing.T, h *Hub) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		h.Run(ctx)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Error("hub run loop did not exit during cleanup")
		}
	})
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)
}

func registerSocketClient(t *testing.T, h *Hub, id, userID string) (*Client, *websocket.Conn) {
	t.Helper()
	serverConn, peerConn := newConnPair(t)
	client := newClientOn(h, serverConn, id, userID)
	require.True(t, h.registerClient(client))
	h.startClientPumps(client, client.ctx)
	return client, peerConn
}

func assertRejectedForPerUserLimit(t *testing.T, peer *websocket.Conn, client *Client) {
	t.Helper()
	require.NoError(t, peer.SetReadDeadline(time.Now().Add(time.Second)))
	_, _, readErr := peer.ReadMessage()
	var closeErr *websocket.CloseError
	require.ErrorAs(t, readErr, &closeErr)
	if closeErr == nil {
		t.Fatal("expected websocket close error")
	}
	assert.Equal(t, websocket.ClosePolicyViolation, closeErr.Code)
	assert.Equal(t, "max connections per user reached", closeErr.Text)

	select {
	case _, open := <-client.Send:
		assert.False(t, open, "rejected client send channel must be closed")
	case <-time.After(time.Second):
		t.Fatal("rejected client send channel was not closed")
	}
}

func TestNewHub_MaxConnectionsPerUserDefaultsAndOverride(t *testing.T) {
	hDefault := newPerUserLimitTestHub(t, nil, nil)
	assert.Equal(t, 20, config.DefaultMaxConnectionsPerUser)
	assert.Equal(t, config.DefaultMaxConnectionsPerUser, hDefault.maxConnectionsPerUser)

	hCustom := newPerUserLimitTestHub(t, nil, &config.Config{MaxConnectionsPerUser: 5})
	assert.Equal(t, 5, hCustom.maxConnectionsPerUser)
}

type lockedLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func assertRejectionLogOmitsUserID(t *testing.T, logs, userID, clientID string, limit int) {
	t.Helper()
	assert.NotEmpty(t, logs)
	assert.NotContains(t, logs, userID)

	foundWarning := false
	for _, line := range strings.Split(strings.TrimSpace(logs), "\n") {
		if line == "" {
			continue
		}
		var entry map[string]any
		require.NoError(t, json.Unmarshal([]byte(line), &entry))
		if entry["msg"] != "WebSocket connection rejected: per-user connection limit reached" {
			continue
		}
		foundWarning = true
		_, hasUserID := entry["user_id"]
		assert.False(t, hasUserID)
		assert.Equal(t, clientID, entry["id"])
		assert.Equal(t, float64(limit), entry["limit"])
	}
	assert.True(t, foundWarning, "expected per-user limit rejection warning log entry")
}

func TestHub_MaxConnectionsPerUserEnforcesLimitAndPreservesOtherUsers(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })
	beforeFailures := testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("max_connections_per_user"))

	var logBuf lockedLogBuffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	h := newPerUserLimitTestHub(t, logger, &config.Config{
		MaxClients:            100,
		MaxConnectionsPerUser: 20,
		BroadcastBufferSize:   16,
		BroadcastWorkers:      1,
	})
	startHubLoopForTest(t, h)

	const (
		userA = "user-a"
		userB = "user-b"
	)
	userAClients := make([]*Client, 0, 20)
	for i := range 20 {
		client, _ := registerSocketClient(t, h, fmt.Sprintf("conn-a-%d", i), userA)
		userAClients = append(userAClients, client)
	}
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.Clients) == 20 && len(h.clientsByUserID[userA]) == 20
	}, time.Second, time.Millisecond)

	rejected, rejectedPeer := registerSocketClient(t, h, "conn-a-20", userA)
	assertRejectedForPerUserLimit(t, rejectedPeer, rejected)

	h.mu.RLock()
	_, rejectedPresent := h.Clients[rejected.ID]
	clientCount := len(h.Clients)
	userACount := len(h.clientsByUserID[userA])
	h.mu.RUnlock()
	assert.False(t, rejectedPresent)
	assert.Equal(t, 20, clientCount)
	assert.Equal(t, 20, userACount)
	assert.Equal(t, baselineConnections+20, testutil.ToFloat64(ActiveConnections))
	assert.Equal(t, beforeFailures+1, testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("max_connections_per_user")))
	assertRejectionLogOmitsUserID(t, logBuf.String(), userA, "conn-a-20", 20)

	userBClient, _ := registerSocketClient(t, h, "conn-b-0", userB)
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, present := h.Clients[userBClient.ID]
		return present && len(h.Clients) == 21 && len(h.clientsByUserID[userB]) == 1
	}, time.Second, time.Millisecond)

	h.unregisterClient(t.Context(), userAClients[0])
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.clientsByUserID[userA]) == 19
	}, time.Second, time.Millisecond)

	replacement, _ := registerSocketClient(t, h, "conn-a-replacement", userA)
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, present := h.Clients[replacement.ID]
		return present && len(h.Clients) == 21 && len(h.clientsByUserID[userA]) == 20
	}, time.Second, time.Millisecond)
}

func TestHub_MaxConnectionsPerUserNilLoggerDoesNotPanic(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	h := newPerUserLimitTestHub(t, nil, &config.Config{
		MaxClients:            10,
		MaxConnectionsPerUser: 1,
		BroadcastBufferSize:   4,
		BroadcastWorkers:      1,
	})
	server1, _ := newConnPair(t)
	first := newClientOn(h, server1, "nil-log-1", "user-nil-log")
	h.handleRegister(t.Context(), first)

	server2, peer2 := newConnPair(t)
	second := newClientOn(h, server2, "nil-log-2", "user-nil-log")
	assert.NotPanics(t, func() {
		h.handleRegister(t.Context(), second)
	})
	assertRejectedForPerUserLimit(t, peer2, second)
}

type blockingCloseSession struct {
	*recordingSession
	mu               sync.Mutex
	closeEntered     chan struct{}
	closeEnteredOnce sync.Once
	releaseClose     chan struct{}
	releaseCloseOnce sync.Once
	recordedCode     int
	recordedReason   string
}

func newBlockingCloseSession() *blockingCloseSession {
	return &blockingCloseSession{
		recordingSession: &recordingSession{},
		closeEntered:     make(chan struct{}),
		releaseClose:     make(chan struct{}),
	}
}

func (s *blockingCloseSession) release() {
	s.releaseCloseOnce.Do(func() { close(s.releaseClose) })
}

func (s *blockingCloseSession) WriteMessage(messageType int, data []byte) error {
	if messageType == websocket.CloseMessage {
		s.mu.Lock()
		if len(data) >= 2 {
			s.recordedCode = int(binary.BigEndian.Uint16(data[:2]))
			s.recordedReason = string(data[2:])
		}
		s.mu.Unlock()
		s.closeEnteredOnce.Do(func() { close(s.closeEntered) })
		<-s.releaseClose
	}
	return nil
}

func (s *blockingCloseSession) Close() error {
	s.closeEnteredOnce.Do(func() { close(s.closeEntered) })
	<-s.releaseClose
	return nil
}

func (s *blockingCloseSession) closeCode() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.recordedCode
}

func (s *blockingCloseSession) closeReason() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.recordedReason
}

func TestHub_RejectMaxConnectionsPerUserCleansRoomMembershipAndDoesNotBlockRun(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	logger := slog.New(slog.NewJSONHandler(&lockedLogBuffer{}, nil))
	h := newPerUserLimitTestHub(t, logger, &config.Config{
		MaxClients:            10,
		MaxConnectionsPerUser: 1,
		BroadcastBufferSize:   4,
		BroadcastWorkers:      1,
	})
	startHubLoopForTest(t, h)

	const (
		userA = "user-a"
		userB = "user-b"
		room  = "room-per-user-race"
	)
	client1 := newStalledTestClient(t, h, "per-user-1", userA, 4, newBlockingWriteSession(false))
	select {
	case h.Register <- client1:
	case <-time.After(time.Second):
		t.Fatal("timed out registering initial client")
	}
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.Clients) == 1
	}, time.Second, time.Millisecond)

	sess2 := newBlockingCloseSession()
	client2 := newStalledTestClient(t, h, "per-user-2", userA, 4, sess2)
	t.Cleanup(sess2.release)
	client2.JoinRoom(room)

	select {
	case h.Register <- client2:
	case <-time.After(time.Second):
		t.Fatal("timed out sending rejected client to Register")
	}
	select {
	case <-sess2.closeEntered:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for rejected client close write")
	}

	joinDone := make(chan struct{})
	go func() {
		defer close(joinDone)
		client2.handleJoin(client2.ctx, Message{Type: "join", Room: room})
	}()
	t.Cleanup(func() {
		sess2.release()
		select {
		case <-joinDone:
		case <-time.After(time.Second):
			t.Error("concurrent handleJoin did not exit during cleanup")
		}
	})

	userBClient := newStalledTestClient(t, h, "per-user-b1", userB, 4, newBlockingWriteSession(false))
	select {
	case h.Register <- userBClient:
	case <-time.After(time.Second):
		t.Fatal("Hub.Run blocked while closing rejected per-user client")
	}
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, present := h.Clients[userBClient.ID]
		return present
	}, time.Second, time.Millisecond, "userB client must register while rejected close write is blocked")

	sess2.release()
	h.clientEvictionWG.Wait()
	select {
	case <-joinDone:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for concurrent handleJoin to exit")
	}

	h.mu.RLock()
	roomMembers := len(h.Rooms[room])
	_, c2Present := h.Clients[client2.ID]
	_, c1Present := h.Clients[client1.ID]
	_, bPresent := h.Clients[userBClient.ID]
	h.mu.RUnlock()

	client2.mu.Lock()
	c2Rooms := len(client2.Rooms)
	client2.mu.Unlock()

	assert.Zero(t, roomMembers)
	assert.Zero(t, c2Rooms)
	select {
	case _, open := <-client2.Send:
		assert.False(t, open, "rejected client send channel must be closed")
	case <-time.After(time.Second):
		t.Fatal("rejected client send channel was not closed")
	}
	assert.Equal(t, websocket.ClosePolicyViolation, sess2.closeCode())
	assert.Equal(t, "max connections per user reached", sess2.closeReason())
	assert.False(t, c2Present)
	assert.True(t, c1Present)
	assert.True(t, bPresent)
}

func TestHub_RejectMaxClientsCleansRoomMembershipAndDoesNotBlockRun(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	logger := slog.New(slog.NewJSONHandler(&lockedLogBuffer{}, nil))
	h := newPerUserLimitTestHub(t, logger, &config.Config{
		MaxClients:            1,
		MaxConnectionsPerUser: 10,
		BroadcastBufferSize:   4,
		BroadcastWorkers:      1,
	})
	startHubLoopForTest(t, h)

	const (
		userA = "user-a"
		userB = "user-b"
		room  = "room-max-clients-race"
	)
	client1 := newStalledTestClient(t, h, "max-clients-1", userA, 4, newBlockingWriteSession(false))
	select {
	case h.Register <- client1:
	case <-time.After(time.Second):
		t.Fatal("timed out registering initial client")
	}
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.Clients) == 1
	}, time.Second, time.Millisecond)

	sess2 := newBlockingCloseSession()
	client2 := newStalledTestClient(t, h, "max-clients-2", userB, 4, sess2)
	t.Cleanup(sess2.release)
	client2.JoinRoom(room)

	select {
	case h.Register <- client2:
	case <-time.After(time.Second):
		t.Fatal("timed out sending rejected client to Register")
	}
	select {
	case <-sess2.closeEntered:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for rejected client close")
	}

	select {
	case h.Unregister <- client1:
	case <-time.After(time.Second):
		t.Fatal("Hub.Run blocked while closing rejected client at max capacity")
	}
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, present := h.Clients[client1.ID]
		return !present
	}, time.Second, time.Millisecond, "client1 must unregister while rejected close is blocked")

	sess2.release()
	h.clientEvictionWG.Wait()

	h.mu.RLock()
	roomMembers := len(h.Rooms[room])
	_, c2Present := h.Clients[client2.ID]
	h.mu.RUnlock()

	client2.mu.Lock()
	c2Rooms := len(client2.Rooms)
	client2.mu.Unlock()

	assert.Zero(t, roomMembers)
	assert.Zero(t, c2Rooms)
	select {
	case _, open := <-client2.Send:
		assert.False(t, open, "rejected client send channel must be closed")
	case <-time.After(time.Second):
		t.Fatal("rejected client send channel was not closed")
	}
	assert.False(t, c2Present)
}

func TestHub_RejectMaxConnectionsPerUserWithQueuedJoinThroughRunLoop(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	logger := slog.New(slog.NewJSONHandler(&lockedLogBuffer{}, nil))
	h := newPerUserLimitTestHub(t, logger, &config.Config{
		MaxClients:            100,
		MaxConnectionsPerUser: 1,
		BroadcastBufferSize:   16,
		BroadcastWorkers:      1,
	})
	startHubLoopForTest(t, h)

	const (
		userA = "user-a"
		room  = "room-socket-race"
	)
	registerSocketClient(t, h, "race-initial", userA)
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.Clients) == 1
	}, time.Second, time.Millisecond)

	joinFrame := []byte(`{"type":"join","room":"room-socket-race"}`)
	for i := range 20 {
		serverConn, peerConn := newConnPair(t)
		c := newClientOn(h, serverConn, fmt.Sprintf("race-conn-%d", i), userA)
		require.NoError(t, peerConn.WriteMessage(websocket.TextMessage, joinFrame))
		require.True(t, h.registerClient(c))
		h.startClientPumps(c, c.ctx)

		require.NoError(t, peerConn.SetReadDeadline(time.Now().Add(time.Second)))
		_, _, readErr := peerConn.ReadMessage()
		var closeErr *websocket.CloseError
		require.ErrorAs(t, readErr, &closeErr)
		require.NotNil(t, closeErr)
		assert.Equal(t, websocket.ClosePolicyViolation, closeErr.Code)
		assert.Equal(t, "max connections per user reached", closeErr.Text)

		// The write pump may send the reserved close frame before Run has added
		// its close goroutine, so let registration finish before waiting.
		c.registrationWG.Wait()
		h.clientEvictionWG.Wait()
		require.Eventually(t, func() bool {
			if c.ctx.Err() == nil || h.isRoomMember(room, c) {
				return false
			}
			select {
			case _, open := <-c.Send:
				return !open
			default:
				return false
			}
		}, time.Second, time.Millisecond, "rejected client %s must leave room, cancel context, and close send channel", c.ID)

		h.mu.RLock()
		roomMembers := len(h.Rooms[room])
		h.mu.RUnlock()
		assert.Zero(t, roomMembers, "room must have no remaining members after iteration %d", i)
	}
}

// The browser takes a heartbeat_pong as the sign that it was let in, so a
// connection that is about to be refused must not answer anything.
func TestHub_RefusedConnectionAnswersNoPingBeforeItsAdmission(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	reached := make(chan struct{})
	var once sync.Once
	originalHook := beforeAdmissionWaitHook
	// Registered before the hub starts, so it restores after the hub stopped.
	t.Cleanup(func() { beforeAdmissionWaitHook = originalHook })
	beforeAdmissionWaitHook = func(c *Client) {
		if c.ID == "refused" {
			once.Do(func() { close(reached) })
		}
	}

	logger := slog.New(slog.NewJSONHandler(&lockedLogBuffer{}, nil))
	h := newPerUserLimitTestHub(t, logger, &config.Config{
		MaxClients:            10,
		MaxConnectionsPerUser: 1,
		BroadcastBufferSize:   16,
		BroadcastWorkers:      1,
	})
	startHubLoopForTest(t, h)
	registerSocketClient(t, h, "admitted", "user-a")
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.Clients) == 1
	}, time.Second, time.Millisecond)

	serverConn, peerConn := newConnPair(t)
	refused := newClientOn(h, serverConn, "refused", "user-a")
	ping := fmt.Appendf(nil, `{"type":"heartbeat_ping","nonce":%q}`, strings.Repeat("0f", 16))
	require.NoError(t, peerConn.WriteMessage(websocket.TextMessage, ping))

	// Holds the Run loop before it decides about the connection.
	h.mu.Lock()
	require.True(t, h.registerClient(refused))
	h.startClientPumps(refused, refused.ctx)
	// The read pump holds the ping and is about to wait for the decision.
	held := false
	select {
	case <-reached:
		held = true
	case <-time.After(time.Second):
	}
	h.mu.Unlock()
	require.True(t, held, "the ping did not reach the wait for admission")

	assertRejectedForPerUserLimit(t, peerConn, refused)
}

type closeFrameSpySession struct {
	*recordingSession
	mu          sync.Mutex
	closeWrites int
}

func (s *closeFrameSpySession) WriteMessage(messageType int, _ []byte) error {
	if messageType == websocket.CloseMessage {
		s.mu.Lock()
		s.closeWrites++
		s.mu.Unlock()
	}
	return nil
}

func (s *closeFrameSpySession) closeWriteCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closeWrites
}

func TestHub_RejectRegistrationOnStoppedHubClosesSynchronously(t *testing.T) {
	baselineConnections := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(baselineConnections) })

	logger := slog.New(slog.NewJSONHandler(&lockedLogBuffer{}, nil))
	h := newPerUserLimitTestHub(t, logger, &config.Config{
		MaxClients:            10,
		MaxConnectionsPerUser: 1,
		BroadcastBufferSize:   4,
		BroadcastWorkers:      1,
	})
	h.stopped.Store(true)

	sess := newBlockingWriteSession(false)
	client := newStalledTestClient(t, h, "stopped-reject", "user-stopped", 4, sess)
	client.JoinRoom("room-stopped-reject")

	h.rejectRegistration(t.Context(), client, websocket.ClosePolicyViolation, "max connections per user reached", "")

	select {
	case <-sess.closed:
	default:
		t.Fatal("stopped hub must close rejected transport synchronously")
	}
	assert.Equal(t, websocket.ClosePolicyViolation, sess.closeCode())
	select {
	case _, open := <-client.Send:
		assert.False(t, open, "rejected client send channel must be closed")
	default:
		t.Fatal("rejected client send channel must be closed synchronously")
	}
	client.mu.Lock()
	roomCount := len(client.Rooms)
	client.mu.Unlock()
	assert.Zero(t, roomCount)
	h.mu.RLock()
	hubRoomMembers := len(h.Rooms["room-stopped-reject"])
	h.mu.RUnlock()
	assert.Zero(t, hubRoomMembers)
}

func TestClient_WriteQueuedCloseSkipsEmptyFrameWhenControlCloseReserved(t *testing.T) {
	sess := &closeFrameSpySession{recordingSession: &recordingSession{}}
	client := &Client{
		ID:     "reserved-close",
		UserID: "user-reserved",
		Conn:   sess,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		ctx:    t.Context(),
	}
	client.reserveControlFrameClose(websocket.ClosePolicyViolation, "max connections per user reached")

	err := client.writeQueuedClose()
	assert.ErrorIs(t, err, io.EOF)
	assert.Zero(t, sess.closeWriteCount())
}
