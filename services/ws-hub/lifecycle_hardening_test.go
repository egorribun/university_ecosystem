package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/nats-io/nats.go"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"

	"github.com/university-ecosystem/services/pkg/spiffe"
	"github.com/university-ecosystem/ws-hub/pkg/config"
	"github.com/university-ecosystem/ws-hub/pkg/hub"
)

type shutdownCtxCapturingProcessor struct {
	mu           sync.Mutex
	ctxErr       error
	deadline     time.Time
	hasDeadline  bool
	shutdownErr  error
	shutdownSeen bool
}

func (p *shutdownCtxCapturingProcessor) OnStart(context.Context, sdktrace.ReadWriteSpan) {}
func (p *shutdownCtxCapturingProcessor) OnEnd(sdktrace.ReadOnlySpan)                     {}
func (p *shutdownCtxCapturingProcessor) ForceFlush(context.Context) error                { return nil }
func (p *shutdownCtxCapturingProcessor) Shutdown(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.ctxErr = ctx.Err()
	p.deadline, p.hasDeadline = ctx.Deadline()
	p.shutdownSeen = true
	return p.shutdownErr
}

func TestInitializeTracerShutdown_UsesBoundedUncanceledContextAndLogsError(t *testing.T) {
	oldInit := initTracerFunc
	t.Cleanup(func() { initTracerFunc = oldInit })

	proc := &shutdownCtxCapturingProcessor{shutdownErr: errors.New("synthetic otlp shutdown failure")}
	tp := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(proc))
	initTracerFunc = func(context.Context, *config.Config) (*sdktrace.TracerProvider, error) {
		return tp, nil
	}

	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	cleanup := initializeTracerShutdown(canceledCtx, &config.Config{Environment: "test"}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	cleanup()

	proc.mu.Lock()
	defer proc.mu.Unlock()
	require.True(t, proc.shutdownSeen, "tracer provider Shutdown must be invoked")
	require.NoError(t, proc.ctxErr, "tracer Shutdown context must not inherit already-canceled parent ctx")
	require.True(t, proc.hasDeadline, "tracer Shutdown context must have a bounded timeout")
	require.LessOrEqual(t, time.Until(proc.deadline), 11*time.Second)
}

func TestRun_CancelsContextBeforeClosingDependencies(t *testing.T) {
	t.Setenv("WS_HUB_INTERNAL_SECRET", "wave1b-lifecycle-test-secret-32-chars")
	t.Setenv("VITE_ENVIRONMENT", "development")

	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	revRDB := redis.NewClient(&redis.Options{Addr: mr.Addr()})

	oldInitNats := getInitNats()
	oldInitRedis := initRedisFunc
	oldInitRevRedis := initRevocationRedisFunc
	oldInitSpiffe := initSpiffeClientFunc
	oldSetupHub := setupHubFunc
	oldRunServer := runServerFunc
	oldCloseRedis := closeRedisFunc
	oldInitTracer := initTracerFunc
	t.Cleanup(func() {
		initNatsMu.Lock()
		initNats = oldInitNats
		initNatsMu.Unlock()
		initRedisFunc = oldInitRedis
		initRevocationRedisFunc = oldInitRevRedis
		initSpiffeClientFunc = oldInitSpiffe
		setupHubFunc = oldSetupHub
		runServerFunc = oldRunServer
		closeRedisFunc = oldCloseRedis
		initTracerFunc = oldInitTracer
	})

	initTracerFunc = func(context.Context, *config.Config) (*sdktrace.TracerProvider, error) {
		return sdktrace.NewTracerProvider(), nil
	}
	initNatsMu.Lock()
	initNats = func(context.Context, *config.Config, *slog.Logger) (*nats.Conn, error) { return nil, nil }
	initNatsMu.Unlock()
	initRedisFunc = func(context.Context, *config.Config, *slog.Logger) *redis.Client { return rdb }
	initRevocationRedisFunc = func(context.Context, *config.Config, *slog.Logger) (*redis.Client, error) { return revRDB, nil }
	initSpiffeClientFunc = func(context.Context, *config.Config, *slog.Logger) (*spiffe.Client, error) { return nil, nil }

	var hubCtx context.Context
	setupHubFunc = func(ctx context.Context, cfg *config.Config, logger *slog.Logger, nc *nats.Conn, r, rev *redis.Client, _ ...*spiffe.Client) (*hub.Hub, error) {
		hubCtx = ctx
		return hub.NewHub(nc, logger, nil, cfg, r, rev)
	}
	runServerFunc = func(*config.Config, *slog.Logger, *hub.Hub, *http.ServeMux, ...chan os.Signal) error {
		return nil
	}

	var closeSawCanceled []bool
	closeRedisFunc = func(c *redis.Client) error {
		closeSawCanceled = append(closeSawCanceled, hubCtx != nil && hubCtx.Err() != nil)
		return c.Close()
	}

	require.NoError(t, run())
	require.Len(t, closeSawCanceled, 2)
	for i, canceled := range closeSawCanceled {
		require.True(t, canceled, "redis close #%d ran before run() canceled ctx", i)
	}
}
