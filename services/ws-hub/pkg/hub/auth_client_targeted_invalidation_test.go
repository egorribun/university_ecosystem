package hub

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestTargetedInvalidationRetiresPendingAllowAndWaiter(t *testing.T) {
	for _, mode := range []string{"room", "user", "refresh"} {
		t.Run(mode, func(t *testing.T) {
			mr, rc := newMiniredisClient(t)
			started, release := make(chan struct{}), make(chan struct{})
			var releaseOnce sync.Once
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if requests.Add(1) == 1 {
					close(started)
					select {
					case <-release:
					case <-r.Context().Done():
						return
					}
					w.WriteHeader(http.StatusOK)
					return
				}
				w.WriteHeader(http.StatusForbidden)
			}))
			t.Cleanup(server.Close)
			t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
			client := mustNewTestAuthClient(t, server.URL, "", rc)
			leader := make(chan bool, 1)
			go func() { leader <- client.CanJoinRoom(context.Background(), rdUser, rdRoom) }()
			waitRoomMembershipSignal(t, started, "old backend allow did not start")
			observed := &observedDoneContext{Context: context.Background(), observed: make(chan struct{})}
			waiter := make(chan bool, 1)
			go func() {
				allowed, _, _ := client.requestRoomAuthorization(observed, rdUser, rdRoom, rdUser+":"+rdRoom, 0)
				waiter <- allowed
			}()
			waitRoomMembershipSignal(t, observed.observed, "waiter did not join old flight")

			switch mode {
			case "room":
				client.Invalidate(rdUser, rdRoom)
			case "user":
				client.Invalidate(rdUser, "")
			case "refresh":
				allowed, err := client.RefreshRoomAuthorization(context.Background(), rdUser, rdRoom)
				require.NoError(t, err)
				require.False(t, allowed)
			}
			releaseOnce.Do(func() { close(release) })
			require.False(t, <-leader, "late old allow must not authorize the leader")
			require.False(t, <-waiter, "pending old waiter must not receive retired allow")
			assertRoomAuthorizationNotCached(t, mr, client, rdUser, rdRoom)
			require.False(t, client.CanJoinRoom(context.Background(), rdUser, rdRoom),
				"next join must obtain the current backend denial")
			entry, ok := client.cache.Get(rdUser + ":" + rdRoom)
			require.True(t, ok)
			require.False(t, entry.allowed)
		})
	}
}

func TestTargetedInvalidationPreservesReplacementFlight(t *testing.T) {
	oldStarted, newStarted := make(chan struct{}), make(chan struct{})
	oldRelease, newRelease := make(chan struct{}), make(chan struct{})
	var oldOnce, newOnce sync.Once
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch calls.Add(1) {
		case 1:
			close(oldStarted)
			select {
			case <-oldRelease:
			case <-r.Context().Done():
				return
			}
			w.WriteHeader(http.StatusOK)
		case 2:
			close(newStarted)
			select {
			case <-newRelease:
			case <-r.Context().Done():
				return
			}
			w.WriteHeader(http.StatusForbidden)
		default:
			t.Error("unexpected additional backend call")
			w.WriteHeader(http.StatusForbidden)
		}
	}))
	t.Cleanup(server.Close)
	t.Cleanup(func() {
		oldOnce.Do(func() { close(oldRelease) })
		newOnce.Do(func() { close(newRelease) })
	})
	client := mustNewTestAuthClient(t, server.URL, "", nil)
	oldDone, newDone := make(chan bool, 1), make(chan bool, 1)
	go func() { oldDone <- client.CanJoinRoom(context.Background(), rdUser, rdRoom) }()
	waitRoomMembershipSignal(t, oldStarted, "old flight did not start")
	client.Invalidate(rdUser, rdRoom)
	go func() { newDone <- client.CanJoinRoom(context.Background(), rdUser, rdRoom) }()
	waitRoomMembershipSignal(t, newStarted, "new caller joined retired flight")
	client.callMu.Lock()
	current := client.calls[rdUser+":"+rdRoom]
	client.callMu.Unlock()
	oldOnce.Do(func() { close(oldRelease) })
	require.False(t, <-oldDone)
	client.callMu.Lock()
	retained := client.calls[rdUser+":"+rdRoom]
	client.callMu.Unlock()
	require.Same(t, current, retained, "old cleanup must preserve replacement")
	newOnce.Do(func() { close(newRelease) })
	require.False(t, <-newDone)
	require.EqualValues(t, 2, calls.Load())
}

func TestTargetedInvalidationLeavesUnrelatedKeysUntouched(t *testing.T) {
	const otherUser = "44444444-4444-4444-4444-444444444444"
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
	target := &call{}
	otherRoom := &call{}
	otherOwner := &call{}
	client.calls[rdUser+":"+rdRoom] = target
	client.calls[rdUser+":"+rdRoom2] = otherRoom
	client.calls[otherUser+":"+rdRoom] = otherOwner
	for key := range client.calls {
		client.cache.Add(key, cacheEntry{allowed: true, expiresAt: time.Now().Add(time.Minute)})
	}

	client.Invalidate(rdUser, rdRoom)
	require.True(t, target.retired)
	require.False(t, otherRoom.retired)
	require.False(t, otherOwner.retired)
	require.Equal(t, 2, client.cache.Len())

	client.Invalidate(rdUser, "")
	require.True(t, otherRoom.retired)
	require.False(t, otherOwner.retired)
	require.Equal(t, 1, client.cache.Len())
	require.True(t, client.CanJoinRoom(context.Background(), otherUser, rdRoom))
}

func TestTargetedInvalidationRetiresLocalStateOnRedisFailure(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", rc)
	pending := &call{}
	client.calls[rdUser+":"+rdRoom] = pending
	client.cache.Add(rdUser+":"+rdRoom, cacheEntry{allowed: true, expiresAt: time.Now().Add(time.Minute)})
	mr.SetError("ERR synthetic invalidation failure")

	allowed, err := client.RefreshRoomAuthorization(context.Background(), rdUser, rdRoom)
	require.Error(t, err)
	require.False(t, allowed)
	require.True(t, pending.retired)
	require.Zero(t, client.cache.Len())
	require.Error(t, client.invalidateRoomAuthorizationCache(context.Background(), rdUser, ""))
}

type targetedInvalidationDeleteHook struct {
	after func()
	fail  bool
}

func (h targetedInvalidationDeleteHook) DialHook(next redis.DialHook) redis.DialHook {
	return next
}

func (h targetedInvalidationDeleteHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}

func (h targetedInvalidationDeleteHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if cmd.Name() == "del" && h.fail {
			return errors.New("synthetic delete failure")
		}
		err := next(ctx, cmd)
		if cmd.Name() == "del" && h.after != nil {
			h.after()
		}
		return err
	}
}

func TestTargetedInvalidationClearsStateCreatedDuringRedisIO(t *testing.T) {
	_, rc := newMiniredisClient(t)
	deleted, release := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	rc.AddHook(targetedInvalidationDeleteHook{after: func() {
		close(deleted)
		<-release
	}})
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", rc)
	done := make(chan error, 1)
	go func() {
		done <- client.invalidateRoomAuthorizationCache(context.Background(), rdUser, rdRoom)
	}()
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	waitRoomMembershipSignal(t, deleted, "Redis deletion did not reach barrier")
	// Model an L2 reader/new HTTP flight admitted while network I/O is pending.
	// genMu must remain available, and the final sweep must retire this state.
	late := &call{}
	published := make(chan struct{})
	go func() {
		client.genMu.Lock()
		client.callMu.Lock()
		client.calls[rdUser+":"+rdRoom] = late
		client.callMu.Unlock()
		client.cache.Add(rdUser+":"+rdRoom, cacheEntry{allowed: true})
		client.genMu.Unlock()
		close(published)
	}()
	waitRoomMembershipSignal(t, published, "Redis I/O held the generation lock")
	releaseOnce.Do(func() { close(release) })
	require.NoError(t, <-done)
	require.True(t, late.retired)
	require.Zero(t, client.cache.Len())
}

func TestTargetedWildcardInvalidationPropagatesDeleteFailure(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	require.NoError(t, mr.Set("auth:perms:"+rdUser+":"+rdRoom, "1"))
	rc.AddHook(targetedInvalidationDeleteHook{fail: true})
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", rc)
	require.ErrorContains(t,
		client.invalidateRoomAuthorizationCache(context.Background(), rdUser, ""),
		"synthetic delete failure")
}

func TestTargetedInvalidationBlocksPublicationAfterRedisDelete(t *testing.T) {
	for _, mode := range []string{"room", "user"} {
		t.Run(mode, func(t *testing.T) {
			mr, rc := newMiniredisClient(t)
			userID, roomID := rdUser, rdRoom
			key := userID + ":" + roomID
			require.NoError(t, mr.Set("auth:perms:"+key, "1"))
			deleted, release := make(chan struct{}), make(chan struct{})
			var releaseOnce sync.Once
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(server.Close)
			t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
			rc.AddHook(targetedInvalidationDeleteHook{after: func() {
				close(deleted)
				<-release
			}})
			client := mustNewTestAuthClient(t, server.URL, "", rc)
			done := make(chan error, 1)
			room := roomID
			if mode != "room" {
				room = ""
			}
			go func() {
				done <- client.invalidateRoomAuthorizationCache(context.Background(), userID, room)
			}()
			waitRoomMembershipSignal(t, deleted, "DEL did not finish before lookup")
			// Real cache-miss/HTTP/publication path: without the barrier this
			// obtains 200 and SETs L2 after DEL, beyond the final local sweep.
			require.False(t, client.CanJoinRoom(context.Background(), userID, roomID))
			allowed, _, _ := client.requestRoomAuthorization(context.Background(), userID, roomID, key, 0)
			require.False(t, allowed)
			require.Zero(t, requests.Load())
			assertRoomAuthorizationNotCached(t, mr, client, userID, roomID)
			releaseOnce.Do(func() { close(release) })
			require.NoError(t, <-done)
			require.Empty(t, client.invalidations)
			assertRoomAuthorizationNotCached(t, mr, client, userID, roomID)
			require.True(t, client.CanJoinRoom(context.Background(), userID, roomID),
				"the barrier must not permanently revoke backend-authorized access")
			require.EqualValues(t, 1, requests.Load())
		})
	}
}

func TestTargetedInvalidationOverlappingBarriers(t *testing.T) {
	for _, rooms := range [][2]string{{rdRoom, rdRoom}, {"", rdRoom}, {rdRoom, ""}} {
		t.Run(rooms[0]+"/"+rooms[1], func(t *testing.T) {
			mr, rc := newMiniredisClient(t)
			key := rdUser + ":" + rdRoom
			first, second := make(chan struct{}), make(chan struct{})
			releaseFirst, releaseSecond := make(chan struct{}), make(chan struct{})
			var onceFirst, onceSecond sync.Once
			var deletes atomic.Int32
			rc.AddHook(targetedInvalidationDeleteHook{after: func() {
				if deletes.Add(1) == 1 {
					close(first)
					<-releaseFirst
				} else {
					close(second)
					<-releaseSecond
				}
			}})
			t.Cleanup(func() {
				onceFirst.Do(func() { close(releaseFirst) })
				onceSecond.Do(func() { close(releaseSecond) })
			})
			client := mustNewTestAuthClient(t, "http://unused.invalid", "", rc)
			doneFirst, doneSecond := make(chan error, 1), make(chan error, 1)
			require.NoError(t, mr.Set("auth:perms:"+key, "1"))
			go func() { doneFirst <- client.invalidateRoomAuthorizationCache(context.Background(), rdUser, rooms[0]) }()
			waitRoomMembershipSignal(t, first, "first invalidation did not reach DEL")
			// Model a different replica's entry so wildcard SCAN reaches DEL too.
			require.NoError(t, mr.Set("auth:perms:"+key, "1"))
			go func() { doneSecond <- client.invalidateRoomAuthorizationCache(context.Background(), rdUser, rooms[1]) }()
			waitRoomMembershipSignal(t, second, "second invalidation did not reach DEL")
			onceFirst.Do(func() { close(releaseFirst) })
			require.NoError(t, <-doneFirst)
			client.genMu.RLock()
			active := client.invalidationActive(rdUser, key)
			client.genMu.RUnlock()
			require.True(t, active, "first completion must not release overlapping barrier")
			require.False(t, client.CanJoinRoom(context.Background(), rdUser, rdRoom))
			const otherUser = "44444444-4444-4444-4444-444444444444"
			client.cache.Add(otherUser+":"+rdRoom, cacheEntry{allowed: true, expiresAt: time.Now().Add(time.Minute)})
			require.True(t, client.CanJoinRoom(context.Background(), otherUser, rdRoom))
			onceSecond.Do(func() { close(releaseSecond) })
			require.NoError(t, <-doneSecond)
			require.Empty(t, client.invalidations)
		})
	}
}

func TestInvalidationBarrierRejectsNonCanonicalUUIDEncodings(t *testing.T) {
	// Canonical lowercase hyphenated UUIDs are accepted and fenced by the barrier.
	t.Run("canonical", func(t *testing.T) {
		require.True(t, isValidUUID(rdUser))
		require.True(t, isValidUUID(rdRoom))
		client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
		client.invalidations = map[string]int{rdUser + ":": 1}
		require.True(t, client.invalidationActive(rdUser, rdUser+":"+rdRoom))
		require.False(t, client.invalidationActive(rdRoom2, rdRoom2+":"+rdRoom))
		client.invalidations = map[string]int{rdUser + ":" + rdRoom: 1}
		require.True(t, client.invalidationActive(rdUser, rdUser+":"+rdRoom))
		require.False(t, client.invalidationActive(rdUser, rdUser+":"+rdRoom2))
	})
	// non-canonical UUID aliases (uppercase, 32-hex, braced, urn:uuid:)
	// are rejected before cache lookup/invalidation to prevent key aliasing.
	for _, invalid := range []string{
		"",
		"550E8400-E29B-41D4-A716-446655440000",
		strings.ReplaceAll(rdUser, "-", ""),
		"{" + rdUser + "}",
		"urn:uuid:" + rdUser,
		"urn:uuid:invalid",
		rdUser + ":extra",
		"*",
		rdUser + "?admin=true",
	} {
		client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
		require.False(t, isValidUUID(invalid))
		require.False(t, client.CanJoinRoom(context.Background(), invalid, rdRoom))
		require.False(t, client.CanJoinRoom(context.Background(), rdUser, invalid))
		client.Invalidate(invalid, rdRoom)
		require.Empty(t, client.invalidations)
	}
}

// roomLeaseReadHook runs after only the GET+PTTL lease read, not after
// connection-initialisation pipelines that share the hook chain.
type roomLeaseReadHook struct {
	after func()
}

func (h roomLeaseReadHook) DialHook(next redis.DialHook) redis.DialHook {
	return next
}

func (h roomLeaseReadHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return next
}

func (h roomLeaseReadHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		err := next(ctx, cmds)
		for _, cmd := range cmds {
			if cmd.Name() == "pttl" {
				h.after()
				break
			}
		}
		return err
	}
}

// Regression: a targeted invalidation that starts and completes entirely while
// the lock-free L2 GET is in flight leaves no active barrier and does not bump
// the generation. The invalidation epoch must still discard the pre-invalidation
// "allowed" so it cannot repopulate L1 for the remaining TTL.
func TestTargetedInvalidationDuringL2ReadDiscardsStaleAllow(t *testing.T) {
	for _, mode := range []string{"room", "user"} {
		t.Run(mode, func(t *testing.T) {
			mr, rc := newMiniredisClient(t)
			key := rdUser + ":" + rdRoom
			require.NoError(t, mr.Set("auth:perms:"+key, "1"))
			mr.SetTTL("auth:perms:"+key, authCacheTTL)
			var client *InternalAPIAuthClient
			var fired atomic.Bool
			rc.AddHook(roomLeaseReadHook{after: func() {
				if !fired.CompareAndSwap(false, true) {
					return
				}
				room := rdRoom
				if mode == "user" {
					room = ""
				}
				require.NoError(t, client.invalidateRoomAuthorizationCache(context.Background(), rdUser, room))
			}})
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				requests.Add(1)
				w.WriteHeader(http.StatusForbidden)
			}))
			t.Cleanup(server.Close)
			client = mustNewTestAuthClient(t, server.URL, "", rc)

			_, allowed, cached := client.cachedRoomAuthorization(context.Background(), rdUser, key)
			require.True(t, fired.Load(), "invalidation must run during the L2 read")
			require.False(t, allowed)
			require.False(t, cached, "a read overlapping a completed invalidation is a miss")
			require.Empty(t, client.invalidations, "no barrier remains active")
			assertRoomAuthorizationNotCached(t, mr, client, rdUser, rdRoom)

			require.False(t, client.CanJoinRoom(context.Background(), rdUser, rdRoom),
				"the next join must obtain the current backend denial")
			require.EqualValues(t, 1, requests.Load())
		})
	}
}

type setOutcomeUnknownHook struct {
	before func()
}

func (h setOutcomeUnknownHook) DialHook(next redis.DialHook) redis.DialHook {
	return next
}

func (h setOutcomeUnknownHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}

// ProcessHook models a client-side SET timeout whose write Redis still
// applies: the command reaches Redis, but the caller observes an error.
func (h setOutcomeUnknownHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if cmd.Name() != "set" {
			return next(ctx, cmd)
		}
		if h.before != nil {
			h.before()
		}
		if err := next(ctx, cmd); err != nil {
			return err
		}
		return context.DeadlineExceeded
	}
}

// Regression: a SET that fails client-side but is applied by Redis after a
// concurrent invalidation's DEL must not leave a revoked "allowed" in L2.
func TestPublishRoomAuthorizationRemovesL2EntryWhenSetOutcomeUnknown(t *testing.T) {
	for _, mode := range []string{"concurrent invalidation", "set error only"} {
		t.Run(mode, func(t *testing.T) {
			mr, rc := newMiniredisClient(t)
			var client *InternalAPIAuthClient
			hook := setOutcomeUnknownHook{}
			if mode == "concurrent invalidation" {
				hook.before = func() {
					require.NoError(t, client.invalidateRoomAuthorizationCache(context.Background(), rdUser, rdRoom))
				}
			}
			rc.AddHook(hook)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(server.Close)
			client = mustNewTestAuthClient(t, server.URL, "", rc)

			require.True(t, client.CanJoinRoom(context.Background(), rdUser, rdRoom),
				"the decision was current when the backend answered")
			require.False(t, mr.Exists("auth:perms:"+rdUser+":"+rdRoom),
				"an L2 write with an unknown outcome must be removed")
			_, inL1 := client.cache.Get(rdUser + ":" + rdRoom)
			require.Equal(t, mode == "set error only", inL1,
				"L1 keeps a still-current decision and drops a retired one")
		})
	}
}

// A full cache drops its oldest entry. The per-user index must drop it too: an
// index that keeps it grows without bound, and every user-wide invalidation
// then scans the whole cache under the lock.
func TestCapacityEvictionKeepsTheUserIndexExact(t *testing.T) {
	const otherUser = "44444444-4444-4444-4444-444444444444"
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
	entry := cacheEntry{allowed: true, expiresAt: time.Now().Add(time.Minute)}
	client.genMu.Lock()
	defer client.genMu.Unlock()

	client.addLocalCacheLocked(rdUser, rdUser+":"+rdRoom, entry)
	for i := range authCacheCapacity {
		client.addLocalCacheLocked(otherUser, otherUser+":"+strconv.Itoa(i), entry)
	}

	require.Equal(t, client.cache.Len(), client.indexedCacheKeys)
	require.NotContains(t, client.keysByUser, rdUser, "the evicted member has no cached room left")

	// Removing and purging report the same keys again; the count must not drop twice.
	client.removeLocalCacheLocked(otherUser, otherUser+":7")
	require.Equal(t, client.cache.Len(), client.indexedCacheKeys)
	client.retireLocalRoomAuthorization(otherUser, "")
	require.Zero(t, client.indexedCacheKeys)
	require.Zero(t, client.cache.Len())
	client.addLocalCacheLocked(rdUser, rdUser+":"+rdRoom, entry)
	client.purgeLocalCacheLocked()
	require.Zero(t, client.indexedCacheKeys)
	require.Empty(t, client.keysByUser)
}

// A join that arrives while an invalidation is running is not a refusal: it
// waits for the invalidation and then asks for the current decision.
func TestJoinDuringAnInvalidationWaitsForTheCurrentDecision(t *testing.T) {
	for _, mode := range []string{"room", "user"} {
		t.Run(mode, func(t *testing.T) {
			mr, rc := newMiniredisClient(t)
			// A shared entry, so the user-wide sweep reaches DEL as well.
			require.NoError(t, mr.Set("auth:perms:"+rdUser+":"+rdRoom, "0"))
			deleted, release := make(chan struct{}), make(chan struct{})
			var releaseOnce sync.Once
			rc.AddHook(targetedInvalidationDeleteHook{after: func() {
				close(deleted)
				<-release
			}})
			server, requests := backendAnswer(t, http.StatusOK)
			client := mustNewTestAuthClient(t, server.URL, "", rc)
			room := rdRoom
			if mode == "user" {
				room = ""
			}
			invalidated := make(chan error, 1)
			go func() {
				invalidated <- client.invalidateRoomAuthorizationCache(context.Background(), rdUser, room)
			}()
			t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
			waitRoomMembershipSignal(t, deleted, "invalidation did not reach DEL")

			waiting := &observedDoneContext{Context: context.Background(), observed: make(chan struct{})}
			joined := make(chan [2]bool, 1)
			go func() {
				allowed, unavailable := client.CheckRoomJoin(waiting, rdUser, rdRoom)
				joined <- [2]bool{allowed, unavailable}
			}()
			select {
			case <-waiting.observed:
			case answer := <-joined:
				t.Fatalf("answered (allowed, unavailable)=%v while the invalidation was still running", answer)
			case <-time.After(2 * time.Second):
				t.Fatal("the join neither waited nor answered")
			}
			releaseOnce.Do(func() { close(release) })
			require.NoError(t, <-invalidated)
			require.Equal(t, [2]bool{true, false}, <-joined)
			require.EqualValues(t, 1, requests.Load())
		})
	}
}

// An invalidation that lands while the backend is answering takes that answer
// back. The caller asks again instead of treating it as a refusal.
func TestJoinWhoseAnswerAnInvalidationTookBackAsksAgain(t *testing.T) {
	var client *InternalAPIAuthClient
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			assert.NoError(t, client.invalidateRoomAuthorizationCache(r.Context(), rdUser, rdRoom))
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	client = mustNewTestAuthClient(t, server.URL, "", nil)

	allowed, unavailable := client.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	require.True(t, allowed)
	require.False(t, unavailable)
	require.EqualValues(t, 2, requests.Load())
}

// Invalidations that never stop must not keep a join in a loop, and must not
// turn into a refusal either: the hub is told to have the client try again.
func TestJoinUnderRepeatedInvalidationsIsReportedUnavailable(t *testing.T) {
	var client *InternalAPIAuthClient
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		assert.NoError(t, client.invalidateRoomAuthorizationCache(r.Context(), rdUser, ""))
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	client = mustNewTestAuthClient(t, server.URL, "", nil)

	allowed, unavailable := client.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	require.False(t, allowed)
	require.True(t, unavailable)
	require.EqualValues(t, 3, requests.Load())
}

// expiredContext reports an ended context without ever closing Done, which pins
// the order "answer arrived, then the context ended" for a flight waiter.
type expiredContext struct{ context.Context }

func (expiredContext) Err() error { return context.Canceled }

// The paths on which a join stops waiting all say "try again", never "refused".
func TestJoinStopsWaitingForAnInvalidationWithoutRefusing(t *testing.T) {
	blocked := func(t *testing.T) *InternalAPIAuthClient {
		t.Helper()
		client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
		client.invalidations = map[string]int{rdUser + ":" + rdRoom: 1}
		return client
	}
	check := func(t *testing.T, client *InternalAPIAuthClient, ctx context.Context) {
		t.Helper()
		allowed, unavailable := client.CheckRoomJoin(ctx, rdUser, rdRoom)
		require.False(t, allowed)
		require.True(t, unavailable)
	}

	t.Run("the connection ends while waiting", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		check(t, blocked(t), ctx)
	})
	t.Run("a reset is running", func(t *testing.T) {
		client := blocked(t)
		client.resetsInFlight = 1
		client.barrierWait = func(context.Context, <-chan struct{}) bool {
			t.Fatal("a reset must not be waited for")
			return false
		}
		check(t, client, context.Background())
	})
	t.Run("the barrier is gone and so is the connection", func(t *testing.T) {
		client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		require.False(t, client.awaitRoomInvalidations(ctx, rdUser, rdUser+":"+rdRoom))
	})
	t.Run("a flight answer for an ended context is dropped", func(t *testing.T) {
		client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
		flight := &call{done: make(chan struct{}), res: true}
		close(flight.done)
		allowed, unavailable, retired := client.awaitRoomAuthorization(
			expiredContext{context.Background()}, rdUser, rdUser+":"+rdRoom, flight)
		require.False(t, allowed)
		require.False(t, unavailable)
		require.False(t, retired)
	})
}

// TestOneWaitLimitCoversAllWakeUpsOfAJoin: an invalidation of somebody else ends
// while this join is still covered. The join waits on, against the same limit.
func TestOneWaitLimitCoversAllWakeUpsOfAJoin(t *testing.T) {
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
	key := rdUser + ":" + rdRoom
	client.invalidations = map[string]int{key: 1}
	var limits []time.Time
	client.barrierWait = func(ctx context.Context, _ <-chan struct{}) bool {
		limit, ok := ctx.Deadline()
		require.True(t, ok, "the wait has no limit")
		limits = append(limits, limit)
		if len(limits) == 3 {
			delete(client.invalidations, key)
		}
		return true
	}

	require.True(t, client.awaitRoomInvalidations(context.Background(), rdUser, key))
	require.Len(t, limits, 3)
	require.Equal(t, limits[0], limits[1])
	require.Equal(t, limits[0], limits[2])
}
