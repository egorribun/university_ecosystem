package hub

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/google/uuid"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type callbackHook struct {
	onCmd      func(ctx context.Context, cmd goredis.Cmder) error
	onPipeline func(ctx context.Context, cmds []goredis.Cmder) error
}

func (callbackHook) DialHook(next goredis.DialHook) goredis.DialHook { return next }

func (h callbackHook) ProcessHook(next goredis.ProcessHook) goredis.ProcessHook {
	return func(ctx context.Context, cmd goredis.Cmder) error {
		if h.onCmd != nil {
			if err := h.onCmd(ctx, cmd); err != nil {
				return err
			}
		}
		return next(ctx, cmd)
	}
}

func (h callbackHook) ProcessPipelineHook(next goredis.ProcessPipelineHook) goredis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []goredis.Cmder) error {
		if h.onPipeline != nil {
			if err := h.onPipeline(ctx, cmds); err != nil {
				return err
			}
		}
		return next(ctx, cmds)
	}
}

func hasPipelineCmd(cmds []goredis.Cmder, name string) bool {
	for _, cmd := range cmds {
		if cmd.Name() == name {
			return true
		}
	}
	return false
}

type scriptedPresenceReporter struct {
	RoomAuthClient
	mu      sync.Mutex
	results []error
	ctxSeen []context.Context
	calls   int
}

func (r *scriptedPresenceReporter) ReportPresence(ctx context.Context, _ []PresenceChange) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ctxSeen = append(r.ctxSeen, ctx)
	idx := r.calls
	r.calls++
	if idx < len(r.results) {
		return r.results[idx]
	}
	return nil
}

type errReadCloser struct {
	payload    string
	readCalled bool
	readErr    error
	closed     bool
	closeErr   error
}

func (b *errReadCloser) Read(p []byte) (int, error) {
	b.readCalled = true
	n := copy(p, b.payload)
	b.payload = b.payload[n:]
	return n, b.readErr
}

func (b *errReadCloser) Close() error {
	b.closed = true
	return b.closeErr
}

func TestPresenceBatchSizeLiteralBoundsFlushAndReap(t *testing.T) {
	store := miniredis.RunT(t)
	rdb := presenceRedis(t, store.Addr())
	reporter := &recordingReporter{}
	tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedToThisHub)
	require.NotNil(t, tracker)
	for range 201 {
		tracker.mark(uuid.NewString(), "")
	}

	tracker.flush(context.Background())

	assert.Equal(t, []int{200, 1}, reporter.sizes())

	reapStore := miniredis.RunT(t)
	expired := float64(time.Now().Add(-time.Minute).UnixMilli())
	for i := range 201 {
		_, err := reapStore.ZAdd(presenceTestIndexKey, expired, "expired-"+strconv.Itoa(i))
		require.NoError(t, err)
	}
	reapReporter := &recordingReporter{}
	reapTracker := newPresenceTracker(presenceRedis(t, reapStore.Addr()), reapReporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
	require.NotNil(t, reapTracker)

	reapTracker.reap(context.Background())

	assert.Equal(t, []int{200, 1}, reapReporter.sizes())
}

func TestPresenceNilLoggerFallsBackToSlogDefault(t *testing.T) {
	logs := &syncedBuffer{}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	rdb := presenceRedis(t, miniredis.RunT(t).Addr())
	tracker := newPresenceTracker(rdb, nil, nil, connectedToThisHub)
	require.NotNil(t, tracker)

	require.NotPanics(t, func() {
		tracker.noteRedis(context.Background(), errors.New("record lost"))
	})
	assert.Contains(t, logs.String(), "Presence record unavailable")
}

func TestPresenceEmptySessionIDDoesNotEmitBogusReport(t *testing.T) {
	rdb := presenceRedis(t, miniredis.RunT(t).Addr())
	reporter := &recordingReporter{}
	tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
	require.NotNil(t, tracker)
	tracker.mark(uuid.NewString(), "")

	tracker.flush(context.Background())

	assert.Empty(t, reporter.sizes())
}

func TestPresenceKeepMergesConcurrentSessionsAndRetriedBatch(t *testing.T) {
	t.Run("multiple marks before flush", func(t *testing.T) {
		rdb := presenceRedis(t, miniredis.RunT(t).Addr())
		reporter := &recordingReporter{}
		tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
		require.NotNil(t, tracker)
		userID := uuid.NewString()
		tracker.mark(userID, "session-b")
		tracker.mark(userID, "session-a")

		tracker.flush(context.Background())

		require.Equal(t, []int{1}, reporter.sizes())
		assert.Equal(t, []PresenceChange{{
			UserID:     userID,
			SessionIDs: []string{"session-a", "session-b"},
			Connected:  false,
		}}, reporter.batches[0])
	})

	t.Run("mark during failed write survives keep", func(t *testing.T) {
		store := miniredis.RunT(t)
		rdb := presenceRedis(t, store.Addr())
		reporter := &recordingReporter{}
		tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
		require.NotNil(t, tracker)
		userID := uuid.NewString()
		_, err := store.ZAdd(presenceTestIndexKey, float64(time.Now().Add(time.Minute).UnixMilli()), userID)
		require.NoError(t, err)
		var failOnce atomic.Bool
		failOnce.Store(true)
		rdb.AddHook(callbackHook{
			onCmd: func(_ context.Context, cmd goredis.Cmder) error {
				if cmd.Name() == "zrem" && failOnce.CompareAndSwap(true, false) {
					tracker.mark(userID, "session-b")
					return errScriptedRedis
				}
				return nil
			},
		})
		tracker.mark(userID, "session-a")

		tracker.flush(context.Background())
		assert.Empty(t, reporter.sizes())

		tracker.flush(context.Background())
		require.Equal(t, []int{1}, reporter.sizes())
		assert.Equal(t, []PresenceChange{{
			UserID:     userID,
			SessionIDs: []string{"session-a", "session-b"},
			Connected:  false,
		}}, reporter.batches[0])
	})
}

func TestPresenceStartAndCloseOutliveCanceledContext(t *testing.T) {
	type pipelineCtxSnapshot struct {
		err         error
		hasDeadline bool
		remaining   time.Duration
	}

	t.Run("start ignores caller cancellation", func(t *testing.T) {
		store := miniredis.RunT(t)
		rdb := presenceRedis(t, store.Addr())
		hookCtxCh := make(chan pipelineCtxSnapshot, 1)
		rdb.AddHook(callbackHook{
			onPipeline: func(ctx context.Context, cmds []goredis.Cmder) error {
				if !hasPipelineCmd(cmds, "zadd") && !hasPipelineCmd(cmds, "zrem") {
					return nil
				}
				deadline, ok := ctx.Deadline()
				snap := pipelineCtxSnapshot{err: ctx.Err(), hasDeadline: ok}
				if ok {
					snap.remaining = time.Until(deadline)
				}
				select {
				case hookCtxCh <- snap:
				default:
				}
				return nil
			},
		})
		connectedCh := make(chan struct{}, 1)
		reporter := &recordingReporter{}
		tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), func(ids []string) []bool {
			select {
			case connectedCh <- struct{}{}:
			default:
			}
			return connectedToThisHub(ids)
		})
		require.NotNil(t, tracker)
		tracker.reapEvery = time.Hour

		canceled, cancel := context.WithCancel(context.Background())
		cancel()
		tracker.start(canceled)
		t.Cleanup(func() { tracker.close(context.Background()) })
		tracker.mark(uuid.NewString(), uuid.NewString())

		select {
		case <-connectedCh:
		case <-time.After(presenceWait):
			t.Fatal("worker did not flush after start with canceled context")
		}
		select {
		case snap := <-hookCtxCh:
			assert.NoError(t, snap.err)
		case <-time.After(presenceWait):
			t.Fatal("worker did not execute Redis pipeline")
		}
	})

	t.Run("close flushes with non-canceled bounded deadline", func(t *testing.T) {
		store := miniredis.RunT(t)
		rdb := presenceRedis(t, store.Addr())
		hookCtxCh := make(chan pipelineCtxSnapshot, 1)
		rdb.AddHook(callbackHook{
			onPipeline: func(ctx context.Context, cmds []goredis.Cmder) error {
				if !hasPipelineCmd(cmds, "zadd") && !hasPipelineCmd(cmds, "zrem") {
					return nil
				}
				deadline, ok := ctx.Deadline()
				snap := pipelineCtxSnapshot{err: ctx.Err(), hasDeadline: ok}
				if ok {
					snap.remaining = time.Until(deadline)
				}
				select {
				case hookCtxCh <- snap:
				default:
				}
				return nil
			},
		})
		reporter := &recordingReporter{}
		tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
		require.NotNil(t, tracker)
		tracker.reapEvery = time.Hour
		userID, sessionID := uuid.NewString(), uuid.NewString()
		_, err := store.ZAdd(presenceTestUserKey+userID, float64(time.Now().Add(time.Minute).UnixMilli()), tracker.instance)
		require.NoError(t, err)
		_, err = store.ZAdd(presenceTestIndexKey, float64(time.Now().Add(time.Minute).UnixMilli()), userID)
		require.NoError(t, err)

		tracker.start(context.Background())
		// Seed pending directly without waking the worker so close performs the flush.
		tracker.keep(map[string]map[string]struct{}{userID: {sessionID: {}}})
		canceled, cancel := context.WithCancel(context.Background())
		cancel()

		tracker.close(canceled)

		select {
		case snap := <-hookCtxCh:
			assert.NoError(t, snap.err)
			require.True(t, snap.hasDeadline)
			assert.Greater(t, snap.remaining, time.Second)
			assert.LessOrEqual(t, snap.remaining, 2*time.Second)
		default:
			t.Fatal("close did not execute final Redis pipeline")
		}
		assert.False(t, store.Exists(presenceTestIndexKey))
		require.Equal(t, []int{1}, reporter.sizes())
		assert.Equal(t, []PresenceChange{{UserID: userID, SessionIDs: []string{sessionID}, Connected: false}}, reporter.batches[0])
	})
}

func TestPresenceFlushStopsWhenContextIsCanceled(t *testing.T) {
	rdb := presenceRedis(t, miniredis.RunT(t).Addr())
	var redisOps atomic.Int32
	rdb.AddHook(callbackHook{
		onPipeline: func(_ context.Context, cmds []goredis.Cmder) error {
			if hasPipelineCmd(cmds, "zadd") || hasPipelineCmd(cmds, "zrem") {
				redisOps.Add(1)
			}
			return nil
		},
	})
	reporter := &recordingReporter{}
	tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedToThisHub)
	require.NotNil(t, tracker)
	userID := uuid.NewString()
	tracker.mark(userID, "session-1")

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	tracker.flush(canceled)

	assert.Zero(t, redisOps.Load())
	assert.Empty(t, reporter.sizes())
	assert.Contains(t, tracker.pending, userID)
}

func TestPresenceOperationDeadlinesMatchContract(t *testing.T) {
	store := miniredis.RunT(t)
	rdb := presenceRedis(t, store.Addr())
	var writeRemaining, reapRemaining time.Duration
	var recordNext atomic.Int32
	rdb.AddHook(callbackHook{
		onCmd: func(ctx context.Context, cmd goredis.Cmder) error {
			if cmd.Name() == "zrange" && recordNext.Load() == 2 {
				deadline, ok := ctx.Deadline()
				require.True(t, ok)
				reapRemaining = time.Until(deadline)
			}
			return nil
		},
		onPipeline: func(ctx context.Context, cmds []goredis.Cmder) error {
			if recordNext.Load() == 1 && hasPipelineCmd(cmds, "zadd") {
				deadline, ok := ctx.Deadline()
				require.True(t, ok)
				writeRemaining = time.Until(deadline)
			}
			return nil
		},
	})
	reporter := &scriptedPresenceReporter{}
	tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedToThisHub)
	require.NotNil(t, tracker)

	recordNext.Store(1)
	userID := uuid.NewString()
	_, err := tracker.write(context.Background(), map[string]map[string]struct{}{userID: {"s1": {}}})
	require.NoError(t, err)
	assert.Greater(t, writeRemaining, time.Second)
	assert.LessOrEqual(t, writeRemaining, 2*time.Second)

	recordNext.Store(2)
	_, err = tracker.claimExpired(context.Background())
	require.NoError(t, err)
	assert.Greater(t, reapRemaining, time.Second)
	assert.LessOrEqual(t, reapRemaining, 2*time.Second)

	tracker.report(context.Background(), []PresenceChange{{UserID: userID, SessionIDs: []string{}, Connected: true}})
	require.Len(t, reporter.ctxSeen, 1)
	deadline, ok := reporter.ctxSeen[0].Deadline()
	require.True(t, ok)
	reportRemaining := time.Until(deadline)
	assert.Greater(t, reportRemaining, 2*time.Second)
	assert.LessOrEqual(t, reportRemaining, 3*time.Second)
}

func TestPresenceWriteScoreAndTTLMatchLifetime(t *testing.T) {
	store := miniredis.RunT(t)
	rdb := presenceRedis(t, store.Addr())
	tracker := newPresenceTracker(rdb, nil, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedToThisHub)
	require.NotNil(t, tracker)
	tracker.lifetime = 30 * time.Second
	userID := uuid.NewString()

	before := time.Now().Add(tracker.lifetime).UnixMilli()
	_, err := tracker.write(context.Background(), map[string]map[string]struct{}{userID: {"s1": {}}})
	require.NoError(t, err)
	after := time.Now().Add(tracker.lifetime).UnixMilli()

	ttl, err := rdb.PTTL(context.Background(), presenceTestUserKey+userID).Result()
	require.NoError(t, err)
	assert.Greater(t, ttl, 28*time.Second)
	assert.LessOrEqual(t, ttl, 30*time.Second)

	score, err := rdb.ZScore(context.Background(), presenceTestUserKey+userID, tracker.instance).Result()
	require.NoError(t, err)
	assert.GreaterOrEqual(t, score, float64(before))
	assert.LessOrEqual(t, score, float64(after))
}

func TestPresenceWriteNeverLowersIndexScore(t *testing.T) {
	store := miniredis.RunT(t)
	rdb := presenceRedis(t, store.Addr())
	tracker := newPresenceTracker(rdb, nil, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedToThisHub)
	require.NotNil(t, tracker)
	tracker.lifetime = time.Second
	userID := uuid.NewString()
	future := time.Now().Add(10 * time.Minute).UnixMilli()
	_, err := store.ZAdd(presenceTestIndexKey, float64(future), userID)
	require.NoError(t, err)

	_, err = tracker.write(context.Background(), map[string]map[string]struct{}{userID: {"s1": {}}})
	require.NoError(t, err)

	score, err := rdb.ZScore(context.Background(), presenceTestIndexKey, userID).Result()
	require.NoError(t, err)
	assert.Equal(t, float64(future), score)
}

func TestPresenceWriteIgnoresExpiredOtherInstance(t *testing.T) {
	store := miniredis.RunT(t)
	rdb := presenceRedis(t, store.Addr())
	tracker := newPresenceTracker(rdb, nil, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
	require.NotNil(t, tracker)
	userID := uuid.NewString()
	_, err := store.ZAdd(presenceTestUserKey+userID, float64(time.Now().Add(-time.Minute).UnixMilli()), "dead-hub")
	require.NoError(t, err)
	_, err = store.ZAdd(presenceTestUserKey+userID, float64(time.Now().Add(time.Minute).UnixMilli()), tracker.instance)
	require.NoError(t, err)
	_, err = store.ZAdd(presenceTestIndexKey, float64(time.Now().Add(time.Minute).UnixMilli()), userID)
	require.NoError(t, err)

	_, err = tracker.write(context.Background(), map[string]map[string]struct{}{userID: {"s1": {}}})
	require.NoError(t, err)

	assert.False(t, store.Exists(presenceTestIndexKey))
}

func TestPresenceReapStopsWhenContextIsCanceled(t *testing.T) {
	store := miniredis.RunT(t)
	userID := uuid.NewString()
	_, err := store.ZAdd(presenceTestIndexKey, float64(time.Now().Add(-time.Minute).UnixMilli()), userID)
	require.NoError(t, err)
	reporter := &recordingReporter{}
	rdb := presenceRedis(t, store.Addr())
	var zrangeCalls atomic.Int32
	rdb.AddHook(callbackHook{onCmd: func(_ context.Context, cmd goredis.Cmder) error {
		if strings.EqualFold(cmd.Name(), "zrange") {
			zrangeCalls.Add(1)
		}
		return nil
	}})
	tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
	require.NotNil(t, tracker)

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	tracker.reap(canceled)

	assert.Zero(t, zrangeCalls.Load())
	assert.Empty(t, reporter.sizes())
	members, err := store.ZMembers(presenceTestIndexKey)
	require.NoError(t, err)
	assert.Equal(t, []string{userID}, members)
}

func TestPresenceClaimExpiredIgnoresFutureIndexEntry(t *testing.T) {
	store := miniredis.RunT(t)
	userID := uuid.NewString()
	_, err := store.ZAdd(presenceTestIndexKey, float64(time.Now().Add(time.Minute).UnixMilli()), userID)
	require.NoError(t, err)
	tracker := newPresenceTracker(presenceRedis(t, store.Addr()), nil, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
	require.NotNil(t, tracker)

	changes, err := tracker.claimExpired(context.Background())

	require.NoError(t, err)
	assert.Empty(t, changes)
	members, err := store.ZMembers(presenceTestIndexKey)
	require.NoError(t, err)
	assert.Equal(t, []string{userID}, members)
}

func TestPresenceClaimExpiredReapsEntryWithExpiredScore(t *testing.T) {
	store := miniredis.RunT(t)
	userID := uuid.NewString()
	expired := float64(time.Now().Add(-time.Minute).UnixMilli())
	_, err := store.ZAdd(presenceTestIndexKey, expired, userID)
	require.NoError(t, err)
	_, err = store.ZAdd(presenceTestUserKey+userID, expired, "dead-hub")
	require.NoError(t, err)
	tracker := newPresenceTracker(presenceRedis(t, store.Addr()), nil, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
	require.NotNil(t, tracker)

	changes, err := tracker.claimExpired(context.Background())

	require.NoError(t, err)
	assert.Equal(t, []PresenceChange{{UserID: userID, SessionIDs: []string{}}}, changes)
	assert.False(t, store.Exists(presenceTestIndexKey))
}

func TestPresenceClaimExpiredKeepsUserWithLiveEntry(t *testing.T) {
	store := miniredis.RunT(t)
	userID := uuid.NewString()
	_, err := store.ZAdd(presenceTestIndexKey, float64(time.Now().Add(-time.Minute).UnixMilli()), userID)
	require.NoError(t, err)
	_, err = store.ZAdd(presenceTestUserKey+userID, float64(time.Now().Add(time.Minute).UnixMilli()), "live-hub")
	require.NoError(t, err)
	tracker := newPresenceTracker(presenceRedis(t, store.Addr()), nil, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
	require.NotNil(t, tracker)

	changes, err := tracker.claimExpired(context.Background())

	require.NoError(t, err)
	assert.Empty(t, changes)
	members, err := store.ZMembers(presenceTestIndexKey)
	require.NoError(t, err)
	assert.Equal(t, []string{userID}, members)
}

func TestPresenceClaimExpiredSkipsAlreadyClaimedUser(t *testing.T) {
	store := miniredis.RunT(t)
	userID := uuid.NewString()
	_, err := store.ZAdd(presenceTestIndexKey, float64(time.Now().Add(-time.Minute).UnixMilli()), userID)
	require.NoError(t, err)
	rdb := presenceRedis(t, store.Addr())
	rdb.AddHook(callbackHook{
		onPipeline: func(_ context.Context, cmds []goredis.Cmder) error {
			for _, cmd := range cmds {
				if cmd.Name() == "zrem" {
					if _, zremErr := store.ZRem(presenceTestIndexKey, userID); zremErr != nil {
						return zremErr
					}
					break
				}
			}
			return nil
		},
	})
	tracker := newPresenceTracker(rdb, nil, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedElsewhere)
	require.NotNil(t, tracker)

	changes, err := tracker.claimExpired(context.Background())

	require.NoError(t, err)
	assert.Empty(t, changes)
}

func TestPresenceOutageLogsResetAcrossRepeatedCycles(t *testing.T) {
	logs := &syncedBuffer{}
	logger := slog.New(slog.NewTextHandler(logs, nil))
	rdb := presenceRedis(t, miniredis.RunT(t).Addr())
	outage := errors.New("temporary outage")
	reporter := &scriptedPresenceReporter{results: []error{outage, outage, nil, nil, outage}}
	tracker := newPresenceTracker(rdb, reporter, logger, connectedToThisHub)
	require.NotNil(t, tracker)
	ctx := context.Background()

	for _, err := range []error{outage, outage, nil, nil, outage} {
		tracker.noteRedis(ctx, err)
	}
	assert.Equal(t, 2, strings.Count(logs.String(), "Presence record unavailable"))
	assert.Equal(t, 1, strings.Count(logs.String(), "Presence record available again"))

	change := []PresenceChange{{UserID: uuid.NewString(), SessionIDs: []string{}, Connected: true}}
	for range 5 {
		tracker.report(ctx, change)
	}
	assert.Equal(t, 2, strings.Count(logs.String(), "Presence report to the backend failed"))
	assert.Equal(t, 1, strings.Count(logs.String(), "Presence reports reach the backend again"))
}

func TestPresenceReportSkipsEmptyChanges(t *testing.T) {
	rdb := presenceRedis(t, miniredis.RunT(t).Addr())
	reporter := &recordingReporter{}
	tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedToThisHub)
	require.NotNil(t, tracker)

	tracker.report(context.Background(), nil)
	tracker.report(context.Background(), []PresenceChange{})

	assert.Empty(t, reporter.sizes())
}

func TestReportPresenceHeadersAndStatusContract(t *testing.T) {
	var gotContentType string
	var gotTokenPresent bool
	var status atomic.Int32
	status.Store(http.StatusOK)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotContentType = r.Header.Get("Content-Type")
		_, gotTokenPresent = r.Header["X-Internal-Token"]
		w.WriteHeader(int(status.Load()))
	}))
	t.Cleanup(server.Close)
	client := &InternalAPIAuthClient{baseURL: server.URL, httpClient: server.Client()}
	changes := []PresenceChange{{UserID: uuid.NewString(), SessionIDs: []string{}, Connected: true}}

	err := client.ReportPresence(context.Background(), changes)
	assert.EqualError(t, err, "presence backend returned HTTP 200")
	assert.Equal(t, "application/json", gotContentType)
	assert.False(t, gotTokenPresent)

	status.Store(http.StatusCreated)
	err = client.ReportPresence(context.Background(), changes)
	assert.EqualError(t, err, "presence backend returned HTTP 201")
}

func TestReportPresenceDrainsAndJoinsBodyErrors(t *testing.T) {
	drainErr := errors.New("drain failure")
	closeErr := errors.New("close failure")
	body := &errReadCloser{payload: "chunk", readErr: drainErr, closeErr: closeErr}
	original := authHTTPDoFunc
	t.Cleanup(func() { authHTTPDoFunc = original })
	authHTTPDoFunc = func(*http.Client, *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusNoContent, Body: body}, nil
	}
	client := &InternalAPIAuthClient{baseURL: "http://backend.test", httpClient: http.DefaultClient}

	err := client.ReportPresence(context.Background(), []PresenceChange{{UserID: uuid.NewString(), SessionIDs: []string{}}})

	assert.True(t, body.readCalled)
	assert.True(t, body.closed)
	assert.ErrorIs(t, err, drainErr)
	assert.ErrorIs(t, err, closeErr)
}

func TestPresenceDeliverAcceptsMaxAudienceBoundary(t *testing.T) {
	viewer := uuid.NewString()
	subject := uuid.NewString()
	client := &Client{Send: make(chan []byte, 4)}
	h := &Hub{
		Logger:          slog.New(slog.NewTextHandler(io.Discard, nil)),
		internalSecret:  presenceTestSecret,
		clientsByUserID: map[string]map[*Client]struct{}{viewer: {client: {}}},
	}
	audience := make([]string, 500)
	audience[0] = viewer
	for i := 1; i < len(audience); i++ {
		audience[i] = uuid.NewString()
	}

	h.deliverPresence(context.Background(), presenceMessage(t, signedPresence{
		Active:   true,
		Audience: audience,
		LastSeen: "2026-12-27T18:00:00Z",
		UserID:   subject,
	}, presenceTestSecret).Data)
	require.Len(t, queued(client), 1)

	h.deliverPresence(context.Background(), presenceMessage(t, signedPresence{
		Active:   true,
		Audience: []string{viewer},
		LastSeen: "2026-12-27T18:00:01Z",
		UserID:   strings.ToUpper(subject),
	}, presenceTestSecret).Data)
	assert.Empty(t, queued(client))
}

func TestPresenceOvertakenBoundaryConditions(t *testing.T) {
	h := &Hub{}
	userID := uuid.NewString()
	base := time.Date(2026, 12, 27, 18, 0, 5, 0, time.UTC)

	assert.False(t, h.presenceOvertaken(userID, base.Format(time.RFC3339Nano)))
	assert.False(t, h.presenceOvertaken(userID, base.Format(time.RFC3339Nano)))
	assert.True(t, h.presenceOvertaken(userID, base.Add(-time.Minute+time.Nanosecond).Format(time.RFC3339Nano)))
	assert.False(t, h.presenceOvertaken(userID, base.Add(-time.Minute).Format(time.RFC3339Nano)))
}

func TestPresenceOvertakenUpdatesAnchorAfterClockJumpBack(t *testing.T) {
	h := &Hub{}
	userID := uuid.NewString()

	assert.False(t, h.presenceOvertaken(userID, "2026-12-27T18:00:06Z"))
	assert.False(t, h.presenceOvertaken(userID, "2026-12-27T17:00:00Z"))
	assert.True(t, h.presenceOvertaken(userID, "2026-12-27T16:59:59Z"))
}

func TestPresenceStampMapResetsAtExactCapacity(t *testing.T) {
	base := time.Date(2026, 12, 27, 18, 0, 5, 0, time.UTC)
	stamps := make(map[string]time.Time, presenceStampCapacity)
	userA := "user-a"
	stamps[userA] = base
	for i := range 99_998 {
		stamps["filler-"+strconv.Itoa(i)] = base
	}
	h := &Hub{presenceStamps: stamps}

	// Inserting entry 100,000 must keep existing entries intact.
	assert.False(t, h.presenceOvertaken("user-b", base.Format(time.RFC3339Nano)))
	assert.True(t, h.presenceOvertaken(userA, base.Add(-time.Second).Format(time.RFC3339Nano)))

	// Inserting entry 100,001 clears the full map before recording the new user.
	assert.False(t, h.presenceOvertaken("user-c", base.Format(time.RFC3339Nano)))
	assert.False(t, h.presenceOvertaken(userA, base.Add(-time.Second).Format(time.RFC3339Nano)))
}
