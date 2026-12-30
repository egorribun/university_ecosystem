// JWKS refresh and NATS subscription contracts.
package hub

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lestrrat-go/httprc/v3"
	"github.com/lestrrat-go/jwx/v3/jwk"
	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestSetupJWKS_Scenarios covers empty, re-registration (cancelling old context), and invalid URL scenarios.
func TestSetupJWKS_Scenarios(t *testing.T) {
	h := setupTestHub()
	t.Cleanup(h.Stop)
	ctx := context.Background()

	t.Run("empty URL returns nil", func(t *testing.T) {
		err := h.SetupJWKS(ctx, "")
		assert.NoError(t, err)
	})

	t.Run("re-registration cancels old context", func(t *testing.T) {
		oldNewCache := newJWKSCacheFunc
		oldShutdown := shutdownJWKSCacheFunc
		t.Cleanup(func() {
			newJWKSCacheFunc = oldNewCache
			shutdownJWKSCacheFunc = oldShutdown
		})

		var createdCtxs []context.Context
		var createdCaches []*jwk.Cache
		var shutdownCaches []*jwk.Cache
		newJWKSCacheFunc = func(cacheCtx context.Context, client *httprc.Client) (*jwk.Cache, error) {
			cache, err := oldNewCache(cacheCtx, client)
			if err == nil {
				createdCtxs = append(createdCtxs, cacheCtx)
				createdCaches = append(createdCaches, cache)
			}
			return cache, err
		}
		shutdownJWKSCacheFunc = func(shutdownCtx context.Context, cache *jwk.Cache) error {
			shutdownCaches = append(shutdownCaches, cache)
			return oldShutdown(shutdownCtx, cache)
		}

		err := h.SetupJWKS(ctx, "http://127.0.0.1:9999/first")
		require.NoError(t, err)
		require.Len(t, createdCtxs, 1)
		require.Len(t, createdCaches, 1)
		assert.NoError(t, createdCtxs[0].Err())

		err = h.SetupJWKS(ctx, "http://127.0.0.1:9999/second")
		require.NoError(t, err)
		require.Len(t, createdCtxs, 2)
		assert.ErrorIs(t, createdCtxs[0].Err(), context.Canceled)
		assert.NoError(t, createdCtxs[1].Err())
		require.Len(t, shutdownCaches, 1)
		assert.Same(t, createdCaches[0], shutdownCaches[0])
	})

	t.Run("register invalid URL", func(t *testing.T) {
		// v3 validates the trusted JWKS URL at registration and rejects malformed input.
		err := h.SetupJWKS(ctx, "::invalid-url-scheme::")
		assert.Error(t, err)
	})
}

func TestSafeJetStreamAckNak_HandlesNilAndCoreMessages(t *testing.T) {
	assert.NotPanics(t, func() {
		safeAck(nil)
		safeNakWithDelay(nil, time.Second)
	})

	coreMessage := &nats.Msg{Subject: "chat.room-1", Data: []byte(`{}`)}
	assert.NotPanics(t, func() {
		safeAck(coreMessage)
		safeNakWithDelay(coreMessage, time.Millisecond)
	})
}

// TestBroadcastMessage_ClientEvictOnShutdown covers the case when the Hub is shut down while evicting a client on full buffer.
func TestBroadcastMessage_ClientEvictOnShutdown(t *testing.T) {
	h := setupTestHub()
	enableSecureReplayForTest(h)

	// Shut down the hub immediately
	h.ctx, h.ctxCancel = context.WithCancel(context.Background())
	h.ctxCancel() // hub context is done!

	c := &Client{
		ID:     "evicted-client",
		UserID: "user-1",
		Rooms:  make(map[string]bool),
		Hub:    h,
		ctx:    context.Background(),
		Send:   make(chan []byte, 1), // buffer size 1
	}

	// Register client in h.Clients and room-1 for sequenced room broadcast
	h.mu.Lock()
	h.Clients[c.ID] = c
	h.Rooms["room-1"] = map[*Client]bool{c: true}
	h.mu.Unlock()
	c.mu.Lock()
	c.Rooms["room-1"] = true
	c.mu.Unlock()

	// Fill client's buffer
	c.Send <- []byte("initial")

	// Trigger sequenced room broadcast which will try to send but fail because client Send buffer is full
	msg := &Message{
		Type:                  "new_message",
		Room:                  "room-1",
		Payload:               json.RawMessage([]byte(`"hello world"`)),
		MessageReplayMetadata: &MessageReplayMetadata{Seq: 1, Stream: h.streamChat},
	}

	var closed int32

	h.broadcastMessage(context.Background(), msg)

	// First drain the initial message to allow another read or check closed status
	select {
	case m := <-c.Send:
		assert.Equal(t, "initial", string(m))
	case <-time.After(5 * time.Second):
		t.Fatal("Timeout waiting for initial message")
	}

	// Now verify c.Send channel is closed
	select {
	case _, ok := <-c.Send:
		if !ok {
			atomic.StoreInt32(&closed, 1)
		}
	case <-time.After(5 * time.Second):
		// timeout, channel not closed
	}

	assert.Equal(t, int32(1), atomic.LoadInt32(&closed), "c.Send should have been closed directly on hub shutdown")
}
