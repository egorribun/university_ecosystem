package hub

import (
	"context"
	"errors"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/google/uuid"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A revocation Redis that restarts must not need a ws-hub restart: go-redis
// reconnects the Pub/Sub connection and resubscribes to the channel on its own.
// Notices published while the connection was down are never replayed, which is
// why every action and delivery still checks the durable tombstone. The server
// is in memory behind a dial switch, so no real port is opened or raced for.
func TestSessionRevocationListenerResubscribesAfterRedisRestart(t *testing.T) {
	server := miniredis.NewMiniRedis()
	t.Cleanup(server.Close)
	var down atomic.Bool
	redisClient := goredis.NewClient(&goredis.Options{
		Addr: "127.0.0.1:6379",
		Dialer: func(context.Context, string, string) (net.Conn, error) {
			if down.Load() {
				return nil, errors.New("dial tcp 127.0.0.1:6379: connect: connection refused")
			}
			return server.Dial()
		},
	})
	t.Cleanup(func() { require.NoError(t, redisClient.Close()) })
	h := trackTestHub(mustNewTestHub(t, nil, newTestLogger(), &mockAuthClient{allowed: true}, nil, nil, redisClient))
	t.Cleanup(h.Stop)
	h.Unregister = make(chan *Client, 2)
	targetJTI := uuid.NewString()
	target, targetSession := newRevocationTestClient(h, "target", "user-1", targetJTI, "websocket")
	h.mu.Lock()
	h.Clients[target.ID] = target
	h.mu.Unlock()
	subscribers := func() int { return server.PubSubNumSub(sessionRevocationsChannel)[sessionRevocationsChannel] }

	require.NoError(t, h.StartSessionRevocationListener(context.Background()))
	require.Equal(t, 1, subscribers())

	down.Store(true)
	server.Close()
	require.Zero(t, subscribers(), "the server restart drops the subscription")
	down.Store(false)

	require.Eventually(t, func() bool { return subscribers() == 1 }, 15*time.Second, 25*time.Millisecond,
		"the listener must resubscribe by itself after the Redis restart")
	assert.False(t, targetSession.wasClosed(), "a reconnect alone must not disconnect a live session")
	assert.False(t, target.sessionRevoked.Load())

	require.Equal(t, 1, server.Publish(sessionRevocationsChannel, targetJTI))
	require.Eventually(t, targetSession.wasClosed, 5*time.Second, 10*time.Millisecond,
		"a revocation published after the reconnect still disconnects the session")
	assert.True(t, target.sessionRevoked.Load())
}
