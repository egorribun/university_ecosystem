package hub

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/sony/gobreaker/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// noAuthRetryWait keeps a client's retry schedule but skips the real sleeps.
func noAuthRetryWait(context.Context, time.Duration) error { return nil }

// authLookupAttempts is how many backend requests one failing lookup makes.
func authLookupAttempts(c *InternalAPIAuthClient) int32 { return int32(1 + len(c.retryDelays)) }

// recordedRetryWaits replaces the client's wait with one that records each delay.
func recordedRetryWaits(c *InternalAPIAuthClient) *[]time.Duration {
	var mu sync.Mutex
	waits := &[]time.Duration{}
	c.retryWait = func(_ context.Context, delay time.Duration) error {
		mu.Lock()
		defer mu.Unlock()
		*waits = append(*waits, delay)
		return nil
	}
	return waits
}

// A backend that is slow or briefly failing for one request must not leave an
// allowed member out of the room: the lookup is repeated before it gives up.
func TestCheckRoomJoinRetriesATransientBackendFailureWithinOneLookup(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if requests.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)
	waits := recordedRetryWaits(c)

	allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	assert.True(t, allowed)
	assert.False(t, unavailable)
	assert.EqualValues(t, 2, requests.Load())
	assert.Equal(t, defaultAuthBackendRetryDelays[:1], *waits, "one failure costs exactly one paced retry")
	_, cached := c.cache.Get(rdUser + ":" + rdRoom)
	assert.True(t, cached, "the recovered decision is cached like any other")
}

// The failure seen on loaded runners: the first lookup outlives the per-call
// deadline, which used to read as "not a participant". The retry answers it.
func TestCheckRoomJoinRetriesALookupThatOutlivesTheCallDeadline(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			<-r.Context().Done() // the caller gives up after its deadline
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)
	c.retryWait = noAuthRetryWait

	allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	assert.True(t, allowed, "a lookup that timed out once must not become a denial")
	assert.False(t, unavailable)
	assert.EqualValues(t, 2, requests.Load())
}

// When every attempt fails the answer is "unavailable", not a denial, and it is
// never cached.
func TestCheckRoomJoinReportsUnavailableWhenEveryAttemptFails(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)
	waits := recordedRetryWaits(c)

	allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	assert.False(t, allowed)
	assert.True(t, unavailable)
	assert.Equal(t, authLookupAttempts(c), requests.Load())
	assert.Equal(t, defaultAuthBackendRetryDelays, *waits)
	_, cached := c.cache.Get(rdUser + ":" + rdRoom)
	assert.False(t, cached, "a failure to answer must not become a cached denial")
}

// A healthy 403 is a real denial: no retry, and the denial is cached.
func TestCheckRoomJoinDoesNotRetryAHealthyDenial(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusForbidden)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)
	waits := recordedRetryWaits(c)

	allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	assert.False(t, allowed)
	assert.False(t, unavailable)
	assert.EqualValues(t, 1, requests.Load())
	assert.Empty(t, *waits)
	cached, ok := c.cache.Get(rdUser + ":" + rdRoom)
	require.True(t, ok)
	assert.False(t, cached.allowed)
}

// An open breaker already says the backend is down; retrying would only queue
// more work behind it, so the lookup reports unavailable at once.
func TestCheckRoomJoinDoesNotRetryAnOpenBreaker(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)
	for range 11 {
		_, err := c.doRequestWithBreakerResult(context.Background(), rdUser, rdRoom)
		require.Error(t, err)
	}
	opened := requests.Load()
	waits := recordedRetryWaits(c)

	allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	assert.False(t, allowed)
	assert.True(t, unavailable)
	assert.Equal(t, opened, requests.Load(), "an open breaker must not reach the backend")
	assert.Empty(t, *waits, "an open breaker is not retried")
}

// A join whose connection is gone stops retrying instead of holding the lookup.
func TestCheckRoomJoinStopsRetryingWhenTheWaitIsInterrupted(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)
	c.retryWait = func(context.Context, time.Duration) error { return context.Canceled }

	allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	assert.False(t, allowed)
	assert.True(t, unavailable)
	assert.EqualValues(t, 1, requests.Load())
}

func TestWaitForAuthRetryEndsWithTheDelayOrTheContext(t *testing.T) {
	require.NoError(t, waitForAuthRetry(context.Background(), time.Millisecond))

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	assert.ErrorIs(t, waitForAuthRetry(canceled, time.Hour), context.Canceled)
}

func TestCheckRoomJoinRejectsMalformedIdentifiersWithoutCallingTheBackend(t *testing.T) {
	c := mustNewTestAuthClient(t, "http://127.0.0.1:1", "", nil)

	allowed, unavailable := c.CheckRoomJoin(context.Background(), "not-a-uuid", rdRoom)

	assert.False(t, allowed)
	assert.False(t, unavailable, "a malformed identifier is a denial, not an outage")
}

// A second socket of the same user joins the first one's flight and must hear the
// same "unavailable" answer, not a bare denial.
func TestCheckRoomJoinFlightWaitersShareTheUnavailableAnswer(t *testing.T) {
	release := make(chan struct{})
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if requests.Add(1) == 1 {
			<-release
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)
	c.retryWait = noAuthRetryWait

	type answer struct{ allowed, unavailable bool }
	leader := make(chan answer, 1)
	go func() {
		allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)
		leader <- answer{allowed, unavailable}
	}()
	require.Eventually(t, func() bool { return requests.Load() == 1 }, 5*time.Second, time.Millisecond)

	waiterCtx := &observedDoneContext{Context: context.Background(), observed: make(chan struct{})}
	waiter := make(chan answer, 1)
	go func() {
		allowed, unavailable := c.CheckRoomJoin(waiterCtx, rdUser, rdRoom)
		waiter <- answer{allowed, unavailable}
	}()
	waitRoomMembershipSignal(t, waiterCtx.observed, "waiter did not join the flight")
	close(release)

	for name, ch := range map[string]chan answer{"leader": leader, "waiter": waiter} {
		select {
		case got := <-ch:
			assert.Equal(t, answer{allowed: false, unavailable: true}, got, name)
		case <-time.After(5 * time.Second):
			t.Fatalf("%s did not finish", name)
		}
	}
}

type statusOnlyAuth struct {
	allowed, unavailable bool
	canJoinCalls         atomic.Int32
}

func (a *statusOnlyAuth) CanJoinRoom(context.Context, string, string) bool {
	a.canJoinCalls.Add(1)
	return a.allowed
}
func (a *statusOnlyAuth) Invalidate(string, string) {}
func (a *statusOnlyAuth) CheckRoomJoin(context.Context, string, string) (bool, bool) {
	return a.allowed, a.unavailable
}

type refresherAuth struct {
	statusOnlyAuth
	refreshErr error
}

func (a *refresherAuth) RefreshRoomAuthorization(context.Context, string, string) (bool, error) {
	return a.allowed && a.refreshErr == nil, a.refreshErr
}

func TestAuthorizeRoomJoinStatusReportsAnUnavailableBackend(t *testing.T) {
	ctx := context.Background()

	t.Run("a status-aware client reports its own answer", func(t *testing.T) {
		h := setupTestHub()
		auth := &statusOnlyAuth{unavailable: true}
		h.authClient = auth

		allowed, refreshed, unavailable := h.authorizeRoomJoinStatus(ctx, rdUser, rdRoom, false)

		assert.False(t, allowed)
		assert.False(t, refreshed)
		assert.True(t, unavailable)
		assert.Zero(t, auth.canJoinCalls.Load())
	})

	t.Run("a plain client is only ever a denial", func(t *testing.T) {
		h := setupTestHub()
		h.authClient = &plainRoomAuth{}

		allowed, refreshed, unavailable := h.authorizeRoomJoinStatus(ctx, rdUser, rdRoom, false)

		assert.False(t, allowed)
		assert.False(t, refreshed)
		assert.False(t, unavailable)
	})

	t.Run("no client is a denial", func(t *testing.T) {
		h := setupTestHub()
		h.authClient = nil

		allowed, _, unavailable := h.authorizeRoomJoinStatus(ctx, rdUser, rdRoom, false)

		assert.False(t, allowed)
		assert.False(t, unavailable)
	})

	t.Run("a pending revocation refresh that cannot answer is unavailable", func(t *testing.T) {
		h := setupTestHub()
		h.authClient = &refresherAuth{refreshErr: errors.New("backend down")}

		allowed, refreshed, unavailable := h.authorizeRoomJoinStatus(ctx, rdUser, rdRoom, true)

		assert.False(t, allowed)
		assert.False(t, refreshed)
		assert.True(t, unavailable)
	})

	t.Run("a pending revocation refresh that answers is not", func(t *testing.T) {
		h := setupTestHub()
		h.authClient = &refresherAuth{statusOnlyAuth: statusOnlyAuth{allowed: true}}

		allowed, refreshed, unavailable := h.authorizeRoomJoinStatus(ctx, rdUser, rdRoom, true)

		assert.True(t, allowed)
		assert.True(t, refreshed)
		assert.False(t, unavailable)
	})

	t.Run("a pending refresh without a refresher is a denial", func(t *testing.T) {
		h := setupTestHub()
		h.authClient = &plainRoomAuth{}

		allowed, refreshed, unavailable := h.authorizeRoomJoinStatus(ctx, rdUser, rdRoom, true)

		assert.False(t, allowed)
		assert.False(t, refreshed)
		assert.False(t, unavailable)
	})
}

type plainRoomAuth struct{}

func (plainRoomAuth) CanJoinRoom(context.Context, string, string) bool { return false }
func (plainRoomAuth) Invalidate(string, string)                        {}

// The silent failure this guards against: the backend could not answer within
// the join, the hub logged an "unauthorized" join, and the socket stayed open but
// outside the room, so the member never received a live message. The socket must
// instead be closed for retry, and the next connection must join normally.
func TestBackendOutageDuringJoinClosesForRetryAndRejoins(t *testing.T) {
	var status atomic.Int32
	status.Store(http.StatusServiceUnavailable)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(int(status.Load()))
	}))
	t.Cleanup(server.Close)
	auth := mustNewTestAuthClient(t, server.URL, "", nil)
	auth.retryWait = noAuthRetryWait
	h := setupTestHub()
	h.authClient = auth
	t.Cleanup(h.Stop)
	first, socket := admissionSocket(t, h, "outage-join")

	sendText(t, socket, `{"type":"join","room":"`+rdRoom+`"}`)
	waitForRetryClose(t, socket)
	require.False(t, first.isInRoom(rdRoom))
	require.Equal(t, authLookupAttempts(auth), calls.Load(), "the backend was tried for the whole retry budget")

	status.Store(http.StatusOK)
	replacement, retrySocket := admissionSocket(t, h, "outage-rejoined")
	sendJoin(t, retrySocket, rdRoom)
	waitForJoin(t, replacement)
	require.True(t, replacement.isInRoom(rdRoom), "the reconnected socket must be in the room")
}

// A real denial still ends quietly: the socket stays open and is not asked to
// reconnect, because reconnecting would never change the answer.
func TestHealthyDenialDuringJoinDoesNotCloseTheSocket(t *testing.T) {
	server, calls := backendAnswer(t, http.StatusForbidden)
	auth := mustNewTestAuthClient(t, server.URL, "", nil)
	auth.retryWait = noAuthRetryWait
	h := setupTestHub()
	h.authClient = auth
	t.Cleanup(h.Stop)
	client, socket := admissionSocket(t, h, "denied-join")

	sendJoin(t, socket, rdRoom)
	waitForJoin(t, client)

	require.False(t, client.isInRoom(rdRoom))
	require.EqualValues(t, 1, calls.Load(), "a denial is final and is asked once")
}

// Only 403 and 404 answer "is this user in the room?". A limiter, a refused
// token or a proxy must not turn into a cached "not a participant".
func TestCheckRoomJoinTreatsEveryOtherStatusAsNoAnswer(t *testing.T) {
	for _, status := range []int{
		http.StatusUnauthorized, http.StatusTooManyRequests, http.StatusBadRequest,
		http.StatusTeapot, http.StatusBadGateway,
	} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			mr, rc := newMiniredisClient(t)
			var refuse atomic.Bool
			refuse.Store(true)
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				requests.Add(1)
				if refuse.Load() {
					w.WriteHeader(status)
					return
				}
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(server.Close)
			c := mustNewTestAuthClient(t, server.URL, "", rc)
			waits := recordedRetryWaits(c)

			allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)

			assert.False(t, allowed)
			assert.True(t, unavailable)
			assert.Equal(t, authLookupAttempts(c), requests.Load())
			assert.Equal(t, defaultAuthBackendRetryDelays, *waits)
			assertRoomAuthorizationNotCached(t, mr, c, rdUser, rdRoom)

			refuse.Store(false)
			allowed, unavailable = c.CheckRoomJoin(context.Background(), rdUser, rdRoom)

			assert.True(t, allowed, "the next lookup must ask again and be believed")
			assert.False(t, unavailable)
		})
	}
}

func TestCheckRoomJoinCachesANotFoundAnswerAsADenial(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)

	for range 2 {
		allowed, unavailable := c.CheckRoomJoin(context.Background(), rdUser, rdRoom)
		assert.False(t, allowed)
		assert.False(t, unavailable)
	}

	assert.EqualValues(t, 1, requests.Load())
}

// A wrong internal token refuses every join. It has to show in the log and in a
// metric instead of looking like a user with no rooms.
func TestARefusedInternalTokenIsCountedAndLogged(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	token := uuid.NewString()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, token, nil)
	c.retryWait = noAuthRetryWait
	refusals := AuthFailuresTotal.WithLabelValues("backend_token_rejected")
	before := testutil.ToFloat64(refusals)

	c.CanJoinRoom(context.Background(), rdUser, rdRoom)

	assert.InDelta(t, before+float64(authLookupAttempts(c)), testutil.ToFloat64(refusals), 0)
	output := logs.String()
	assert.Equal(t, int(authLookupAttempts(c)), strings.Count(output, "INTERNAL_AUTH_TOKEN"))
	assert.Contains(t, output, `"level":"ERROR"`)
	assert.NotContains(t, output, token)
}

// Lookups that failed together must not all come back at the same instant.
func TestAuthRetryWaitIsSpreadOverTheUpperHalfOfItsStep(t *testing.T) {
	const step = 100 * time.Millisecond
	seen := make(map[time.Duration]bool)
	minWait := step
	var maxWait time.Duration
	for range 200 {
		wait := jitteredAuthRetryDelay(step)
		require.GreaterOrEqual(t, wait, step/2)
		require.LessOrEqual(t, wait, step)
		if wait < minWait {
			minWait = wait
		}
		if wait > maxWait {
			maxWait = wait
		}
		seen[wait] = true
	}

	assert.Greater(t, len(seen), 1)
	assert.Less(t, minWait, step*3/4)
	assert.Greater(t, maxWait, step*3/4)
	assert.Zero(t, jitteredAuthRetryDelay(0))
}

func TestCheckRoomJoinCallerCancellationDoesNotTripCircuitBreaker(t *testing.T) {
	var block atomic.Bool
	block.Store(true)
	arrived := make(chan struct{}, 16)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if block.Load() {
			select {
			case arrived <- struct{}{}:
			case <-r.Context().Done():
			}
			<-r.Context().Done()
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	client := mustNewTestAuthClient(t, server.URL, "", nil)
	client.retryWait = func(ctx context.Context, _ time.Duration) error { return ctx.Err() }

	for range 11 {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			defer close(done)
			_, _ = client.CheckRoomJoin(ctx, rdUser, rdRoom)
		}()
		waitRoomMembershipSignal(t, arrived, "auth request did not reach backend")
		cancel()
		waitRoomMembershipSignal(t, done, "canceled CheckRoomJoin did not return")
	}

	block.Store(false)
	assert.Equal(t, gobreaker.StateClosed, client.cb.State())
	allowed, unavailable := client.CheckRoomJoin(context.Background(), rdUser, rdRoom)
	assert.True(t, allowed)
	assert.False(t, unavailable)
}

func TestCheckRoomJoinHealthyWaiterRetriesAfterCanceledLeader(t *testing.T) {
	started := make(chan struct{})
	var startedOnce sync.Once
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			startedOnce.Do(func() { close(started) })
			<-r.Context().Done()
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	c := mustNewTestAuthClient(t, server.URL, "", nil)
	c.retryWait = noAuthRetryWait

	type answer struct{ allowed, unavailable bool }
	leaderCtx, cancelLeader := context.WithCancel(context.Background())
	defer cancelLeader()
	leaderDone := make(chan answer, 1)
	go func() {
		allowed, unavailable := c.CheckRoomJoin(leaderCtx, rdUser, rdRoom)
		leaderDone <- answer{allowed, unavailable}
	}()
	waitRoomMembershipSignal(t, started, "leader request did not reach backend")

	waiterCtx := &observedDoneContext{Context: context.Background(), observed: make(chan struct{})}
	waiterDone := make(chan answer, 1)
	go func() {
		allowed, unavailable := c.CheckRoomJoin(waiterCtx, rdUser, rdRoom)
		waiterDone <- answer{allowed, unavailable}
	}()
	waitRoomMembershipSignal(t, waiterCtx.observed, "waiter did not join the flight")

	cancelLeader()

	select {
	case got := <-leaderDone:
		assert.Equal(t, answer{allowed: false, unavailable: false}, got, "canceled leader")
	case <-time.After(5 * time.Second):
		t.Fatal("leader did not finish")
	}
	select {
	case got := <-waiterDone:
		assert.Equal(t, answer{allowed: true, unavailable: false}, got, "healthy waiter")
	case <-time.After(5 * time.Second):
		t.Fatal("waiter did not finish")
	}
}
