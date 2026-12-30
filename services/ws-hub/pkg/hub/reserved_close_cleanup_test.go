package hub

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/time/rate"
)

type closeTrackingSession struct {
	Session
	closeWrites atomic.Int32
	closeCode   atomic.Int32
	closeCalls  atomic.Int32
}

func (s *closeTrackingSession) WriteMessage(messageType int, data []byte) error {
	if messageType == websocket.CloseMessage {
		s.closeWrites.Add(1)
		if len(data) >= 2 {
			s.closeCode.Store(int32(binary.BigEndian.Uint16(data[:2])))
		}
	}
	return s.Session.WriteMessage(messageType, data)
}

func (s *closeTrackingSession) Close() error {
	s.closeCalls.Add(1)
	return s.Session.Close()
}

func TestStoppedEvictionReadCleanupClosesReservedTransportBeforeShutdownFanout(t *testing.T) {
	h, _ := newHeartbeatHub()
	var tracked *closeTrackingSession
	client, conn, _ := startClientWithBeforePumps(t, h, 8, false, func(client *Client, _ <-chan struct{}) {
		tracked = &closeTrackingSession{Session: client.Conn}
		client.Conn = tracked
	})

	if tracked == nil {
		t.Fatal("the close tracking session was not installed before pumps started")
		return
	}

	h.stopped.Store(true)
	h.scheduleClientEviction(client)
	require.ErrorIs(t, client.ctx.Err(), context.Canceled, "stopped eviction should cancel the client work")

	// The peer close drives ReadPump cleanup. Cleanup unregisters the client
	// before closeActiveClients can include it in its client snapshot.
	_ = conn.Close()
	require.Eventually(t, func() bool {
		h.mu.RLock()
		_, registered := h.Clients[client.ID]
		h.mu.RUnlock()
		return !registered && tracked.closeCalls.Load() == 1
	}, 2*time.Second, 10*time.Millisecond, "read cleanup must fulfill and close the reserved transport")
	require.EqualValues(t, 1, tracked.closeWrites.Load(), "cleanup must attempt the reserved control frame")
	require.EqualValues(t, websocket.CloseGoingAway, tracked.closeCode.Load())

	// Keep one unrelated client in the shutdown snapshot to prove the fanout
	// worker drains after the already-unregistered client is handled.
	drainSession := &recordingSession{}
	drainClosed := &closeNotifyingSession{recordingSession: drainSession, closed: make(chan struct{})}
	drainCtx, cancelDrain := context.WithCancel(context.Background())
	drainClient := &Client{
		ID:     "drain-client",
		UserID: "drain-user",
		Conn:   drainClosed,
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 1),
		Hub:    h,
		ctx:    drainCtx,
		cancel: cancelDrain,
	}
	h.mu.Lock()
	h.Clients[drainClient.ID] = drainClient
	h.mu.Unlock()

	h.closeActiveClients(context.Background())
	select {
	case <-drainClosed.closed:
	default:
		t.Fatal("shutdown returned before its control-close worker drained")
	}
	require.Len(t, drainSession.writes, 1)
	require.Equal(t, websocket.CloseMessage, drainSession.writes[0].messageType)
	require.EqualValues(t, 1, tracked.closeCalls.Load(), "the omitted client must not be left open or closed twice")
	h.mu.RLock()
	require.Empty(t, h.Clients)
	h.mu.RUnlock()
}

func reservedCloseState(c *Client) (bool, int) {
	c.transportCloseStateMu.Lock()
	defer c.transportCloseStateMu.Unlock()
	return c.controlCloseRequested, c.controlCloseCode
}

func TestCancelJoinedReplayForRetry_Reserves1013WithoutRevokingSession(t *testing.T) {
	h := setupTestHub()
	tracked := &closeTrackingSession{Session: &revocationTestSession{}}
	ctx, cancel := context.WithCancel(context.Background())

	var (
		reservedBeforeCancel bool
		codeBeforeCancel     int
		client               *Client
	)
	client = &Client{
		ID:               "retry-client",
		UserID:           "user-1",
		SessionJTI:       uuid.NewString(),
		SessionExpiresAt: time.Now().Add(time.Hour),
		Conn:             tracked,
		Rooms:            make(map[string]bool),
		Send:             make(chan []byte, 1),
		Hub:              h,
		ctx:              ctx,
		cancel: func() {
			reservedBeforeCancel, codeBeforeCancel = reservedCloseState(client)
			cancel()
		},
	}
	client.JoinRoom("room-1")

	require.True(t, client.cancelJoinedReplayForRetry("room-1"))
	require.ErrorIs(t, client.ctx.Err(), context.Canceled)
	assert.True(t, reservedBeforeCancel, "retry cancellation must reserve the close code before canceling ctx")
	assert.Equal(t, websocket.CloseTryAgainLater, codeBeforeCancel)

	frame := []byte(`{"type":"chat","room":"room-1","payload":{}}`)
	err := client.writeQueuedMessage(frame, true)
	assert.ErrorIs(t, err, errConnectionClosed)
	assert.False(t, client.sessionRevoked.Load(), "retry cancellation must not mark an active session revoked")

	pumpDone := make(chan struct{})
	go func() {
		defer close(pumpDone)
		client.WritePump()
	}()
	select {
	case <-pumpDone:
	case <-time.After(2 * time.Second):
		t.Fatal("WritePump did not exit after retry cancellation")
	}

	reserved, code := reservedCloseState(client)
	assert.True(t, reserved)
	assert.Equal(t, websocket.CloseTryAgainLater, code)
	assert.EqualValues(t, 1, tracked.closeCalls.Load())
	assert.EqualValues(t, 1, tracked.closeWrites.Load())
	assert.EqualValues(t, websocket.CloseTryAgainLater, tracked.closeCode.Load())
	assert.False(t, client.sessionRevoked.Load())
}

func TestNonRevocationDisconnects_Reserve1013(t *testing.T) {
	newClient := func(id string) (*Hub, *Client, *closeTrackingSession) {
		h := setupTestHub()
		tracked := &closeTrackingSession{Session: &revocationTestSession{}}
		ctx, cancel := context.WithCancel(context.Background())
		client := &Client{
			ID:               id,
			UserID:           "user-1",
			SessionJTI:       uuid.NewString(),
			SessionExpiresAt: time.Now().Add(time.Hour),
			Conn:             tracked,
			Rooms:            make(map[string]bool),
			Send:             make(chan []byte, 1),
			Hub:              h,
			ctx:              ctx,
			cancel:           cancel,
		}
		return h, client, tracked
	}

	assertReservedRetryClose := func(t *testing.T, client *Client, tracked *closeTrackingSession) {
		t.Helper()
		assert.ErrorIs(t, client.ctx.Err(), context.Canceled)
		reserved, code := reservedCloseState(client)
		assert.True(t, reserved, "disconnect must reserve a close control frame")
		assert.Equal(t, websocket.CloseTryAgainLater, code)
		assert.EqualValues(t, 1, tracked.closeCalls.Load())
		assert.EqualValues(t, 1, tracked.closeWrites.Load())
		assert.EqualValues(t, websocket.CloseTryAgainLater, tracked.closeCode.Load())
		assert.False(t, client.sessionRevoked.Load(), "non-revocation disconnect must not mark the session revoked")
	}

	t.Run("sendReplayJoinError with full send buffer", func(t *testing.T) {
		_, client, tracked := newClient("replay-join-error-client")
		client.Send <- []byte(`{"type":"pending"}`)

		client.sendReplayJoinError("room-1", "invalid_resume_token", "resume token is invalid or expired")

		assertReservedRetryClose(t, client, tracked)
	})

	t.Run("failReplayConnection", func(t *testing.T) {
		h, client, tracked := newClient("replay-fail-client")
		h.Unregister = make(chan *Client, 1)

		client.failReplayConnection()

		assertReservedRetryClose(t, client, tracked)
	})

	t.Run("rejectRateLimitedMessage with full send buffer", func(t *testing.T) {
		h, client, tracked := newClient("rate-limit-client")
		h.msgLimiters.Store(client.ID, rate.NewLimiter(0, 0))
		client.Send <- []byte(`{"type":"pending"}`)

		require.True(t, client.rejectRateLimitedMessage())

		assertReservedRetryClose(t, client, tracked)
	})
}

func TestRecheckIdleSession(t *testing.T) {
	newClient := func(id string) (*Hub, *Client, *closeTrackingSession, context.CancelFunc) {
		h := setupTestHub()
		h.Unregister = make(chan *Client, 1)
		tracked := &closeTrackingSession{Session: &revocationTestSession{}}
		ctx, cancel := context.WithCancel(context.Background())
		client := &Client{
			ID:               id,
			UserID:           "user-1",
			SessionJTI:       uuid.NewString(),
			SessionExpiresAt: time.Now().Add(time.Hour),
			Conn:             tracked,
			Rooms:            make(map[string]bool),
			Send:             make(chan []byte, 1),
			Hub:              h,
			ctx:              ctx,
			cancel:           cancel,
		}
		return h, client, tracked, cancel
	}

	t.Run("canceled context returns false without revoking", func(t *testing.T) {
		h, client, tracked, cancel := newClient("idle-canceled-client")
		h.sessionRevocationCheck = func(context.Context, string) error {
			t.Fatal("revocation check must not run for a canceled context")
			return nil
		}
		cancel()

		assert.False(t, client.recheckIdleSession())
		assert.False(t, client.sessionRevoked.Load())
		assert.EqualValues(t, 0, tracked.closeCalls.Load())
	})

	t.Run("active valid session returns true", func(t *testing.T) {
		h, client, tracked, cancel := newClient("idle-valid-client")
		defer cancel()
		h.sessionRevocationCheck = func(context.Context, string) error {
			return nil
		}

		assert.True(t, client.recheckIdleSession())
		assert.False(t, client.sessionRevoked.Load())
		assert.EqualValues(t, 0, tracked.closeCalls.Load())
	})

	t.Run("active revoked session revokes and returns false", func(t *testing.T) {
		h, client, tracked, cancel := newClient("idle-revoked-client")
		defer cancel()
		h.sessionRevocationCheck = func(context.Context, string) error {
			return errSessionRevoked
		}

		assert.False(t, client.recheckIdleSession())
		assert.True(t, client.sessionRevoked.Load())
		assert.EqualValues(t, 1, tracked.closeCalls.Load())
		assert.EqualValues(t, sessionRevocationCloseCode, tracked.closeCode.Load())
	})
}

func TestCloseTransport_PlainCloseLogsError(t *testing.T) {
	var logs bytes.Buffer
	h := setupTestHub()
	h.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
	client := &Client{
		ID:   "plain-close-error",
		Hub:  h,
		Conn: &recordingSession{closeErr: errors.New("close failed")},
		Send: make(chan []byte, 1),
		ctx:  context.Background(),
	}

	client.closeTransport("Failed to close plain session")

	assert.Contains(t, logs.String(), "Failed to close plain session")

	logs.Reset()
	nilConnClient := &Client{
		ID:   "plain-close-nil-conn",
		Hub:  h,
		Send: make(chan []byte, 1),
		ctx:  context.Background(),
	}
	assert.NotPanics(t, func() {
		nilConnClient.closeTransport("Failed to close test connection")
	})
	assert.Empty(t, logs.String())
}

// The in-flight sessionRevoked flag is set in session_revocation.go, which is outside this change.
func TestNonRevocationCancelDuringSessionCheckSkipsRevokeSession(t *testing.T) {
	newClient := func(id string, frames ...[]byte) (*Hub, *Client, *closeTrackingSession, context.CancelFunc) {
		h := setupTestHub()
		h.Unregister = make(chan *Client, 1)
		tracked := &closeTrackingSession{Session: &revocationTestSession{frames: frames}}
		ctx, cancel := context.WithCancel(context.Background())
		client := &Client{
			ID:               id,
			UserID:           "user-1",
			SessionJTI:       uuid.NewString(),
			SessionExpiresAt: time.Now().Add(time.Hour),
			Conn:             tracked,
			Rooms:            make(map[string]bool),
			Send:             make(chan []byte, 1),
			Hub:              h,
			ctx:              ctx,
			cancel:           cancel,
		}
		return h, client, tracked, cancel
	}

	leaveFrame := []byte(`{"type":"leave","room":"room-1"}`)

	t.Run("recheckIdleSession", func(t *testing.T) {
		h, client, tracked, cancel := newClient("idle-cancel-during-check")
		defer cancel()
		h.sessionRevocationCheck = func(context.Context, string) error {
			cancel()
			return context.Canceled
		}

		ok := client.recheckIdleSession()
		assert.False(t, ok)
		assert.Zero(t, tracked.closeCalls.Load(), "concurrent cancel must not escalate to RevokeSession")
	})

	t.Run("tryWriteQueuedMessage", func(t *testing.T) {
		h, client, tracked, cancel := newClient("write-cancel-during-check")
		defer cancel()
		h.sessionRevocationCheck = func(context.Context, string) error {
			cancel()
			return context.Canceled
		}

		err := client.writeQueuedMessage([]byte(`{"type":"chat","room":"room-1","payload":{}}`), true)
		assert.ErrorIs(t, err, errConnectionClosed)
		assert.NotErrorIs(t, err, errSessionInactive)
		assert.Zero(t, tracked.closeCalls.Load())
	})

	t.Run("processNextMessage pre-canceled", func(t *testing.T) {
		h, client, tracked, cancel := newClient("read-pre-canceled", leaveFrame)
		h.sessionRevocationCheck = func(context.Context, string) error {
			t.Fatal("revocation check must not run for a canceled context")
			return nil
		}
		cancel()

		cont := client.processNextMessage(context.Background())
		assert.False(t, cont)
		assert.Zero(t, tracked.closeCalls.Load())
		assert.False(t, client.sessionRevoked.Load())
	})

	t.Run("processNextMessage canceled during check", func(t *testing.T) {
		h, client, tracked, cancel := newClient("read-cancel-during-check", leaveFrame)
		defer cancel()
		h.sessionRevocationCheck = func(context.Context, string) error {
			cancel()
			return context.Canceled
		}

		cont := client.processNextMessage(context.Background())
		assert.False(t, cont)
		assert.Zero(t, tracked.closeCalls.Load(), "concurrent cancel must not escalate to RevokeSession")
	})
}
