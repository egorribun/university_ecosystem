package hub

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/university-ecosystem/ws-hub/pkg/config"
)

const empiricalTicket = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899" // pragma: allowlist secret

func setupEmpiricalHub(t *testing.T, rdb *goredis.Client) *Hub {
	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	cfg := &config.Config{
		SendBufferSize:      256,
		BroadcastBufferSize: 4096,
		BroadcastWorkers:    2,
		ClientMsgRateLimit:  100,
		ClientMsgRateBurst:  200,
		MaxClients:          1000,
	}

	h := mustNewTestHub(t, nil, logger, &mockAuthClient{allowed: true}, cfg, rdb)
	return trackTestHub(h)
}

// TestEmpirical_SingleUseTicket_ConcurrentRace verifies atomic GETDEL behavior under high concurrency.
// When 50 goroutines race for the exact same ticket, EXACTLY 1 succeeds and 49 are rejected.
func TestEmpirical_SingleUseTicket_ConcurrentRace(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { assert.NoError(t, rdb.Close()) })
	ctx := context.Background()

	// Seed ticket in Redis
	ticketKey := wsTicketKeyPrefix + empiricalTicket
	require.NoError(t, rdb.Set(ctx, ticketKey, "user-race-77:"+validSessionJTI+":9999999999", 15*time.Second).Err())

	h := setupEmpiricalHub(t, rdb)

	const numWorkers = 50
	var successCount atomic.Int32
	var failCount atomic.Int32

	var wg sync.WaitGroup
	startBarrier := make(chan struct{})

	for i := 0; i < numWorkers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-startBarrier

			identity, err := h.validateUpgradeTicketIdentity(context.Background(), empiricalTicket)
			if err == nil {
				if identity.UserID == "user-race-77" && identity.TenantID == "" {
					successCount.Add(1)
				}
			} else {
				failCount.Add(1)
			}
		}()
	}

	// Release all workers simultaneously
	close(startBarrier)
	wg.Wait()

	assert.Equal(t, int32(1), successCount.Load(), "Expected exactly 1 successful ticket validation")
	assert.Equal(t, int32(49), failCount.Load(), "Expected exactly 49 failed validations (already consumed)")

	// Verify key no longer exists in Redis
	exists, err := rdb.Exists(ctx, ticketKey).Result()
	require.NoError(t, err)
	assert.Equal(t, int64(0), exists, "Ticket key must be deleted from Redis after single use")
}

// TestEmpirical_SingleUseTicket_ValidationRules tests format, length, charset, and expired tickets.
func TestEmpirical_SingleUseTicket_ValidationRules(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { assert.NoError(t, rdb.Close()) })

	h := setupEmpiricalHub(t, rdb)
	ctx := context.Background()

	t.Run("invalid length", func(t *testing.T) {
		_, err := h.validateUpgradeTicketIdentity(ctx, "short_ticket")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid ticket length")
	})

	t.Run("invalid charset (uppercase)", func(t *testing.T) {
		upperTicket := "AABBCCDDEEFF00112233445566778899AABBCCDDEEFF00112233445566778899" // pragma: allowlist secret
		_, err := h.validateUpgradeTicketIdentity(ctx, upperTicket)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid ticket charset")
	})

	t.Run("invalid charset (special chars)", func(t *testing.T) {
		specTicket := "aabbccddeeff00112233445566778899aabbccddeeff001122334455667788!!"
		_, err := h.validateUpgradeTicketIdentity(ctx, specTicket)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid ticket charset")
	})

	t.Run("missing in redis / expired", func(t *testing.T) {
		_, err := h.validateUpgradeTicketIdentity(ctx, empiricalTicket)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "ticket not found or already used")
	})

	t.Run("malformed payload in redis (missing colon)", func(t *testing.T) {
		malformedTicket := "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff" // pragma: allowlist secret
		require.NoError(t, rdb.Set(ctx, wsTicketKeyPrefix+malformedTicket, "useronly_nocolon", 15*time.Second).Err())

		_, err := h.validateUpgradeTicketIdentity(ctx, malformedTicket)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "malformed ticket payload")
	})
}

// TestEmpirical_RateLimitingEnforcement verifies rate limiting for WebSocket upgrades under high request rates.
func TestEmpirical_RateLimitingEnforcement(t *testing.T) {
	h := setupEmpiricalHub(t, nil)
	cfg := &config.Config{MaxClients: 1000}

	const targetIP = "192.168.1.100"
	testTicket := empiricalTicket

	// Flood upgrade limiter for target IP
	for i := 0; i <= config.DefaultWSUpgradeRatePerMinute; i++ {
		h.UpgradeLimiter.Allow(targetIP)
	}

	t.Run("WebSocket rate limit hit (429)", func(t *testing.T) {
		req := httptest.NewRequest("GET", "/ws?ticket="+testTicket, nil)
		req.RemoteAddr = targetIP + ":54321"
		rec := httptest.NewRecorder()

		h.HandleWebSocket(rec, req, cfg)
		assert.Equal(t, http.StatusTooManyRequests, rec.Code)
		assert.Contains(t, rec.Body.String(), "Too Many Requests")
	})

}

// TestEmpirical_MessageDispatch verifies that a room broadcast reaches every client in the room.
func TestEmpirical_MessageDispatch(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { assert.NoError(t, rdb.Close()) })

	h := setupEmpiricalHub(t, rdb)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go h.Run(ctx)

	// Create simulated client contexts
	firstCtx, firstCancel := context.WithCancel(ctx)
	defer firstCancel()

	secondCtx, secondCancel := context.WithCancel(ctx)
	defer secondCancel()

	firstSend := make(chan []byte, 10)
	secondSend := make(chan []byte, 10)

	first := &Client{
		ID:       "client-1",
		UserID:   "user-1",
		Identity: &ClientIdentity{TenantID: "tenant-1"},
		Send:     firstSend,
		Hub:      h,
		Rooms:    make(map[string]bool),
		ctx:      firstCtx,
		cancel:   firstCancel,
	}

	second := &Client{
		ID:       "client-2",
		UserID:   "user-2",
		Identity: &ClientIdentity{TenantID: "tenant-1"},
		Send:     secondSend,
		Hub:      h,
		Rooms:    make(map[string]bool),
		ctx:      secondCtx,
		cancel:   secondCancel,
	}

	// Register both clients
	h.Register <- first
	h.Register <- second

	// Wait for registration
	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.Clients) == 2
	}, 1*time.Second, 10*time.Millisecond)

	// Join room "room-empirical"
	first.JoinRoom("room-empirical")
	second.JoinRoom("room-empirical")

	require.Eventually(t, func() bool {
		h.mu.RLock()
		defer h.mu.RUnlock()
		return len(h.Rooms["room-empirical"]) == 2
	}, 1*time.Second, 10*time.Millisecond)

	// Broadcast message to room
	payloadRaw := json.RawMessage(`"room test message"`)
	msg := &Message{
		Type:    "chat",
		Room:    "room-empirical",
		Payload: payloadRaw,
	}
	h.Broadcast <- msg

	// Verify both clients received the message
	select {
	case receivedBytes := <-firstSend:
		var receivedMsg Message
		require.NoError(t, json.Unmarshal(receivedBytes, &receivedMsg))
		assert.Equal(t, "room-empirical", receivedMsg.Room)
	case <-time.After(1 * time.Second):
		t.Fatal("first client did not receive broadcast message")
	}

	select {
	case receivedBytes := <-secondSend:
		var receivedMsg Message
		require.NoError(t, json.Unmarshal(receivedBytes, &receivedMsg))
		assert.Equal(t, "room-empirical", receivedMsg.Room)
	case <-time.After(1 * time.Second):
		t.Fatal("second client did not receive broadcast message")
	}
}
