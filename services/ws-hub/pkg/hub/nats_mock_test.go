package hub

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type mockNatsServer struct {
	listener net.Listener
	addr     string
	mu       sync.Mutex
	conns    []net.Conn
	// jetStreamResponder, when set, answers $JS.API requests with the returned
	// JSON body. Nil keeps the mock limited to core-NATS exact-subject routing.
	jetStreamResponder func(subject string, payload []byte) []byte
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
			// The handler goroutine may already have closed the connection when
			// the client side hung up; only another failure is worth reporting.
			if err := c.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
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
		go s.handleConn(conn)
	}
}

func (s *mockNatsServer) handleConn(c net.Conn) {
	defer func() {
		if err := c.Close(); err != nil {
			return
		}
	}()
	info := `INFO {"server_id":"MOCK","version":"2.0.0","host":"127.0.0.1","port":4222,"auth_required":false,"max_payload":1048576}` + "\r\n"
	if _, err := c.Write([]byte(info)); err != nil {
		return
	}

	reader := bufio.NewReader(c)
	subscriptions := make(map[string][]string)
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		if !s.processLine(c, reader, line, subscriptions) {
			return
		}
	}
}

func (s *mockNatsServer) processLine(c net.Conn, reader *bufio.Reader, line string, subscriptions map[string][]string) bool {
	if strings.HasPrefix(line, "PING") {
		_, err := c.Write([]byte("PONG\r\n"))
		return err == nil
	}
	fields := strings.Fields(line)
	if len(fields) < 3 {
		return true
	}
	switch fields[0] {
	case "SUB":
		subject := fields[1]
		sid := fields[len(fields)-1]
		subscriptions[subject] = append(subscriptions[subject], sid)
		return true
	case "PUB":
		return s.handlePub(c, reader, fields, subscriptions)
	default:
		return true
	}
}

func (s *mockNatsServer) handlePub(c net.Conn, reader *bufio.Reader, fields []string, subscriptions map[string][]string) bool {
	size, parseErr := strconv.Atoi(fields[len(fields)-1])
	if parseErr != nil || size < 0 {
		return false
	}
	payloadWithCRLF := make([]byte, size+2)
	if _, readErr := io.ReadFull(reader, payloadWithCRLF); readErr != nil {
		return false
	}
	payload := payloadWithCRLF[:size]
	if s.jetStreamResponder != nil && len(fields) == 4 && strings.HasPrefix(fields[1], "$JS.API.") {
		return s.answerJetStreamRequest(c, fields[2], s.jetStreamResponder(fields[1], payload), subscriptions)
	}
	for _, sid := range subscriptions[fields[1]] {
		header := "MSG " + fields[1] + " " + sid + " " + strconv.Itoa(size) + "\r\n"
		frame := append([]byte(header), payload...)
		frame = append(frame, '\r', '\n')
		if _, writeErr := c.Write(frame); writeErr != nil {
			return false
		}
	}
	return true
}

// answerJetStreamRequest delivers a JetStream API reply to the client's wildcard
// response inbox (for example _INBOX.<id>.*). Only requests that carry a reply
// subject and name a $JS.API subject reach this path.
func (s *mockNatsServer) answerJetStreamRequest(c net.Conn, inbox string, response []byte, subscriptions map[string][]string) bool {
	for pattern, sids := range subscriptions {
		prefix, wildcard := strings.CutSuffix(pattern, "*")
		if !wildcard || !strings.HasPrefix(inbox, prefix) {
			continue
		}
		for _, sid := range sids {
			header := "MSG " + inbox + " " + sid + " " + strconv.Itoa(len(response)) + "\r\n"
			frame := append([]byte(header), response...)
			frame = append(frame, '\r', '\n')
			if _, writeErr := c.Write(frame); writeErr != nil {
				return false
			}
		}
		return true
	}
	return true
}

func TestSubscribeToNATS_CoreModeFailsWithoutDurableRevocationStream(t *testing.T) {
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	h := setupTestHub()
	h.Nats = nc
	// Core NATS remains available for live chat delivery, but room revocation
	// events require JetStream retention so an offline replica cannot miss them.
	h.enableJetStream = false
	// Exercise the production durable-subscription path rather than the default
	// unit-test seam, and verify that a Core-only server fails closed.
	h.subscribeCacheInvalidations = nil

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	assert.NotPanics(t, func() {
		require.Error(t, h.SubscribeToNATS(ctx))
	})

	assert.NotEmpty(t, h.subs)

	// Partial Core subscriptions are still drained after the required durable
	// invalidation subscription fails closed.
	assert.NotPanics(t, func() {
		h.Stop()
	})
}

func TestStop_DrainErrorLogging(t *testing.T) {
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	h := setupTestHub()
	h.Nats = nc
	h.subscribeCacheInvalidations = nil // this case requires the real durable subscription to fail without a stream

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	require.Error(t, h.SubscribeToNATS(ctx))

	// Close NATS connection before Stop to cause Drain to return error
	nc.Close()

	assert.NotPanics(t, func() {
		h.Stop()
	})
}

func TestTryForceRefreshJWKS_Error(t *testing.T) {
	h := setupTestHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	newTestJWKSCache(t, h, ctx, "http://127.0.0.1:1/invalid")
	h.jwksURL = "http://127.0.0.1:1/invalid" // definitely fails

	_lastJWKSForceRefreshUnix.Store(0) // reset cooldown
	assert.NotPanics(t, func() {
		h.tryForceRefreshJWKS(ctx)
	})
}

func TestClient_ReadPumpRejectsClientMessageRelay(t *testing.T) {
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	h := setupTestHub()
	h.Nats = nc
	h.sessionRevocationCheck = func(context.Context, string) error { return nil }

	sub, err := nc.SubscribeSync("chat.room-1")
	require.NoError(t, err)
	require.NoError(t, nc.Flush())

	srv, cli := newConnPair(t)
	c := newClientOn(h, srv, "c-client-relay", "u-client-relay")
	c.Rooms["room-1"] = true

	processed := make(chan bool, 1)
	go func() { processed <- c.processNextMessage(c.ctx) }()
	require.NoError(t, cli.WriteJSON(map[string]any{
		"type": "message",
		"room": "room-1",
		"payload": map[string]any{
			"type":    "new_message",
			"chat_id": "room-1",
			"message": map[string]any{
				"sender_id": "victim-user",
				"text":      "forged sender payload",
			},
		},
	}))
	select {
	case keepReading := <-processed:
		require.True(t, keepReading)
	case <-time.After(time.Second):
		t.Fatal("client frame processing did not finish")
	}

	_, err = sub.NextMsg(100 * time.Millisecond)
	assert.ErrorIs(t, err, nats.ErrTimeout, "untrusted client frames must not publish server chat events")
}
