package hub

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

type testControlData struct {
	Action    string `json:"action"`
	Reason    string `json:"reason"`
	Timestamp uint64 `json:"timestamp"`
	UserID    string `json:"user_id"`
}

func signedControlPayload(t *testing.T, secret string, data testControlData) []byte {
	t.Helper()
	dataBytes, err := json.Marshal(data)
	require.NoError(t, err)

	mac := hmac.New(sha256.New, []byte(secret))
	_, err = mac.Write(dataBytes)
	require.NoError(t, err)
	signature := hex.EncodeToString(mac.Sum(nil))

	full, err := json.Marshal(map[string]any{
		"data":      data,
		"signature": signature,
	})
	require.NoError(t, err)
	return full
}

func TestControlDisconnectLogsOmitAccountID(t *testing.T) {
	var logs strings.Builder
	logger := slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	h := &Hub{Logger: logger, internalSecret: strings.Repeat("a", 32)}
	accountID := "user-with-no-open-sessions"
	data := signedControlPayload(t, h.internalSecret, testControlData{
		Action: "disconnect",
		Reason: "access_revoked",
		UserID: accountID,
	})

	h.handleControlMessageCallback(t.Context(), &nats.Msg{Data: data})

	logged := logs.String()
	assert.Contains(t, logged, "Received valid NATS control event")
	assert.Contains(t, logged, `"action":"disconnect"`)
	assert.Contains(t, logged, "DisconnectUser: no active connections found")
	assert.NotContains(t, logged, accountID)
	assert.NotContains(t, logged, `"user_id"`)
}

func TestHandleControlMessage_ValidSignature_DisconnectsClient(t *testing.T) {
	secret := "control-test-secret-32-bytes-long!!" // pragma: allowlist secret
	logger := slog.New(slog.NewTextHandler(os.Stdout, nil))
	cfg := &config.Config{
		MaxClients:          10,
		BroadcastBufferSize: 10,
		BroadcastWorkers:    1,
		InternalSecret:      secret,
	}
	mockAuth := &mockAuthClient{allowed: true}
	h := trackTestHub(mustNewTestHub(t, nil, logger, mockAuth, cfg, nil))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go h.Run(ctx)

	serverConn, clientConn := newConnPair(t)
	sess := NewWebSocketSession(serverConn)

	clientCtx, clientCancel := context.WithCancel(ctx)
	defer clientCancel()

	c := &Client{
		ID:       "client-101",
		UserID:   "user-101",
		Identity: &ClientIdentity{TenantID: "tenant-1"},
		Conn:     sess,
		Rooms:    make(map[string]bool),
		Send:     make(chan []byte, 10),
		Hub:      h,
		ctx:      clientCtx,
		cancel:   clientCancel,
	}

	h.handleRegister(ctx, c)

	h.mu.RLock()
	_, exists := h.Clients["client-101"]
	h.mu.RUnlock()
	require.True(t, exists, "client should be registered initially")

	payload := signedControlPayload(t, secret, testControlData{
		Action:    "disconnect",
		Reason:    "access_revoked",
		Timestamp: 1700000000000,
		UserID:    "user-101",
	})

	handler := h.handleControlMessage(ctx)
	handler(&nats.Msg{
		Subject: "ws_hub.control",
		Data:    payload,
	})

	// Client socket should receive close frame 4401 with reason "Access Revoked"
	//nolint:errcheck
	_ = clientConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, err := clientConn.ReadMessage()
	require.Error(t, err)

	closeErr, isCloseErr := err.(*websocket.CloseError)
	require.True(t, isCloseErr, "expected *websocket.CloseError, got %T: %v", err, err)
	assert.Equal(t, 4401, closeErr.Code, "close code should be 4401")
	assert.Contains(t, closeErr.Text, "Access Revoked", "close text should indicate Access Revoked")

	// Client should be evicted from Hub.Clients
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		_, ok := h.Clients["client-101"]
		return !ok
	}, 2*time.Second, 20*time.Millisecond, "client should be evicted from Hub.Clients")
}

func TestHandleControlMessage_InvalidSignature_MessageRejected(t *testing.T) {
	secret := "correct-internal-secret" // pragma: allowlist secret
	logger := slog.New(slog.NewTextHandler(os.Stdout, nil))
	cfg := &config.Config{
		MaxClients:          10,
		BroadcastBufferSize: 10,
		BroadcastWorkers:    1,
		InternalSecret:      secret,
	}
	h := trackTestHub(mustNewTestHub(t, nil, logger, &mockAuthClient{allowed: true}, cfg, nil))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go h.Run(ctx)

	serverConn, clientConn := newConnPair(t)
	sess := NewWebSocketSession(serverConn)

	clientCtx, clientCancel := context.WithCancel(ctx)
	defer clientCancel()

	c := &Client{
		ID:     "client-202",
		UserID: "user-202",
		Conn:   sess,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 10),
		Hub:    h,
		ctx:    clientCtx,
		cancel: clientCancel,
	}

	h.handleRegister(ctx, c)

	payload := signedControlPayload(t, "WRONG-SECRET", testControlData{
		Action:    "disconnect",
		Reason:    "access_revoked",
		Timestamp: 1700000000000,
		UserID:    "user-202",
	})

	handler := h.handleControlMessage(ctx)
	handler(&nats.Msg{
		Subject: "ws_hub.control",
		Data:    payload,
	})

	// Verify client connection remains active in Hub.Clients
	h.mu.RLock()
	_, exists := h.Clients["client-202"]
	h.mu.RUnlock()
	assert.True(t, exists, "client with bad signature should NOT be evicted")

	// Connection socket remains open
	err := serverConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"ping"}`))
	assert.NoError(t, err)

	//nolint:errcheck
	_ = clientConn.SetReadDeadline(time.Now().Add(1 * time.Second))
	msgType, data, err := clientConn.ReadMessage()
	assert.NoError(t, err)
	assert.Equal(t, websocket.TextMessage, msgType)
	assert.Equal(t, `{"type":"ping"}`, string(data))
}

func TestHandleControlMessage_MalformedJSON_NoPanic(t *testing.T) {
	secret := "control-test-secret" // pragma: allowlist secret
	logger := slog.New(slog.NewTextHandler(os.Stdout, nil))
	cfg := &config.Config{
		InternalSecret: secret,
	}
	h := trackTestHub(mustNewTestHub(t, nil, logger, &mockAuthClient{allowed: true}, cfg, nil))

	ctx := context.Background()
	handler := h.handleControlMessage(ctx)

	// Should not panic on garbage bytes
	assert.NotPanics(t, func() {
		handler(&nats.Msg{
			Subject: "ws_hub.control",
			Data:    []byte("invalid json data string"),
		})
	})

	// Should not panic on bad hex signature
	badHexPayload, err := json.Marshal(map[string]any{
		"data": testControlData{
			Action:    "disconnect",
			Reason:    "access_revoked",
			Timestamp: 1700000000000,
			UserID:    "user-300",
		},
		"signature": "NOT-HEX-GGGG",
	})
	require.NoError(t, err)
	assert.NotPanics(t, func() {
		handler(&nats.Msg{
			Subject: "ws_hub.control",
			Data:    badHexPayload,
		})
	})
}

func TestHandleControlMessage_GuardsAndActionFallbacks(t *testing.T) {
	secret := "control-guards-secret-32-bytes-long!!" // pragma: allowlist secret
	logger := slog.New(slog.NewTextHandler(os.Stdout, nil))
	cfg := &config.Config{InternalSecret: secret}

	newGuardHub := func(t *testing.T, auth RoomAuthClient, hubCfg *config.Config, id, userID string) (*Hub, *Client, *bytes.Buffer) {
		t.Helper()
		var logBuf bytes.Buffer
		hubLogger := slog.New(slog.NewTextHandler(&logBuf, nil))
		h := trackTestHub(mustNewTestHub(t, nil, hubLogger, auth, hubCfg, nil))
		activeBefore := testutil.ToFloat64(ActiveConnections)
		t.Cleanup(func() { ActiveConnections.Set(activeBefore) })
		clientCtx, cancelClient := context.WithCancel(context.Background())
		t.Cleanup(cancelClient)
		client := &Client{
			ID:     id,
			UserID: userID,
			Hub:    h,
			Rooms:  make(map[string]bool),
			Send:   make(chan []byte, 1),
			Conn:   &recordingSession{},
			ctx:    clientCtx,
			cancel: cancelClient,
		}
		h.handleRegister(context.Background(), client)
		t.Cleanup(func() { h.handleUnregister(context.Background(), client) })
		return h, client, &logBuf
	}

	t.Run("canceled context drops callback before parsing", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		h := trackTestHub(mustNewTestHub(t, nil, logger, nil, cfg, nil))

		assert.NotPanics(t, func() {
			h.handleControlMessage(ctx)(&nats.Msg{Data: []byte("not-json")})
		})
	})

	t.Run("empty internal secret fails closed", func(t *testing.T) {
		auth := &recordingAuthClient{}
		h, client, logBuf := newGuardHub(t, auth, &config.Config{}, "client-empty-secret", "user-empty-secret")
		payload := signedControlPayload(t, secret, testControlData{
			Action:    "disconnect",
			Timestamp: 1700000000000,
			UserID:    "user-empty-secret",
		})
		revokedBefore := testutil.ToFloat64(SessionsRevokedTotal)

		h.handleControlMessage(context.Background())(&nats.Msg{Data: payload})

		assert.Equal(t, revokedBefore, testutil.ToFloat64(SessionsRevokedTotal))
		assert.Empty(t, auth.calls())
		h.mu.RLock()
		_, connected := h.Clients[client.ID]
		h.mu.RUnlock()
		assert.True(t, connected)
		assert.Contains(t, logBuf.String(), "ws-hub: internalSecret empty, dropping control event")
	})

	t.Run("access revoked reason forces disconnect branch", func(t *testing.T) {
		auth := &recordingAuthClient{}
		h, client, logBuf := newGuardHub(t, auth, cfg, "client-reason-fallback", "user-reason-fallback")
		payload := signedControlPayload(t, secret, testControlData{
			Action:    "refresh",
			Reason:    "access_revoked",
			Timestamp: 1700000000000,
			UserID:    "user-reason-fallback",
		})
		revokedBefore := testutil.ToFloat64(SessionsRevokedTotal)

		h.handleControlMessage(context.Background())(&nats.Msg{Data: payload})

		assert.Equal(t, revokedBefore+1, testutil.ToFloat64(SessionsRevokedTotal))
		assert.Equal(t, [][2]string{{"user-reason-fallback", ""}}, auth.calls())
		h.mu.RLock()
		_, connected := h.Clients[client.ID]
		h.mu.RUnlock()
		assert.False(t, connected)
		logged := logBuf.String()
		assert.Contains(t, logged, "Received valid NATS control event")
		assert.Contains(t, logged, "Disconnecting active user sessions")
		assert.Contains(t, logged, "Access Revoked")
	})

	t.Run("unknown action is ignored after signature validation", func(t *testing.T) {
		auth := &recordingAuthClient{}
		h, client, logBuf := newGuardHub(t, auth, cfg, "client-unknown-action", "user-unknown-action")
		payload := signedControlPayload(t, secret, testControlData{
			Action:    "rotate_keys",
			Reason:    "operator_request",
			Timestamp: 1700000000000,
			UserID:    "user-unknown-action",
		})
		revokedBefore := testutil.ToFloat64(SessionsRevokedTotal)

		h.handleControlMessage(context.Background())(&nats.Msg{Data: payload})

		assert.Equal(t, revokedBefore, testutil.ToFloat64(SessionsRevokedTotal))
		assert.Equal(t, [][2]string{{"user-unknown-action", ""}}, auth.calls())
		h.mu.RLock()
		_, connected := h.Clients[client.ID]
		h.mu.RUnlock()
		assert.True(t, connected)
		logged := logBuf.String()
		assert.Contains(t, logged, "Received valid NATS control event")
		assert.Contains(t, logged, "Unknown control action ignored")
	})
}

func TestDisconnectUser_MultipleSessionsForUser(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(os.Stdout, nil))
	cfg := &config.Config{
		MaxClients:          10,
		BroadcastBufferSize: 10,
		BroadcastWorkers:    1,
	}
	h := trackTestHub(mustNewTestHub(t, nil, logger, &mockAuthClient{allowed: true}, cfg, nil))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go h.Run(ctx)
	// Disconnect falls back to a non-blocking Unregister send while the Hub
	// lifecycle context is nil. Wait until Run has published it so this test
	// exercises session eviction, not goroutine startup scheduling.
	require.Eventually(t, func() bool { return hubLifecycleContext(h) != nil }, time.Second, time.Millisecond)

	srv1, cli1 := newConnPair(t)
	srv2, cli2 := newConnPair(t)

	c1Ctx, cancel1 := context.WithCancel(ctx)
	defer cancel1()
	c2Ctx, cancel2 := context.WithCancel(ctx)
	defer cancel2()

	c1 := &Client{
		ID:     "c-301a",
		UserID: "user-301",
		Conn:   NewWebSocketSession(srv1),
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 10),
		Hub:    h,
		ctx:    c1Ctx,
		cancel: cancel1,
	}
	c2 := &Client{
		ID:     "c-301b",
		UserID: "user-301",
		Conn:   NewWebSocketSession(srv2),
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 10),
		Hub:    h,
		ctx:    c2Ctx,
		cancel: cancel2,
	}

	h.handleRegister(ctx, c1)
	h.handleRegister(ctx, c2)

	h.mu.RLock()
	assert.Len(t, h.Clients, 2)
	h.mu.RUnlock()

	h.DisconnectUser("user-301", 4401, "Access Revoked")

	// Both client sockets should receive close frame 4401
	assert.NoError(t, cli1.SetReadDeadline(time.Now().Add(2*time.Second)))
	_, _, err1 := cli1.ReadMessage()
	require.Error(t, err1)
	closeErr1, ok1 := err1.(*websocket.CloseError)
	require.True(t, ok1)
	assert.Equal(t, 4401, closeErr1.Code)

	assert.NoError(t, cli2.SetReadDeadline(time.Now().Add(2*time.Second)))
	_, _, err2 := cli2.ReadMessage()
	require.Error(t, err2)
	closeErr2, ok2 := err2.(*websocket.CloseError)
	require.True(t, ok2)
	assert.Equal(t, 4401, closeErr2.Code)

	// Both clients should be evicted
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.Clients) == 0
	}, 2*time.Second, 20*time.Millisecond)
}
