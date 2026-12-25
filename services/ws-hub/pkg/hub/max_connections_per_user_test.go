package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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
