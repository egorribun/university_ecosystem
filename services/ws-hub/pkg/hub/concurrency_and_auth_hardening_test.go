package hub

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/nats-io/nats.go"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestValidateUpgradeTicketIdentity_ConsumesFromRevocationRedisOnly(t *testing.T) {
	cacheMR := miniredis.RunT(t)
	cacheRDB := goredis.NewClient(&goredis.Options{Addr: cacheMR.Addr()})
	t.Cleanup(func() { require.NoError(t, cacheRDB.Close()) })

	revMR := miniredis.RunT(t)
	revRDB := goredis.NewClient(&goredis.Options{Addr: revMR.Addr()})
	t.Cleanup(func() { require.NoError(t, revRDB.Close()) })

	h := mustNewTestHub(t, nil, newTestLogger(), nil, &config.Config{}, cacheRDB, revRDB)
	t.Cleanup(h.Stop)

	// A forged ticket written only to volatile cache Redis MUST be rejected.
	forgedTicket := strings.Repeat("f1", 32)
	require.NoError(t, cacheMR.Set(wsTicketKeyPrefix+forgedTicket, "victim:"+validSessionJTI+":9999999999"))
	_, err := h.validateUpgradeTicketIdentity(context.Background(), forgedTicket)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "ticket not found or already used")

	// A valid ticket stored in revocation Redis MUST be consumed even when
	// volatile cache Redis is completely unavailable (nil).
	hNoCache := mustNewTestHub(t, nil, newTestLogger(), nil, &config.Config{}, nil, revRDB)
	t.Cleanup(hNoCache.Stop)
	realTicket := strings.Repeat("a2", 32)
	require.NoError(t, revMR.Set(wsTicketKeyPrefix+realTicket, "alice:"+validSessionJTI+":9999999999"))
	identity, err := hNoCache.validateUpgradeTicketIdentity(context.Background(), realTicket)
	require.NoError(t, err)
	assert.Equal(t, "alice", identity.UserID)
	assert.Equal(t, validSessionJTI, identity.SessionJTI)
	assert.False(t, revMR.Exists(wsTicketKeyPrefix+realTicket), "ticket must be atomically consumed via GETDEL")
}

func TestWritePump_DoesNotHoldWriteMuAcrossSessionRevocationLookup(t *testing.T) {
	h := setupTestHub()
	entered := make(chan struct{})
	release := make(chan struct{})
	h.sessionRevocationCheck = func(context.Context, string) error {
		close(entered)
		<-release
		return nil
	}

	client, _ := newRevocationTestClient(h, "no-writemu-stall", "user", validSessionJTI)
	defer client.cancel()

	done := make(chan error, 1)
	go func() {
		_, err := client.tryWriteQueuedMessage([]byte(`{"type":"notification","payload":"hi"}`), true, "", false)
		done <- err
	}()

	<-entered
	locked := make(chan struct{})
	go func() {
		client.writeMu.Lock()
		defer client.writeMu.Unlock()
		close(locked)
	}()

	select {
	case <-locked:
	case <-time.After(300 * time.Millisecond):
		close(release)
		t.Fatal("tryWriteQueuedMessage held c.writeMu across Redis sessionRevocationCheck RTT")
	}
	close(release)
	require.NoError(t, <-done)
}

type blockingScanHook struct {
	targetCmd string
	entered   chan struct{}
	release   chan struct{}
	once      sync.Once
}

func (h *blockingScanHook) DialHook(next goredis.DialHook) goredis.DialHook { return next }
func (h *blockingScanHook) ProcessHook(next goredis.ProcessHook) goredis.ProcessHook {
	return func(ctx context.Context, cmd goredis.Cmder) error {
		if cmd.Name() == h.targetCmd {
			h.once.Do(func() { close(h.entered) })
			<-h.release
		}
		return next(ctx, cmd)
	}
}
func (h *blockingScanHook) ProcessPipelineHook(next goredis.ProcessPipelineHook) goredis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []goredis.Cmder) error {
		if h.targetCmd == "pipeline" {
			h.once.Do(func() { close(h.entered) })
			<-h.release
		}
		return next(ctx, cmds)
	}
}

func TestAuthClient_ResetAndL2LookupNeverHoldGenMuAcrossRedisIO(t *testing.T) {
	t.Run("ResetAuthorizationCache does not hold genMu across Redis SCAN", func(t *testing.T) {
		mr := miniredis.RunT(t)
		rc := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { _ = rc.Close() })
		hook := &blockingScanHook{targetCmd: "scan", entered: make(chan struct{}), release: make(chan struct{})}
		rc.AddHook(hook)
		require.NoError(t, mr.Set("auth:perms:"+rdUser+":"+rdRoom, "1"))

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(server.Close)
		c := mustNewTestAuthClient(t, server.URL, "", rc)

		resetDone := make(chan error, 1)
		go func() { resetDone <- c.ResetAuthorizationCache(context.Background()) }()

		<-hook.entered
		acquired := make(chan struct{})
		go func() {
			c.genMu.RLock()
			defer c.genMu.RUnlock()
			close(acquired)
		}()
		select {
		case <-acquired:
		case <-time.After(300 * time.Millisecond):
			close(hook.release)
			t.Fatal("ResetAuthorizationCache held genMu.Lock() across Redis SCAN/DEL")
		}
		close(hook.release)
		require.NoError(t, <-resetDone)
	})

	t.Run("cachedRoomAuthorization does not hold genMu across Redis TxPipelined", func(t *testing.T) {
		mr := miniredis.RunT(t)
		rc := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { _ = rc.Close() })
		hook := &blockingScanHook{targetCmd: "pipeline", entered: make(chan struct{}), release: make(chan struct{})}
		rc.AddHook(hook)
		require.NoError(t, mr.Set("auth:perms:"+rdUser+":"+rdRoom, "1"))
		mr.SetTTL("auth:perms:"+rdUser+":"+rdRoom, time.Minute)

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(server.Close)
		c := mustNewTestAuthClient(t, server.URL, "", rc)

		lookupDone := make(chan bool, 1)
		go func() { lookupDone <- c.CanJoinRoom(context.Background(), rdUser, rdRoom) }()

		<-hook.entered
		acquired := make(chan struct{})
		go func() {
			c.genMu.Lock()
			defer c.genMu.Unlock()
			close(acquired)
		}()
		select {
		case <-acquired:
		case <-time.After(300 * time.Millisecond):
			close(hook.release)
			t.Fatal("cachedRoomAuthorization held genMu.RLock() across Redis TxPipelined")
		}
		close(hook.release)
		require.True(t, <-lookupDone)
	})
}

func TestPersonalizeRoomBroadcast_SplicesResumeTokenWithoutMarshalRoundTrip(t *testing.T) {
	h := setupTestHub()
	enableSecureReplayForTest(h)
	client := &Client{Hub: h, UserID: "user-splice"}
	msg := &Message{
		Type: "new_message",
		Room: "room-splice",
		MessageReplayMetadata: &MessageReplayMetadata{
			Seq:    42,
			Stream: h.streamChat,
		},
	}

	var nonClaimMarshals atomic.Int32
	oldMarshal := hubJSONMarshalFunc
	t.Cleanup(func() { hubJSONMarshalFunc = oldMarshal })
	hubJSONMarshalFunc = func(v any) ([]byte, error) {
		if _, isClaims := v.(resumeTokenClaims); !isClaims {
			nonClaimMarshals.Add(1)
		}
		return oldMarshal(v)
	}

	base := []byte(`{"type":"new_message","room":"room-splice","payload":{"chat_id":"room-splice"},"seq":42}`)
	personalized, err := client.personalizeRoomBroadcast(msg, base)
	require.NoError(t, err)
	assert.Zero(t, nonClaimMarshals.Load(), "personalizeRoomBroadcast must splice resume_token without re-marshaling map[string]any")
	assert.Contains(t, string(personalized), `"resume_token":"`)
	assert.Contains(t, string(personalized), `"seq":42`)

	// Also ensure invalid JSON is rejected cleanly.
	_, err = client.personalizeRoomBroadcast(msg, []byte("not-json"))
	require.Error(t, err)
	// Invalid JSON containing "resume_token" falls back to json.Unmarshal error.
	_, err = client.personalizeRoomBroadcast(msg, []byte(`{"resume_token":bad}`))
	require.Error(t, err)
	_ = errors.New
}

func TestQueuedFrameRoom_FastPathAndFallbacks(t *testing.T) {
	// Fast path: canonical hub-marshaled room frame.
	room, scoped := queuedFrameRoom([]byte(`{"type":"new_message","room":"room-1","payload":{}}`))
	assert.True(t, scoped)
	assert.Equal(t, "room-1", room)

	// Fast path: notification without room key.
	room, scoped = queuedFrameRoom([]byte(`{"type":"notification","payload":{}}`))
	assert.False(t, scoped)
	assert.Empty(t, room)

	// Fallback: escaped quote in type.
	room, scoped = queuedFrameRoom([]byte(`{"type":"a\"b","room":"room-escaped-type"}`))
	assert.True(t, scoped)
	assert.Equal(t, "room-escaped-type", room)

	// Fallback: escaped quote in room.
	room, scoped = queuedFrameRoom([]byte(`{"type":"new_message","room":"room\"escaped"}`))
	assert.True(t, scoped)
	assert.Equal(t, `room"escaped`, room)

	// Fallback: room appears after payload instead of immediately after type.
	room, scoped = queuedFrameRoom([]byte(`{"type":"new_message","payload":{},"room":"room-late"}`))
	assert.True(t, scoped)
	assert.Equal(t, "room-late", room)
}

func TestAuthClient_SecondaryIndexBatchedDeleteAndConcurrentResetGuards(t *testing.T) {
	t.Run("targeted and wildcard invalidation use L1 keysByUser index", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(server.Close)
		c := mustNewTestAuthClient(t, server.URL, "", nil)

		require.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom))
		require.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom2))
		require.Equal(t, 2, c.indexedCacheKeys)

		// Targeted removal hits removeLocalCacheLocked indexed path.
		c.Invalidate(rdUser, rdRoom)
		require.Equal(t, 1, c.indexedCacheKeys)

		// Wildcard removal hits O(rooms_for_user) keysByUser path without cache.Keys().
		c.Invalidate(rdUser, "")
		require.Zero(t, c.indexedCacheKeys)
		require.Zero(t, c.cache.Len())

		// Re-populate and remove the single entry so inner user map becomes empty.
		require.True(t, c.CanJoinRoom(context.Background(), rdUser, rdRoom))
		c.Invalidate(rdUser, rdRoom)
		require.Zero(t, c.indexedCacheKeys)
		require.Empty(t, c.keysByUser)
	})

	t.Run("deleteSharedAuthKeysByPattern flushes full batches and propagates DEL errors", func(t *testing.T) {
		mr := miniredis.RunT(t)
		rc := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { _ = rc.Close() })
		c := mustNewTestAuthClient(t, "http://127.0.0.1:1", "", rc)

		for _, key := range []string{"auth:perms:k1", "auth:perms:k2", "auth:perms:k3"} {
			require.NoError(t, mr.Set(key, "1"))
		}
		require.NoError(t, c.deleteSharedAuthKeysByPattern(context.Background(), "auth:perms:*", 2))
		for _, key := range []string{"auth:perms:k1", "auth:perms:k2", "auth:perms:k3"} {
			assert.False(t, mr.Exists(key))
		}

		// Force DEL failure on mid-loop full-batch flush.
		rcFail := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { _ = rcFail.Close() })
		rcFail.AddHook(delFailureHook{})
		cFail := mustNewTestAuthClient(t, "http://127.0.0.1:1", "", rcFail)
		for _, key := range []string{"auth:perms:k1", "auth:perms:k2", "auth:perms:k3"} {
			require.NoError(t, mr.Set(key, "1"))
		}
		err := cFail.deleteSharedAuthKeysByPattern(context.Background(), "auth:perms:*", 2)
		require.ErrorContains(t, err, "delete shared authorization cache entry")
	})

	t.Run("L2 lookup discards result if reset raced during Redis TxPipelined", func(t *testing.T) {
		mr := miniredis.RunT(t)
		rc := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { _ = rc.Close() })
		hook := &blockingScanHook{targetCmd: "pipeline", entered: make(chan struct{}), release: make(chan struct{})}
		rc.AddHook(hook)
		require.NoError(t, mr.Set("auth:perms:"+rdUser+":"+rdRoom, "1"))
		mr.SetTTL("auth:perms:"+rdUser+":"+rdRoom, time.Minute)

		c := mustNewTestAuthClient(t, "http://127.0.0.1:1", "", rc)
		done := make(chan bool, 1)
		go func() {
			_, _, cached := c.cachedRoomAuthorization(context.Background(), rdUser, rdUser+":"+rdRoom)
			done <- cached
		}()
		<-hook.entered
		c.genMu.Lock()
		c.generation++
		c.genMu.Unlock()
		close(hook.release)
		require.False(t, <-done, "stale L2 read across generation change must be discarded")
	})

	t.Run("L2 publish cleans up Redis key if reset raced during SET", func(t *testing.T) {
		mr := miniredis.RunT(t)
		rc := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { _ = rc.Close() })
		hook := &blockingScanHook{targetCmd: "set", entered: make(chan struct{}), release: make(chan struct{})}
		rc.AddHook(hook)

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(server.Close)
		c := mustNewTestAuthClient(t, server.URL, "", rc)

		done := make(chan bool, 1)
		go func() { done <- c.CanJoinRoom(context.Background(), rdUser, rdRoom) }()
		<-hook.entered
		c.genMu.Lock()
		c.generation++
		c.genMu.Unlock()
		close(hook.release)
		require.True(t, <-done)
		assert.False(t, mr.Exists("auth:perms:"+rdUser+":"+rdRoom), "stale L2 key written across generation bump must be deleted")
	})
}

func TestHub_SecondaryIndexesAndAdmissionWatcherLifecycle(t *testing.T) {
	t.Run("checkJTINotRevoked fails closed when revocationRedisClient is nil", func(t *testing.T) {
		h := setupTestHub()
		h.revocationRedisClient = nil
		err := h.checkJTINotRevoked(context.Background(), validSessionJTI)
		require.ErrorContains(t, err, "revocation redis not available")
	})

	t.Run("DisconnectUser and DisconnectSession use secondary indexes and handle unindexed fallback", func(t *testing.T) {
		h := setupTestHub()
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		go h.Run(ctx)
		t.Cleanup(h.Stop)

		// Register an indexed client with distinct ID, UserID, and SessionJTI.
		c1, s1 := newRevocationTestClient(h, "conn-by-id", "user-idx", validSessionJTI)
		t.Cleanup(c1.cancel)
		h.Register <- c1
		require.Eventually(t, func() bool {
			h.mu.RLock()
			defer h.mu.RUnlock()
			return h.indexedClients == 1
		}, time.Second, 5*time.Millisecond)

		// Lookup by connection ID via targetsForUserLocked indexed path.
		h.DisconnectUser("conn-by-id", 4401, "disconnect by conn id")
		assert.True(t, s1.wasClosed())
		require.Eventually(t, func() bool {
			h.mu.RLock()
			defer h.mu.RUnlock()
			return h.indexedClients == 0
		}, time.Second, 5*time.Millisecond)

		// Register second indexed client and disconnect via indexed SessionJTI.
		c2, s2 := newRevocationTestClient(h, "conn-by-jti", "user-jti", validSessionJTI)
		t.Cleanup(c2.cancel)
		h.Register <- c2
		require.Eventually(t, func() bool {
			h.mu.RLock()
			defer h.mu.RUnlock()
			return h.indexedClients == 1
		}, time.Second, 5*time.Millisecond)

		h.disconnectSessionContext(context.Background(), validSessionJTI, 4401, "session revoked")
		assert.True(t, s2.wasClosed())

		// Unindexed fallback for DisconnectUser when a test inserts directly into h.Clients.
		hDirect := setupTestHub()
		c3, s3 := newRevocationTestClient(hDirect, "direct-id", "direct-user", validSessionJTI)
		t.Cleanup(c3.cancel)
		hDirect.Clients[c3.ID] = c3
		hDirect.DisconnectUser("direct-user", 4401, "direct fallback")
		assert.True(t, s3.wasClosed())
	})

	t.Run("Stop cancels and joins admission watchers and rejects late starts", func(t *testing.T) {
		h := setupTestHub()
		h.revocationWatchdogInterval = 5 * time.Millisecond
		h.startAuthCacheAdmission(context.Background())
		h.watchRevocationCatchUp(context.Background(), &nats.Subscription{})
		h.Stop()

		// Calling startAdmissionWatcher after Stop is a safe no-op.
		ran := false
		h.startAdmissionWatcher(context.Background(), func(context.Context) { ran = true })
		assert.False(t, ran)

		// Direct call to runAuthCacheAdmission when stopped hits early exit after timer tick.
		h.runAuthCacheAdmission(context.Background(), true)
	})

	t.Run("parseLeadingTypeAndRoom safely rejects nil frames", func(t *testing.T) {
		msgType, room, ok := parseLeadingTypeAndRoom(nil)
		assert.Empty(t, msgType)
		assert.Empty(t, room)
		assert.False(t, ok)
	})

	t.Run("handleRegister replaces existing client with same ID and unindexes previous", func(t *testing.T) {
		h := setupTestHub()
		ctx := context.Background()

		c1, _ := newRevocationTestClient(h, "dup-id", "user-old", "jti-old")
		t.Cleanup(c1.cancel)
		c2, _ := newRevocationTestClient(h, "dup-id", "user-new", "jti-new")
		t.Cleanup(c2.cancel)

		h.handleRegister(ctx, c1)
		assert.True(t, c1.hubIndexed)
		assert.Equal(t, 1, h.indexedClients)

		// Re-registering the same pointer does not double-index.
		h.handleRegister(ctx, c1)
		assert.Equal(t, 1, h.indexedClients)

		// Registering a distinct client with the same ID unindexes c1 and indexes c2.
		h.handleRegister(ctx, c2)
		assert.False(t, c1.hubIndexed)
		assert.True(t, c2.hubIndexed)
		assert.Equal(t, 1, h.indexedClients)
		assert.Empty(t, h.clientsByUserID["user-old"])
		assert.Contains(t, h.clientsByUserID["user-new"], c2)
	})
}
