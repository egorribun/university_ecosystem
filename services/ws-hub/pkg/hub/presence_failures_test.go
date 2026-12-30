package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/google/uuid"
	"github.com/nats-io/nats.go"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// failingRedis refuses one command, alone or as part of a pipeline.
type failingRedis struct {
	command   string
	pipelined bool
}

var errScriptedRedis = errors.New("scripted redis failure")

func (failingRedis) DialHook(next goredis.DialHook) goredis.DialHook { return next }

func (f failingRedis) ProcessHook(next goredis.ProcessHook) goredis.ProcessHook {
	return func(ctx context.Context, cmd goredis.Cmder) error {
		if !f.pipelined && cmd.Name() == f.command {
			return errScriptedRedis
		}
		return next(ctx, cmd)
	}
}

func (f failingRedis) ProcessPipelineHook(next goredis.ProcessPipelineHook) goredis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []goredis.Cmder) error {
		for _, cmd := range cmds {
			if f.pipelined && cmd.Name() == f.command {
				return errScriptedRedis
			}
		}
		return next(ctx, cmds)
	}
}

type recordingReporter struct {
	RoomAuthClient
	mu      sync.Mutex
	batches [][]PresenceChange
}

func (r *recordingReporter) ReportPresence(_ context.Context, changes []PresenceChange) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.batches = append(r.batches, changes)
	return nil
}

func (r *recordingReporter) sizes() []int {
	r.mu.Lock()
	defer r.mu.Unlock()
	sizes := make([]int, len(r.batches))
	for i, batch := range r.batches {
		sizes[i] = len(batch)
	}
	return sizes
}

func presenceRedis(t *testing.T, addr string) *goredis.Client {
	t.Helper()
	rdb := goredis.NewClient(&goredis.Options{Addr: addr, MaxRetries: -1})
	t.Cleanup(func() { assert.NoError(t, rdb.Close()) })
	return rdb
}

func connectedToThisHub(userIDs []string) []bool {
	connected := make([]bool, len(userIDs))
	for i := range connected {
		connected[i] = true
	}
	return connected
}

func connectedElsewhere(userIDs []string) []bool { return make([]bool, len(userIDs)) }

func TestPresenceWithoutRedisDoesNothing(t *testing.T) {
	tracker := newPresenceTracker(nil, &recordingReporter{}, slog.Default(), connectedToThisHub)
	require.Nil(t, tracker)

	assert.NotPanics(t, func() {
		tracker.start(context.Background())
		tracker.mark(uuid.NewString(), uuid.NewString())
		tracker.close(context.Background())
	})
}

func TestPresenceWorkerStartsAndStopsOnce(t *testing.T) {
	rdb := presenceRedis(t, miniredis.RunT(t).Addr())

	closedEarly := newPresenceTracker(rdb, nil, nil, connectedToThisHub)
	require.NotNil(t, closedEarly)
	closedEarly.close(context.Background())
	closedEarly.start(context.Background())
	closedEarly.close(context.Background())
	assert.Nil(t, closedEarly.quit, "a closed tracker starts no worker")

	tracker := newPresenceTracker(rdb, nil, nil, connectedToThisHub)
	require.NotNil(t, tracker)
	tracker.mark("", uuid.NewString())
	assert.Empty(t, tracker.pending, "a connection without a person is not recorded")
	tracker.start(context.Background())
	done := tracker.done
	tracker.start(context.Background())
	assert.Equal(t, done, tracker.done, "one worker")
	tracker.close(context.Background())
	tracker.close(context.Background())
}

func TestPresenceWritesABacklogInBatches(t *testing.T) {
	rdb := presenceRedis(t, miniredis.RunT(t).Addr())
	reporter := &recordingReporter{}
	tracker := newPresenceTracker(rdb, reporter, slog.Default(), connectedToThisHub)
	require.NotNil(t, tracker)
	for range presenceBatchSize + 1 {
		tracker.mark(uuid.NewString(), "")
	}

	tracker.flush(context.Background())

	assert.Equal(t, []int{presenceBatchSize, 1}, reporter.sizes())
	assert.Equal(t, int64(presenceBatchSize+1), rdb.ZCard(context.Background(), presenceTestIndexKey).Val())
}

func TestPresenceKeepsAChangeThatRedisRefused(t *testing.T) {
	store := miniredis.RunT(t)
	rdb := presenceRedis(t, store.Addr())
	rdb.AddHook(failingRedis{command: "zrem"})
	reporter := &recordingReporter{}
	tracker := newPresenceTracker(rdb, reporter, slog.Default(), connectedElsewhere)
	require.NotNil(t, tracker)
	userID, sessionID := uuid.NewString(), uuid.NewString()
	tracker.mark(userID, sessionID)

	tracker.flush(context.Background())

	assert.Empty(t, reporter.sizes())
	assert.Contains(t, tracker.pending, userID)
	assert.Contains(t, tracker.pending[userID], sessionID)
}

func TestPresenceReapSurvivesEveryRedisFailure(t *testing.T) {
	for name, failure := range map[string]failingRedis{
		"reading the index":   {command: "zrange"},
		"reading the entries": {command: "zcount", pipelined: true},
		"claiming":            {command: "zrem", pipelined: true},
	} {
		t.Run(name, func(t *testing.T) {
			store := miniredis.RunT(t)
			expired := float64(time.Now().Add(-time.Minute).UnixMilli())
			userID := uuid.NewString()
			_, err := store.ZAdd(presenceTestIndexKey, expired, userID)
			require.NoError(t, err)
			rdb := presenceRedis(t, store.Addr())
			rdb.AddHook(failure)
			reporter := &recordingReporter{}
			tracker := newPresenceTracker(rdb, reporter, slog.Default(), connectedElsewhere)
			require.NotNil(t, tracker)

			tracker.reap(context.Background())

			assert.Empty(t, reporter.sizes(), "nobody is reported gone")
			assert.True(t, tracker.redisDown)
			members, err := store.ZMembers(presenceTestIndexKey)
			require.NoError(t, err)
			assert.Equal(t, []string{userID}, members, "the next round finds the person again")
		})
	}
}

func TestPresenceReapsMoreThanOneBatch(t *testing.T) {
	store := miniredis.RunT(t)
	expired := float64(time.Now().Add(-time.Minute).UnixMilli())
	for i := range presenceBatchSize + 1 {
		_, err := store.ZAdd(presenceTestIndexKey, expired, "person-"+strconv.Itoa(i))
		require.NoError(t, err)
	}
	reporter := &recordingReporter{}
	tracker := newPresenceTracker(presenceRedis(t, store.Addr()), reporter, slog.Default(), connectedElsewhere)
	require.NotNil(t, tracker)

	tracker.reap(context.Background())

	assert.Equal(t, []int{presenceBatchSize, 1}, reporter.sizes())
}

func TestPresenceReportErrors(t *testing.T) {
	changes := []PresenceChange{{UserID: uuid.NewString(), SessionIDs: []string{}}}
	client := func(baseURL string) *InternalAPIAuthClient {
		return &InternalAPIAuthClient{baseURL: baseURL, httpClient: http.DefaultClient}
	}

	t.Run("encoding", func(t *testing.T) {
		original := hubJSONMarshalFunc
		t.Cleanup(func() { hubJSONMarshalFunc = original })
		hubJSONMarshalFunc = func(any) ([]byte, error) { return nil, errors.New("no encoding") }

		assert.ErrorContains(t, client("http://backend.test").ReportPresence(context.Background(), changes), "encode presence report")
	})
	t.Run("address", func(t *testing.T) {
		assert.Error(t, client("://backend").ReportPresence(context.Background(), changes))
	})
	transport := errors.New("no route")
	for name, answer := range map[string]struct {
		resp *http.Response
		err  error
		want string
	}{
		"transport": {err: transport, want: "no route"},
		"nothing":   {want: "nil response"},
		"no body":   {resp: &http.Response{StatusCode: http.StatusNoContent}, want: "nil response"},
	} {
		t.Run(name, func(t *testing.T) {
			original := authHTTPDoFunc
			t.Cleanup(func() { authHTTPDoFunc = original })
			authHTTPDoFunc = func(*http.Client, *http.Request) (*http.Response, error) { return answer.resp, answer.err }

			assert.ErrorContains(t, client("http://backend.test").ReportPresence(context.Background(), changes), answer.want)
		})
	}
}

func TestPresenceSubscriptionFailureLeavesTheHubRunning(t *testing.T) {
	original := coreNATSSubscribeFunc
	t.Cleanup(func() { coreNATSSubscribeFunc = original })
	coreNATSSubscribeFunc = func(*nats.Conn, string, nats.MsgHandler) (*nats.Subscription, error) {
		return nil, errors.New("no permission")
	}
	logs := &syncedBuffer{}
	h := &Hub{Logger: slog.New(slog.NewTextHandler(logs, nil))}

	h.subscribePresence(context.Background())

	assert.Empty(t, h.subs)
	assert.Contains(t, logs.String(), "live presence is unavailable")
}

func TestPresenceFrameThatCannotBeEncodedIsNotSent(t *testing.T) {
	logs := &syncedBuffer{}
	viewer := uuid.NewString()
	client := &Client{Send: make(chan []byte, 4)}
	h := &Hub{
		Logger:          slog.New(slog.NewTextHandler(logs, nil)),
		internalSecret:  presenceTestSecret,
		clientsByUserID: map[string]map[*Client]struct{}{viewer: {client: {}}},
	}
	message := presenceMessage(t, signedPresence{Audience: []string{viewer}, UserID: uuid.NewString()}, presenceTestSecret)
	original := hubJSONMarshalFunc
	t.Cleanup(func() { hubJSONMarshalFunc = original })
	hubJSONMarshalFunc = func(value any) ([]byte, error) {
		if _, frame := value.(presenceFrame); frame {
			return nil, errors.New("no encoding")
		}
		return json.Marshal(value)
	}

	h.deliverPresence(context.Background(), message.Data)

	assert.Empty(t, client.Send)
	assert.True(t, strings.Contains(logs.String(), "Failed to marshal presence frame"), logs.String())
}

type cancelAwareReporter struct {
	RoomAuthClient
	calls             atomic.Int32
	firstCallCanceled atomic.Bool
	enteredOnce       sync.Once
	entered           chan struct{}
	release           chan struct{}
}

func (r *cancelAwareReporter) ReportPresence(ctx context.Context, _ []PresenceChange) error {
	if r.calls.Add(1) == 1 {
		r.enteredOnce.Do(func() { close(r.entered) })
		select {
		case <-ctx.Done():
			r.firstCallCanceled.Store(true)
			return ctx.Err()
		case <-r.release:
			return errors.New("not canceled")
		}
	}
	return nil
}

func TestPresenceCloseCancelsInFlightWorkerFlush(t *testing.T) {
	rdb := presenceRedis(t, miniredis.RunT(t).Addr())
	reporter := &cancelAwareReporter{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	var releaseOnce sync.Once
	tracker := newPresenceTracker(rdb, reporter, slog.New(slog.NewTextHandler(io.Discard, nil)), connectedToThisHub)
	require.NotNil(t, tracker)
	t.Cleanup(func() {
		releaseOnce.Do(func() { close(reporter.release) })
		tracker.close(context.Background())
	})

	for range presenceBatchSize * 2 {
		tracker.mark(uuid.NewString(), "")
	}
	tracker.start(t.Context())

	select {
	case <-reporter.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("presence worker did not enter ReportPresence")
	}

	closed := make(chan struct{})
	go func() {
		defer close(closed)
		tracker.close(context.Background())
	}()

	select {
	case <-closed:
	case <-time.After(time.Second):
		releaseOnce.Do(func() { close(reporter.release) })
		<-closed
		t.Fatal("presenceTracker.close did not cancel in-flight worker flush")
	}

	assert.True(t, reporter.firstCallCanceled.Load())
}

func TestHandlePresencePanicRecoveryLogsIdentity(t *testing.T) {
	var logs bytes.Buffer
	h := &Hub{Logger: slog.New(slog.NewTextHandler(&logs, nil))}
	oldUnmarshal := hubJSONUnmarshalFunc
	t.Cleanup(func() { hubJSONUnmarshalFunc = oldUnmarshal })
	const canary = "presence-panic-secret-value"
	hubJSONUnmarshalFunc = func([]byte, any) error { panic(canary) }

	h.handlePresence(context.Background())(&nats.Msg{
		Subject: presenceSubject,
		Data:    []byte("{}"),
	})

	logged := logs.String()
	assert.Contains(t, logged, "callback=presence")
	assert.Contains(t, logged, "subject="+presenceSubject)
	assert.NotContains(t, logged, "callback=unknown")
	assert.NotContains(t, logged, canary)
}
