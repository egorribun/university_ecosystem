package hub

// Coverage tests (testing session 16) for the Redis L2 paths in the internal-API
// auth client. The existing auth_client_test.go builds every client with a nil
// *redis.Client, so the L2 read-hit / write-back / Invalidate-delete branches in
// CanJoinRoom + Invalidate never executed. miniredis gives a real go-redis L2
// without Docker. Also covers StartEviction (a documented no-op).

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	rdUser  = "11111111-1111-1111-1111-111111111111"
	rdRoom  = "22222222-2222-2222-2222-222222222222"
	rdRoom2 = "33333333-3333-3333-3333-333333333333"
)

func newMiniredisClient(t *testing.T) (*miniredis.Miniredis, *redis.Client) {
	t.Helper()
	mr := miniredis.RunT(t)
	rc := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rc.Close() }) //nolint:errcheck // best-effort cleanup
	return mr, rc
}

func TestStartEviction_NoOpIsSafe(t *testing.T) {
	c := mustNewTestAuthClient(t, "http://localhost", "", nil)
	// StartEviction is a documented no-op because the LRU bounds its own memory.
	// This control asserts only that the compatibility hook remains safe to call.
	require.NotPanics(t, func() { c.StartEviction(context.Background()) })
}

func TestCanJoinRoom_RedisL2Hit(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	require.NoError(t, mr.Set("auth:perms:"+rdUser+":"+rdRoom, "1"))
	mr.SetTTL("auth:perms:"+rdUser+":"+rdRoom, authCacheTTL)

	c := mustNewTestAuthClient(t, "http://unused.invalid", "", rc)
	assert.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom),
		"L2 hit of \"1\" must allow without an HTTP call")

	// L1 must be populated from L2.
	entry, ok := c.cache.Get(rdUser + ":" + rdRoom)
	require.True(t, ok)
	assert.True(t, entry.allowed)
}

func TestCanJoinRoom_SlowPathWritesRedisL2(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK) // backend says allowed
	}))
	defer server.Close()

	c := mustNewTestAuthClient(t, server.URL, "", rc)
	assert.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom))

	// The slow path must write the decision back to L2.
	val, err := mr.Get("auth:perms:" + rdUser + ":" + rdRoom)
	require.NoError(t, err)
	assert.Equal(t, "1", val)
}

func TestInvalidate_SingleRoomDeletesRedisL2(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	key := "auth:perms:" + rdUser + ":" + rdRoom
	require.NoError(t, mr.Set(key, "1"))

	c := mustNewTestAuthClient(t, "http://localhost", "", rc)
	c.Invalidate(rdUser, rdRoom)
	assert.False(t, mr.Exists(key), "single-room invalidation must delete the L2 key")
}

func TestInvalidate_WildcardDeletesAllUserRedisL2(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	k1 := "auth:perms:" + rdUser + ":" + rdRoom
	k2 := "auth:perms:" + rdUser + ":" + rdRoom2
	require.NoError(t, mr.Set(k1, "1"))
	require.NoError(t, mr.Set(k2, "0"))

	c := mustNewTestAuthClient(t, "http://localhost", "", rc)
	c.Invalidate(rdUser, "") // wildcard: SCAN + DEL every auth:perms:<user>:* key

	assert.False(t, mr.Exists(k1))
	assert.False(t, mr.Exists(k2))
}

func TestRefreshRoomAuthorizationBypassesStaleCaches(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	key := "auth:perms:" + rdUser + ":" + rdRoom
	require.NoError(t, mr.Set(key, "1"))
	var requests int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests++
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()

	c := mustNewTestAuthClient(t, server.URL, "", rc)
	c.cache.Add(rdUser+":"+rdRoom, cacheEntry{allowed: true, expiresAt: time.Now().Add(time.Minute)})

	allowed, err := c.RefreshRoomAuthorization(context.Background(), rdUser, rdRoom)

	require.NoError(t, err)
	assert.False(t, allowed, "refresh must use the current backend authorization")
	assert.Equal(t, 1, requests, "refresh must bypass both cached allow entries")
	assert.False(t, mr.Exists(key), "fresh authorization must not leave the stale L2 entry")
}

func TestRefreshRoomAuthorizationRejectsInvalidIdentifiers(t *testing.T) {
	backendRequests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		backendRequests++
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	client := mustNewTestAuthClient(t, server.URL, "", nil)
	for _, testCase := range []struct {
		name   string
		userID string
		roomID string
	}{
		{name: "invalid user id", userID: "not-a-uuid", roomID: rdRoom},
		{name: "invalid room id", userID: rdUser, roomID: "not-a-uuid"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			allowed, err := client.RefreshRoomAuthorization(
				context.Background(), testCase.userID, testCase.roomID,
			)

			assert.Error(t, err)
			assert.False(t, allowed)
		})
	}
	assert.Zero(t, backendRequests, "invalid identifiers must be rejected before contacting the backend")
}

func TestRefreshRoomAuthorizationDoesNotConfirmFailedRedisInvalidation(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	require.NoError(t, mr.Set("auth:perms:"+rdUser+":"+rdRoom, "1"))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("backend must not be queried until stale Redis permission is deleted")
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()

	c := mustNewTestAuthClient(t, server.URL, "", rc)
	mr.Close()

	allowed, err := c.RefreshRoomAuthorization(context.Background(), rdUser, rdRoom)

	assert.Error(t, err, "failed L2 invalidation must leave the revocation unconfirmed")
	assert.False(t, allowed)
}

func assertRoomAuthorizationNotCached(
	t *testing.T,
	mr *miniredis.Miniredis,
	c *InternalAPIAuthClient,
	userID, roomID string,
) {
	t.Helper()
	_, ok := c.cache.Get(userID + ":" + roomID)
	assert.False(t, ok, "failed authorization must not populate L1")
	assert.False(t, mr.Exists("auth:perms:"+userID+":"+roomID), "failed authorization must not populate Redis")
}

func TestCanJoinRoom_TransportFailureDoesNotCacheAndRecovers(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	var backendRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		backendRequests.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	previous := authHTTPDoFunc
	t.Cleanup(func() { authHTTPDoFunc = previous })
	var attempts atomic.Int32
	authHTTPDoFunc = func(client *http.Client, req *http.Request) (*http.Response, error) {
		if attempts.Add(1) <= int32(1+len(defaultAuthBackendRetryDelays)) {
			return nil, errors.New("temporary transport failure")
		}
		return client.Do(req)
	}

	c := mustNewTestAuthClient(t, server.URL, "", rc)
	c.retryWait = noAuthRetryWait
	assert.False(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom), "every attempt of one lookup fails")
	assertRoomAuthorizationNotCached(t, mr, c, rdUser, rdRoom)

	assert.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom), "next request must retry and recover")
	assert.EqualValues(t, authLookupAttempts(c)+1, attempts.Load())
	assert.EqualValues(t, 1, backendRequests.Load())
	assert.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom), "successful result should be cached")
	assert.EqualValues(t, 1, backendRequests.Load())
}

func TestCanJoinRoom_HTTP5xxDoesNotCacheAndRecovers(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	var backendRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if backendRequests.Add(1) <= int32(1+len(defaultAuthBackendRetryDelays)) {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	c := mustNewTestAuthClient(t, server.URL, "", rc)
	c.retryWait = noAuthRetryWait
	attemptsPerLookup := authLookupAttempts(c)
	assert.False(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom), "every attempt of one lookup fails")
	assertRoomAuthorizationNotCached(t, mr, c, rdUser, rdRoom)

	assert.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom), "next request must retry and recover")
	assert.EqualValues(t, attemptsPerLookup+1, backendRequests.Load())
	assert.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom), "successful result should be cached")
	assert.EqualValues(t, attemptsPerLookup+1, backendRequests.Load())
}

func TestCanJoinRoom_OpenCircuitFailureDoesNotCache(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	var backendRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		backendRequests.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	c := mustNewTestAuthClient(t, server.URL, "", rc)
	for i := 0; i < 11; i++ {
		allowed, err := c.doRequestWithBreakerResult(context.Background(), rdUser, rdRoom)
		require.Error(t, err)
		assert.False(t, allowed)
	}
	require.EqualValues(t, 11, backendRequests.Load())

	assert.False(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom))
	assert.EqualValues(t, 11, backendRequests.Load(), "open breaker must not contact backend")
	assertRoomAuthorizationNotCached(t, mr, c, rdUser, rdRoom)
}

func TestCanJoinRoom_HealthyForbiddenDenialIsCached(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	var backendRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		backendRequests.Add(1)
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()

	c := mustNewTestAuthClient(t, server.URL, "", rc)
	assert.False(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom))

	entry, ok := c.cache.Get(rdUser + ":" + rdRoom)
	require.True(t, ok, "healthy 403 denial should populate L1")
	assert.False(t, entry.allowed)
	val, err := mr.Get("auth:perms:" + rdUser + ":" + rdRoom)
	require.NoError(t, err)
	assert.Equal(t, "0", val)

	assert.False(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom))
	assert.EqualValues(t, 1, backendRequests.Load(), "cached denial must not call backend again")
}
