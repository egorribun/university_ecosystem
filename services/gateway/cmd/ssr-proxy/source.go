package main

import (
	"context"
	"sync"
	"time"

	"github.com/spiffe/go-spiffe/v2/workloadapi"
)

const (
	firstWatchRetry = 100 * time.Millisecond
	// maxWatchRetry bounds how long the proxy stays without an identity after the
	// Workload API can give one again. go-spiffe waits up to 30 s by default.
	maxWatchRetry = time.Second
)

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
	source := &identitySource{answered: make(chan struct{}), stop: stop, done: make(chan struct{})}
	source.announce = sync.OnceFunc(func() { close(source.answered) })
	go func() {
		defer close(source.done)
		// The watch returns only when it cannot go on; the reason reaches the
		// source through OnX509ContextWatchError and fails every later fetch.
		if err := client.WatchX509Context(watchCtx, source); err != nil {
			source.OnX509ContextWatchError(err)
		}
	}()
	return source
}

func (s *identitySource) OnX509ContextUpdate(answer *workloadapi.X509Context) {
	s.set(answer, nil)
}

func (s *identitySource) OnX509ContextWatchError(err error) {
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
