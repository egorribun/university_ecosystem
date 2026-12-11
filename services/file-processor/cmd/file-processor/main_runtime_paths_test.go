// File-processor NATS transport and startup runtime contracts.
package main

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
)

type mockNatsServer struct {
	listener net.Listener
	addr     string
	mu       sync.Mutex
	conns    []net.Conn
}

func newMockNatsServer(t *testing.T) *mockNatsServer {
	lc := net.ListenConfig{}
	l, err := lc.Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	s := &mockNatsServer{
		listener: l,
		addr:     l.Addr().String(),
	}
	t.Cleanup(func() {
		if err := l.Close(); err != nil {
			t.Logf("mock NATS listener close failed: %v", err)
		}
		s.mu.Lock()
		for _, c := range s.conns {
			if err := c.Close(); err != nil {
				t.Logf("mock NATS conn close failed: %v", err)
			}
		}
		s.mu.Unlock()
	})
	go s.run()
	return s
}

func (s *mockNatsServer) Addr() string {
	return "nats://" + s.addr
}

func (s *mockNatsServer) run() {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		s.conns = append(s.conns, conn)
		s.mu.Unlock()
		go func(c net.Conn) {
			defer func() {
				_ = c.Close() //nolint:errcheck // best-effort close in mock server goroutine; t not in scope
			}()
			info := `INFO {"server_id":"MOCK","version":"2.0.0","host":"127.0.0.1","port":4222,"auth_required":false}` + "\r\n"
			if _, err := c.Write([]byte(info)); err != nil {
				return
			}

			reader := bufio.NewReader(c)
			for {
				line, err := reader.ReadString('\n')
				if err != nil {
					return
				}
				if strings.HasPrefix(line, "PING") {
					if _, err := c.Write([]byte("PONG\r\n")); err != nil {
						return
					}
				}
			}
		}(conn)
	}
}

// TestStartNatsSubscriber_JetStreamError verifies startNatsSubscriber connects successfully but handles
// JetStream initialization errors gracefully.
func TestStartNatsSubscriber_JetStreamError(t *testing.T) {
	server := newMockNatsServer(t)

	cfg := &config.Config{
		NatsURL:     server.Addr(),
		Environment: "testing",
	}

	assert.NotPanics(t, func() {
		stopNats, err := startNatsSubscriber(context.Background(), cfg, nil, discardLogger())
		assert.Nil(t, stopNats)
		assert.Error(t, err)
	})
}

// deliver writes one protocol MSG frame to every accepted client connection.
func (s *mockNatsServer) deliver(t *testing.T, subject string, sid int, payload string) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	require.NotEmpty(t, s.conns)
	frame := fmt.Sprintf("MSG %s %d %d\r\n%s\r\n", subject, sid, len(payload), payload)
	for _, conn := range s.conns {
		_, err := conn.Write([]byte(frame))
		require.NoError(t, err)
	}
}

// Regression: Subscription.Drain is asynchronous. Shutdown must wait until the
// in-flight callback has returned (bounded by a timeout) before the connection
// and the Temporal/Redis clients are closed.
func TestDrainSubscriptionAndWaitBlocksUntilInFlightCallbackReturns(t *testing.T) {
	for _, tc := range []struct {
		name    string
		timeout time.Duration
		wantErr bool
	}{
		{"callback completes", 5 * time.Second, false},
		{"bounded by timeout", 50 * time.Millisecond, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := newMockNatsServer(t)
			nc, err := nats.Connect(server.Addr())
			require.NoError(t, err)
			t.Cleanup(nc.Close)

			started, release := make(chan struct{}), make(chan struct{})
			var releaseOnce sync.Once
			t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
			var finished atomic.Bool
			sub, err := nc.Subscribe("files.drain", func(*nats.Msg) {
				close(started)
				<-release
				finished.Store(true)
			})
			require.NoError(t, err)
			require.NoError(t, nc.Flush())
			server.deliver(t, "files.drain", 1, "job")
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("delivery callback did not start")
			}

			done := make(chan error, 1)
			go func() { done <- drainSubscriptionAndWait(sub, tc.timeout) }()
			if tc.wantErr {
				err := <-done
				require.ErrorContains(t, err, "did not finish within")
				require.False(t, finished.Load())
				return
			}
			select {
			case err := <-done:
				t.Fatalf("drain returned before the in-flight callback finished: %v", err)
			case <-time.After(250 * time.Millisecond):
			}
			releaseOnce.Do(func() { close(release) })
			require.NoError(t, <-done)
			require.True(t, finished.Load(), "drain completes only after the callback returned")
			require.False(t, sub.IsValid())
		})
	}
}
