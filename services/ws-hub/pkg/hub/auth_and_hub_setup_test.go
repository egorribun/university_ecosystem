// Internal-auth and hub construction failure contracts.
package hub

import (
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	lru "github.com/hashicorp/golang-lru/v2"
	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/require"
)

func TestNewInternalAPIAuthClient_ReturnsCacheConstructionFailure(t *testing.T) {
	old := newAuthLRUFunc
	t.Cleanup(func() { newAuthLRUFunc = old })
	newAuthLRUFunc = func(int, func(string, cacheEntry)) (*lru.Cache[string, cacheEntry], error) {
		return nil, errors.New("synthetic auth cache failure")
	}

	client, err := NewInternalAPIAuthClientWithToken("http://auth.test", "", nil)
	require.Nil(t, client)
	require.EqualError(t, err, "failed to initialize LRU cache: synthetic auth cache failure")
}

func TestNewHub_ReturnsDedupCacheConstructionFailure(t *testing.T) {
	old := newDedupLRUFunc
	t.Cleanup(func() { newDedupLRUFunc = old })
	newDedupLRUFunc = func(int) (*lru.Cache[string, time.Time], error) {
		return nil, errors.New("synthetic dedup cache failure")
	}

	h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, nil)
	require.Nil(t, h)
	require.EqualError(t, err, "failed to initialize dedup LRU cache: synthetic dedup cache failure")
}

func TestNewHub_RejectsMultipleRevocationRedisClients(t *testing.T) {
	h, err := NewHub(
		nil,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
		nil,
		nil,
		nil,
		nil,
		nil,
	)
	require.Nil(t, h)
	require.EqualError(t, err, "ws-hub: at most one revocation Redis client may be configured")
}

func TestDefaultNATSUnsubscribeAdapterDelegates(t *testing.T) {
	err := unsubscribePullFunc(&nats.Subscription{})

	require.Error(t, err)
}
