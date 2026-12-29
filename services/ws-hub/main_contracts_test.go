package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRedisPingCacheCanceledCallerWithHealthyPingCachesSuccess(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { require.NoError(t, rdb.Close()) })

	oldConfigured := healthRedisConfiguredFunc
	oldPing := healthRedisPingFunc
	t.Cleanup(func() {
		healthRedisConfiguredFunc = oldConfigured
		healthRedisPingFunc = oldPing
	})
	healthRedisConfiguredFunc = func(*goredis.Client) bool { return true }
	var calls int
	healthRedisPingFunc = func(context.Context, *goredis.Client) error {
		calls++
		return nil
	}

	var cache redisPingCache
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	assert.Empty(t, cache.ping(canceledCtx, rdb, 5*time.Second))
	assert.Empty(t, cache.ping(context.Background(), rdb, 5*time.Second))
	assert.Equal(t, 1, calls)
}

func TestRedisPingCacheExpiredCallerDeadlineIsNotCachedOrLogged(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { require.NoError(t, rdb.Close()) })

	oldConfigured := healthRedisConfiguredFunc
	oldPing := healthRedisPingFunc
	t.Cleanup(func() {
		healthRedisConfiguredFunc = oldConfigured
		healthRedisPingFunc = oldPing
	})
	healthRedisConfiguredFunc = func(*goredis.Client) bool { return true }

	cases := []struct {
		name      string
		makeCtx   func() (context.Context, context.CancelFunc)
		failedErr func(context.Context) error
	}{
		{
			name: "expired caller deadline",
			makeCtx: func() (context.Context, context.CancelFunc) {
				return context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
			},
			failedErr: func(ctx context.Context) error { return ctx.Err() },
		},
		{
			name: "canceled caller with non-context error",
			makeCtx: func() (context.Context, context.CancelFunc) {
				ctx, cancel := context.WithCancel(context.Background())
				cancel()
				return ctx, cancel
			},
			failedErr: func(context.Context) error { return errors.New("synthetic transport error") },
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var calls int
			healthRedisPingFunc = func(ctx context.Context, _ *goredis.Client) error {
				calls++
				if ctx.Err() != nil {
					return tc.failedErr(ctx)
				}
				return nil
			}

			var logBuf bytes.Buffer
			cache := redisPingCache{
				logger: slog.New(slog.NewJSONHandler(&logBuf, nil)),
				name:   "redis",
			}
			callerCtx, cancel := tc.makeCtx()
			defer cancel()

			assert.Equal(t, "unhealthy", cache.ping(callerCtx, rdb, 5*time.Second))
			assert.Empty(t, cache.ping(context.Background(), rdb, 5*time.Second))
			assert.Equal(t, 2, calls)
			assert.Empty(t, logBuf.String())
		})
	}
}
