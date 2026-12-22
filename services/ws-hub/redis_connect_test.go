package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// fakeRedisSchedule replaces the retry clock and wait so a backoff schedule runs
// instantly: every wait advances the fake clock by exactly the requested time.
type fakeRedisSchedule struct {
	mu    sync.Mutex
	now   time.Time
	waits []time.Duration
	// onWait runs after the clock advanced; call is the 1-based wait number.
	onWait func(call int)
}

func installFakeRedisSchedule(t *testing.T) *fakeRedisSchedule {
	t.Helper()
	schedule := &fakeRedisSchedule{now: time.Unix(1_700_000_000, 0)}
	oldNow, oldSleep := redisRetryNow, redisRetrySleep
	t.Cleanup(func() { redisRetryNow, redisRetrySleep = oldNow, oldSleep })
	redisRetryNow = func() time.Time {
		schedule.mu.Lock()
		defer schedule.mu.Unlock()
		return schedule.now
	}
	redisRetrySleep = func(ctx context.Context, wait time.Duration) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		schedule.mu.Lock()
		schedule.now = schedule.now.Add(wait)
		schedule.waits = append(schedule.waits, wait)
		call := len(schedule.waits)
		onWait := schedule.onWait
		schedule.mu.Unlock()
		if onWait != nil {
			onWait(call)
		}
		return nil
	}
	return schedule
}

func (s *fakeRedisSchedule) recordedWaits() []time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]time.Duration(nil), s.waits...)
}

// gatedRedis serves a miniredis in memory behind a switch, so a Redis that is
// not up yet fails every dial exactly like a refused connection, without sockets
// or ports.
type gatedRedis struct {
	server  *miniredis.Miniredis
	up      atomic.Bool
	dials   atomic.Int32
	refused error
}

func newGatedRedis(t *testing.T) *gatedRedis {
	t.Helper()
	gate := &gatedRedis{
		server:  miniredis.NewMiniRedis(),
		refused: &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connect: connection refused")},
	}
	t.Cleanup(gate.server.Close)
	return gate
}

// configure points options at the gate. One dial per command and no command
// retries: the pool's own retries would hide the schedule under test.
func (g *gatedRedis) configure(options *redis.Options) *redis.Options {
	options.MaxRetries = -1
	options.DialerRetries = 1
	options.Dialer = func(context.Context, string, string) (net.Conn, error) {
		g.dials.Add(1)
		if !g.up.Load() {
			return nil, g.refused
		}
		return g.server.Dial()
	}
	return options
}

func (g *gatedRedis) client(t *testing.T, options redis.Options) *redis.Client {
	t.Helper()
	options.Addr = "127.0.0.1:6379"
	client := redis.NewClient(g.configure(&options))
	t.Cleanup(func() { assert.NoError(t, client.Close()) })
	return client
}

// install routes every client the bootstrap builds through the gate, so the
// bootstrap runs against the in-memory server and never opens a real port. The
// caller owns, and closes, the clients it receives.
func (g *gatedRedis) install(t *testing.T) {
	t.Helper()
	old := newRedisClientFunc
	t.Cleanup(func() { newRedisClientFunc = old })
	newRedisClientFunc = func(options *redis.Options) *redis.Client {
		return redis.NewClient(g.configure(options))
	}
}

func recordingLogger() (*slog.Logger, *bytes.Buffer) {
	var logs bytes.Buffer
	return slog.New(slog.NewJSONHandler(&logs, nil)), &logs
}

func fixedRandomBytes(value byte) func([]byte) (int, error) {
	return func(buffer []byte) (int, error) {
		for index := range buffer {
			buffer[index] = value
		}
		return len(buffer), nil
	}
}

func TestRedisConnectPolicyDelayDoublesAndStaysBounded(t *testing.T) {
	policy := redisConnectPolicy{Base: time.Second, Max: 8 * time.Second}
	oldRead := cryptoRandReadFunc
	t.Cleanup(func() { cryptoRandReadFunc = oldRead })

	cases := []struct {
		attempt int
		low     time.Duration
		high    time.Duration
	}{
		{attempt: 1, low: 750 * time.Millisecond, high: 1250 * time.Millisecond},
		{attempt: 2, low: 1500 * time.Millisecond, high: 2500 * time.Millisecond},
		{attempt: 3, low: 3 * time.Second, high: 5 * time.Second},
		{attempt: 4, low: 6 * time.Second, high: 8 * time.Second},
		{attempt: 5, low: 6 * time.Second, high: 8 * time.Second},
		{attempt: 64, low: 6 * time.Second, high: 8 * time.Second},
	}
	for _, tc := range cases {
		cryptoRandReadFunc = fixedRandomBytes(0x00)
		assert.Equal(t, tc.low, policy.delay(tc.attempt), "attempt %d lower jitter bound", tc.attempt)
		cryptoRandReadFunc = fixedRandomBytes(0xFF)
		assert.Equal(t, tc.high, policy.delay(tc.attempt), "attempt %d upper jitter bound is capped at Max", tc.attempt)
	}
}

func TestRedisConnectPolicyDelayCapsAnOvershootingDoubling(t *testing.T) {
	// 3 s doubles to 6 s and then 12 s, which is past Max: the cap must apply to
	// the doubled value before jitter, not only after it.
	policy := redisConnectPolicy{Base: 3 * time.Second, Max: 8 * time.Second}
	oldRead := cryptoRandReadFunc
	t.Cleanup(func() { cryptoRandReadFunc = oldRead })

	cryptoRandReadFunc = fixedRandomBytes(0x00)
	assert.Equal(t, 2250*time.Millisecond, policy.delay(1))
	assert.Equal(t, 4500*time.Millisecond, policy.delay(2))
	assert.Equal(t, 6*time.Second, policy.delay(3), "12 s is capped to 8 s, then jittered to 75%")
	assert.Equal(t, 6*time.Second, policy.delay(9))
}

func TestRedisConnectPolicyDelayStaysWithinBoundsWithRealJitter(t *testing.T) {
	policy := redisConnectPolicy{Base: time.Second, Max: 8 * time.Second}
	seen := map[time.Duration]struct{}{}
	for range 200 {
		wait := policy.delay(2)
		require.GreaterOrEqual(t, wait, 1500*time.Millisecond)
		require.LessOrEqual(t, wait, 2500*time.Millisecond)
		seen[wait] = struct{}{}
	}
	assert.Greater(t, len(seen), 1, "replicas must not retry in lockstep")
}

func TestRedisJitterFallsBackToMidpointWhenEntropyFails(t *testing.T) {
	oldRead := cryptoRandReadFunc
	t.Cleanup(func() { cryptoRandReadFunc = oldRead })
	cryptoRandReadFunc = func([]byte) (int, error) { return 0, errors.New("entropy unavailable") }

	assert.InDelta(t, 0.5, redisJitter(), 0)
	policy := redisConnectPolicy{Base: time.Second, Max: 8 * time.Second}
	assert.Equal(t, time.Second, policy.delay(1), "midpoint jitter keeps the nominal delay")
}

func TestRedisJitterIsAUnitIntervalFraction(t *testing.T) {
	oldRead := cryptoRandReadFunc
	t.Cleanup(func() { cryptoRandReadFunc = oldRead })

	cryptoRandReadFunc = fixedRandomBytes(0x00)
	assert.InDelta(t, 0.0, redisJitter(), 0)
	cryptoRandReadFunc = fixedRandomBytes(0xFF)
	assert.Less(t, redisJitter(), 1.0)
	assert.Greater(t, redisJitter(), 0.999)
}

func TestSleepWithContext(t *testing.T) {
	t.Run("returns after the wait", func(t *testing.T) {
		require.NoError(t, sleepWithContext(context.Background(), time.Millisecond))
	})

	t.Run("returns the context error without waiting out the delay", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		started := time.Now()
		err := sleepWithContext(ctx, time.Hour)
		require.ErrorIs(t, err, context.Canceled)
		assert.Less(t, time.Since(started), time.Minute)
	})
}

func TestConnectRedis(t *testing.T) {
	policy := redisConnectPolicy{
		Base:        time.Second,
		Max:         8 * time.Second,
		Budget:      20 * time.Second,
		PingTimeout: time.Second,
	}
	quiet := slog.New(slog.NewTextHandler(io.Discard, nil))

	t.Run("a reachable Redis needs no wait and no log", func(t *testing.T) {
		schedule := installFakeRedisSchedule(t)
		gate := newGatedRedis(t)
		gate.up.Store(true)
		logger, logs := recordingLogger()

		require.NoError(t, connectRedis(context.Background(), logger, "redis", gate.client(t, redis.Options{}), policy))
		assert.Empty(t, schedule.recordedWaits())
		assert.Empty(t, logs.String())
	})

	t.Run("retries with growing waits until Redis answers", func(t *testing.T) {
		schedule := installFakeRedisSchedule(t)
		gate := newGatedRedis(t)
		schedule.onWait = func(call int) {
			if call == 3 {
				gate.up.Store(true)
			}
		}
		logger, logs := recordingLogger()

		require.NoError(t, connectRedis(context.Background(), logger, "revocation_redis", gate.client(t, redis.Options{}), policy))

		waits := schedule.recordedWaits()
		require.Len(t, waits, 3)
		assert.InDelta(t, float64(time.Second), float64(waits[0]), float64(250*time.Millisecond))
		assert.InDelta(t, float64(2*time.Second), float64(waits[1]), float64(500*time.Millisecond))
		assert.InDelta(t, float64(4*time.Second), float64(waits[2]), float64(time.Second))
		assert.EqualValues(t, 4, gate.dials.Load(), "one dial per attempt: three refusals and the success")
		assert.Equal(t, 3, strings.Count(logs.String(), "Redis not reachable yet; retrying"))
		assert.Contains(t, logs.String(), `"redis":"revocation_redis"`)
		assert.Contains(t, logs.String(), "connection refused")
		assert.Contains(t, logs.String(), "Redis reachable after startup retries")
		assert.Contains(t, logs.String(), `"attempts":4`)
	})

	t.Run("spends the whole budget and ends with one attempt at the deadline", func(t *testing.T) {
		schedule := installFakeRedisSchedule(t)
		gate := newGatedRedis(t)
		logger, logs := recordingLogger()
		started := redisRetryNow()

		err := connectRedis(context.Background(), logger, "redis", gate.client(t, redis.Options{}), policy)

		require.Error(t, err)
		assert.ErrorIs(t, err, gate.refused)
		assert.NotErrorIs(t, err, errRedisRejected)
		assert.Contains(t, err.Error(), "attempts")
		waits := schedule.recordedWaits()
		require.NotEmpty(t, waits)
		var total time.Duration
		for _, wait := range waits {
			assert.LessOrEqual(t, wait, policy.Max)
			total += wait
		}
		assert.Equal(t, policy.Budget, total, "the last wait is cut to the time left, so no budget is wasted")
		assert.Equal(t, started.Add(policy.Budget), redisRetryNow())
		assert.EqualValues(t, len(waits)+1, gate.dials.Load(), "the final attempt is made at the deadline and is not followed by a wait")
		assert.Equal(t, len(waits), strings.Count(logs.String(), "Redis not reachable yet; retrying"))
		assert.NotContains(t, logs.String(), "reachable after startup retries")
	})

	t.Run("a wait that ends exactly at the deadline is followed by a last attempt", func(t *testing.T) {
		schedule := installFakeRedisSchedule(t)
		oldRead := cryptoRandReadFunc
		t.Cleanup(func() { cryptoRandReadFunc = oldRead })
		cryptoRandReadFunc = func([]byte) (int, error) { return 0, errors.New("midpoint jitter") }
		gate := newGatedRedis(t)
		exact := redisConnectPolicy{Base: time.Second, Max: time.Second, Budget: 2 * time.Second, PingTimeout: time.Second}

		err := connectRedis(context.Background(), quiet, "redis", gate.client(t, redis.Options{}), exact)

		require.Error(t, err)
		assert.Equal(t, []time.Duration{time.Second, time.Second}, schedule.recordedWaits())
		assert.EqualValues(t, 3, gate.dials.Load(), "attempts at 0 s, 1 s and 2 s; the deadline itself is not skipped")
		assert.Equal(t, time.Unix(1_700_000_002, 0), redisRetryNow())
	})

	t.Run("a wait that would cross the deadline is cut to the time left", func(t *testing.T) {
		schedule := installFakeRedisSchedule(t)
		oldRead := cryptoRandReadFunc
		t.Cleanup(func() { cryptoRandReadFunc = oldRead })
		cryptoRandReadFunc = func([]byte) (int, error) { return 0, errors.New("midpoint jitter") }
		gate := newGatedRedis(t)
		cut := redisConnectPolicy{Base: time.Second, Max: time.Second, Budget: 2500 * time.Millisecond, PingTimeout: time.Second}

		require.Error(t, connectRedis(context.Background(), quiet, "redis", gate.client(t, redis.Options{}), cut))

		assert.Equal(t, []time.Duration{time.Second, time.Second, 500 * time.Millisecond}, schedule.recordedWaits())
		assert.EqualValues(t, 4, gate.dials.Load())
		assert.Equal(t, time.Unix(1_700_000_002, 500_000_000), redisRetryNow())
	})

	t.Run("a Redis that comes up during the cut last wait is still reached", func(t *testing.T) {
		schedule := installFakeRedisSchedule(t)
		oldRead := cryptoRandReadFunc
		t.Cleanup(func() { cryptoRandReadFunc = oldRead })
		cryptoRandReadFunc = func([]byte) (int, error) { return 0, errors.New("midpoint jitter") }
		gate := newGatedRedis(t)
		schedule.onWait = func(call int) {
			if call == 3 {
				gate.up.Store(true)
			}
		}
		cut := redisConnectPolicy{Base: time.Second, Max: time.Second, Budget: 2500 * time.Millisecond, PingTimeout: time.Second}

		require.NoError(t, connectRedis(context.Background(), quiet, "redis", gate.client(t, redis.Options{}), cut))
		assert.Len(t, schedule.recordedWaits(), 3)
	})

	t.Run("a zero budget makes exactly one attempt", func(t *testing.T) {
		schedule := installFakeRedisSchedule(t)
		gate := newGatedRedis(t)
		once := policy
		once.Budget = 0

		require.Error(t, connectRedis(context.Background(), quiet, "redis", gate.client(t, redis.Options{}), once))
		assert.Empty(t, schedule.recordedWaits())
		assert.EqualValues(t, 1, gate.dials.Load())
	})

	t.Run("shutdown during a wait ends the retry loop", func(t *testing.T) {
		installFakeRedisSchedule(t)
		gate := newGatedRedis(t)
		ctx, cancel := context.WithCancel(context.Background())
		redisRetrySleep = func(waitCtx context.Context, _ time.Duration) error {
			cancel()
			return sleepWithContext(waitCtx, time.Hour)
		}

		err := connectRedis(ctx, quiet, "redis", gate.client(t, redis.Options{}), policy)

		require.ErrorIs(t, err, context.Canceled)
		assert.Contains(t, err.Error(), "startup interrupted after 1 attempts")
		assert.EqualValues(t, 1, gate.dials.Load(), "no attempt is made after shutdown")
	})

	t.Run("shutdown during an attempt ends the loop without a retry log", func(t *testing.T) {
		schedule := installFakeRedisSchedule(t)
		ctx, cancel := context.WithCancel(context.Background())
		dials := 0
		client := redis.NewClient(&redis.Options{
			Addr:          "127.0.0.1:6379",
			MaxRetries:    -1,
			DialerRetries: 1,
			Dialer: func(context.Context, string, string) (net.Conn, error) {
				dials++
				cancel()
				return nil, errors.New("connect: connection refused")
			},
		})
		t.Cleanup(func() { assert.NoError(t, client.Close()) })
		logger, logs := recordingLogger()

		err := connectRedis(ctx, logger, "redis", client, policy)

		require.ErrorIs(t, err, context.Canceled)
		assert.Contains(t, err.Error(), "startup interrupted after 1 attempts")
		assert.Equal(t, 1, dials)
		assert.Empty(t, schedule.recordedWaits())
		assert.NotContains(t, logs.String(), "retrying", "a shutdown is not a failed attempt to retry")
	})

	t.Run("an already cancelled context never waits", func(t *testing.T) {
		gate := newGatedRedis(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		err := connectRedis(ctx, quiet, "redis", gate.client(t, redis.Options{}), policy)

		require.ErrorIs(t, err, context.Canceled)
	})

	t.Run("each attempt is bounded by the ping timeout", func(t *testing.T) {
		installFakeRedisSchedule(t)
		stalled := redis.NewClient(&redis.Options{
			Addr:          "127.0.0.1:6379",
			MaxRetries:    -1,
			DialerRetries: 1,
			DialTimeout:   100 * time.Millisecond,
			Dialer: func(ctx context.Context, _, _ string) (net.Conn, error) {
				<-ctx.Done()
				return nil, ctx.Err()
			},
		})
		t.Cleanup(func() { assert.NoError(t, stalled.Close()) })
		bounded := policy
		bounded.Budget = 0
		bounded.PingTimeout = 20 * time.Millisecond

		started := time.Now()
		err := connectRedis(context.Background(), quiet, "redis", stalled, bounded)

		require.Error(t, err)
		assert.Less(t, time.Since(started), 30*time.Second)
	})
}

func TestConnectRedisFailsFastOnRejectedCredentials(t *testing.T) {
	policy := redisConnectPolicy{Base: time.Second, Max: 8 * time.Second, Budget: time.Minute, PingTimeout: time.Second}
	const canary = "wrong-canary-value"

	cases := []struct {
		name     string
		required string
		options  redis.Options
		reply    string
	}{
		{name: "wrong password", required: "the-server-side-value", options: redis.Options{Password: canary}, reply: "WRONGPASS"},
		{name: "missing password", required: "the-server-side-value", options: redis.Options{}, reply: "NOAUTH"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			schedule := installFakeRedisSchedule(t)
			gate := newGatedRedis(t)
			gate.up.Store(true)
			gate.server.RequireAuth(tc.required)
			logger, logs := recordingLogger()

			err := connectRedis(context.Background(), logger, "revocation_redis", gate.client(t, tc.options), policy)

			require.ErrorIs(t, err, errRedisRejected)
			assert.Contains(t, err.Error(), tc.reply)
			assert.Contains(t, err.Error(), "after 1 attempts")
			assert.Empty(t, schedule.recordedWaits(), "a rejected credential is not retried for the budget")
			assert.EqualValues(t, 1, gate.dials.Load())
			assert.NotContains(t, err.Error(), canary)
			assert.NotContains(t, logs.String(), canary)
		})
	}
}

// testRedisReply is a server error reply, the shape go-redis hands back for -ERR lines.
type testRedisReply string

func (e testRedisReply) Error() string { return string(e) }

func (testRedisReply) RedisError() {}

func TestIsPermanentRedisError(t *testing.T) {
	permanent := []error{
		testRedisReply("WRONGPASS invalid username-password pair"),
		testRedisReply("NOAUTH Authentication required."),
		testRedisReply("NOPERM this user has no permissions to run the 'ping' command"),
		testRedisReply("ERR invalid password"),
		testRedisReply("ERR AUTH <password> called without any password configured for the default user."),
		testRedisReply("ERR Client sent AUTH, but no password is set"),
		fmt.Errorf("wrapped: %w", testRedisReply("ERR invalid password")),
	}
	for _, err := range permanent {
		assert.True(t, isPermanentRedisError(err), err.Error())
	}

	transient := []error{
		errors.New("dial tcp 10.0.0.1:6379: connect: connection refused"),
		context.DeadlineExceeded,
		testRedisReply("LOADING Redis is loading the dataset in memory"),
		testRedisReply("ERR max number of clients reached"),
		testRedisReply("BUSY Redis is busy running a script"),
		testRedisReply("MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to 'no'."),
		testRedisReply("TRYAGAIN Multiple keys request during rehashing of slot"),
	}
	for _, err := range transient {
		assert.False(t, isPermanentRedisError(err), err.Error())
	}
}
