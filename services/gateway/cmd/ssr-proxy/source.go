package main

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/spiffe/go-spiffe/v2/workloadapi"
	"google.golang.org/grpc"
	"google.golang.org/grpc/backoff"
)

const (
	firstWatchRetry = 100 * time.Millisecond
	// maxWatchRetry bounds how long the proxy stays without an identity after the
	// Workload API can give one again. go-spiffe waits up to 30 s by default.
	maxWatchRetry = time.Second
)

// reconnect bounds gRPC's delay between connection attempts to the same value.
func reconnect() grpc.DialOption {
	return grpc.WithConnectParams(grpc.ConnectParams{
		Backoff: backoff.Config{
			BaseDelay: firstWatchRetry, Multiplier: 2, Jitter: 0.2, MaxDelay: maxWatchRetry,
		},
		MinConnectTimeout: defaultConnectTimeout,
	})
}

type watchRetry struct{}

func (watchRetry) NewBackoff() workloadapi.Backoff { return &doublingBackoff{} }

type doublingBackoff struct{ next time.Duration }

func (b *doublingBackoff) Next() time.Duration {
	delay := max(b.next, firstWatchRetry)
	b.next = min(2*delay, maxWatchRetry)
	return delay
}

func (b *doublingBackoff) Reset() { b.next = 0 }

// identitySource keeps one Workload API stream for the life of the process and
// holds its newest answer. A broken stream drops the identity until the next
// answer, so nothing is served on material that can no longer be replaced.
type identitySource struct {
	watching context.Context
	answered chan struct{}
	announce func()
	stop     context.CancelFunc
	done     chan struct{}

	mu      sync.Mutex
	current *workloadapi.X509Context
	failure error
}

// watchIdentity starts the stream and returns at once. The watch outlives ctx,
// because requests are still served while the process drains; close ends it.
func watchIdentity(ctx context.Context, client workloadClient) *identitySource {
	watchCtx, stop := context.WithCancel(context.WithoutCancel(ctx))
	source := &identitySource{watching: watchCtx, answered: make(chan struct{}), stop: stop, done: make(chan struct{})}
	source.announce = sync.OnceFunc(func() { close(source.answered) })
	go source.watch(watchCtx, client)
	return source
}

// watch runs the watch until close. go-spiffe returns from it for good on a
// Canceled or InvalidArgument status, which the agent or a stream reset can send.
func (s *identitySource) watch(ctx context.Context, client workloadClient) {
	defer close(s.done)
	for {
		err := client.WatchX509Context(ctx, s)
		if ctx.Err() != nil {
			return
		}
		s.OnX509ContextWatchError(err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(maxWatchRetry):
		}
	}
}

func (s *identitySource) OnX509ContextUpdate(answer *workloadapi.X509Context) {
	s.set(answer, nil)
}

// OnX509ContextWatchError also logs the loss of the stream, once per loss:
// go-spiffe logs nothing by default.
func (s *identitySource) OnX509ContextWatchError(err error) {
	s.mu.Lock()
	first := s.failure == nil
	s.mu.Unlock()
	if first && s.watching.Err() == nil {
		slog.Warn("workload identity stream lost", "error", err)
	}
	s.set(nil, err)
}

func (s *identitySource) set(answer *workloadapi.X509Context, failure error) {
	s.mu.Lock()
	s.current, s.failure = answer, failure
	s.mu.Unlock()
	s.announce()
}

// fetch returns the newest answer; before the first one it waits as long as ctx allows.
func (s *identitySource) fetch(ctx context.Context) (*workloadapi.X509Context, error) {
	select {
	case <-ctx.Done():
	case <-s.answered:
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.current, s.failure
}

func (s *identitySource) close() {
	s.stop()
	<-s.done
}
