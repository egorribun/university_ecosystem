// WebTransport session and write-timeout contracts.
package hub

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/quic-go/webtransport-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWebTransportSession_NilAndClosedGuards(t *testing.T) {
	s := NewWebTransportSession(nil)
	assert.Equal(t, "webtransport", s.TransportType())
	assert.Equal(t, "udp", s.RemoteAddr().Network())
	assert.Equal(t, "127.0.0.1:0", s.RemoteAddr().String())
	assert.NoError(t, s.SetReadDeadline(nowForSessionTest()))
	assert.NoError(t, s.SetWriteDeadline(nowForSessionTest()))
	s.SetPongHandler(func(string) error { return errors.New("must not be called") })

	assert.NoError(t, s.WriteMessage(websocket.PingMessage, nil))
	assert.NoError(t, s.WriteMessage(websocket.PongMessage, nil))
	_, _, err := s.ReadMessage()
	assert.EqualError(t, err, "webtransport session is nil")
	assert.NoError(t, s.Close())
	assert.NoError(t, s.Close(), "Close is idempotent")

	_, _, err = s.ReadMessage()
	assert.ErrorIs(t, err, io.EOF)
	assert.ErrorIs(t, s.WriteMessage(websocket.TextMessage, []byte("after-close")), io.EOF)
	assert.NoError(t, s.WriteMessage(websocket.CloseMessage, nil))
}

func TestWebTransportSession_GetOrAcceptStreamNilSessionAndClosed(t *testing.T) {
	open := NewWebTransportSession(nil)
	stream, err := open.getOrAcceptStream()
	assert.Nil(t, stream)
	assert.EqualError(t, err, "webtransport session is nil")

	closed := NewWebTransportSession(nil)
	require.NoError(t, closed.Close())
	stream, err = closed.getOrAcceptStream()
	assert.Nil(t, stream)
	assert.ErrorIs(t, err, io.EOF)
}

func nowForSessionTest() time.Time { return time.Now() }

type fakeWebTransportStream struct {
	readData        []byte
	readErr         error
	writeErr        error
	closeErr        error
	readDeadline    error
	writeDeadline   error
	readDeadlineAt  time.Time
	writeDeadlineAt time.Time
}

func (s *fakeWebTransportStream) Read(p []byte) (int, error) {
	if s.readErr != nil {
		return 0, s.readErr
	}
	return copy(p, s.readData), nil
}

func (s *fakeWebTransportStream) Write(p []byte) (int, error) {
	if s.writeErr != nil {
		return 0, s.writeErr
	}
	return len(p), nil
}

func (s *fakeWebTransportStream) Close() error { return s.closeErr }

func (s *fakeWebTransportStream) SetReadDeadline(at time.Time) error {
	s.readDeadlineAt = at
	return s.readDeadline
}

func (s *fakeWebTransportStream) SetWriteDeadline(at time.Time) error {
	s.writeDeadlineAt = at
	return s.writeDeadline
}

type fakeWebTransportSession struct {
	remote      net.Addr
	closeErr    error
	acceptErr   error
	accepted    *webtransport.Stream
	datagramErr error
}

func (s *fakeWebTransportSession) RemoteAddr() net.Addr { return s.remote }

func (s *fakeWebTransportSession) CloseWithError(webtransport.SessionErrorCode, string) error {
	return s.closeErr
}

func (s *fakeWebTransportSession) AcceptStream(context.Context) (*webtransport.Stream, error) {
	if s.acceptErr != nil {
		return nil, s.acceptErr
	}
	return s.accepted, nil
}

func (s *fakeWebTransportSession) SendDatagram([]byte) error { return s.datagramErr }

func TestWebTransportSession_DelegatesSessionAndStreamOperations(t *testing.T) {
	stream := &fakeWebTransportStream{readData: []byte(`{"type":"join"}`)}
	session := &fakeWebTransportSession{remote: &net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 443}}
	s := &WebTransportSession{sess: session, stream: stream, readLimit: 16}

	assert.Equal(t, session.remote, s.RemoteAddr())
	assert.NoError(t, s.SetReadDeadline(time.Now()))
	assert.NoError(t, s.SetWriteDeadline(time.Now()))
	_, data, err := s.ReadMessage()
	require.NoError(t, err)
	assert.Equal(t, `{"type":"join"}`, string(data))
	assert.NoError(t, s.WriteMessage(websocket.TextMessage, []byte("payload")))

	assert.NoError(t, s.Close())
	assert.NoError(t, s.Close())
}

func TestWebTransportSession_DelegatesErrorsAndDatagramFallback(t *testing.T) {
	streamErr := errors.New("stream failure")
	stream := &fakeWebTransportStream{readErr: streamErr, writeErr: streamErr, closeErr: streamErr}
	sessionErr := errors.New("session failure")
	session := &fakeWebTransportSession{remote: &net.UDPAddr{}, closeErr: sessionErr}
	s := &WebTransportSession{sess: session, stream: stream, readLimit: 16}

	_, _, err := s.ReadMessage()
	assert.ErrorIs(t, err, streamErr)
	assert.ErrorIs(t, s.WriteMessage(websocket.TextMessage, []byte("payload")), streamErr)
	assert.ErrorIs(t, s.Close(), sessionErr, "session close error takes precedence")

	streamCloseOnly := &WebTransportSession{
		sess:   &fakeWebTransportSession{},
		stream: &fakeWebTransportStream{closeErr: streamErr},
	}
	assert.ErrorIs(t, streamCloseOnly.Close(), streamErr)

	noStream := &fakeWebTransportSession{datagramErr: nil, acceptErr: errors.New("stream unavailable")}
	s = &WebTransportSession{sess: noStream, readLimit: 16}
	assert.NoError(t, s.WriteMessage(websocket.TextMessage, []byte("datagram")))

	noDatagram := &fakeWebTransportSession{datagramErr: errors.New("datagram failure"), acceptErr: errors.New("stream unavailable")}
	s = &WebTransportSession{sess: noDatagram, readLimit: 16}
	assert.EqualError(t, s.WriteMessage(websocket.TextMessage, []byte("datagram")), "datagram failure")

	nilStream := &fakeWebTransportSession{}
	s = &WebTransportSession{sess: nilStream, readLimit: 16}
	_, _, err = s.ReadMessage()
	assert.EqualError(t, err, "webtransport stream is nil")
	assert.NoError(t, s.WriteMessage(websocket.TextMessage, []byte("datagram after nil stream")))

	noSession := &WebTransportSession{}
	assert.EqualError(t, noSession.WriteMessage(websocket.TextMessage, []byte("payload")), "webtransport session is nil")
}

func TestWebTransportSession_AcceptStreamAndExistingStreamPaths(t *testing.T) {
	stream := &fakeWebTransportStream{readData: []byte("accepted")}
	accepted := &webtransport.Stream{}
	session := &fakeWebTransportSession{accepted: accepted}
	s := &WebTransportSession{sess: session, readLimit: 16}
	got, err := s.getOrAcceptStream()
	require.NoError(t, err)
	assert.Same(t, accepted, got)
	s.stream = stream
	got, err = s.getOrAcceptStream()
	require.NoError(t, err)
	assert.Same(t, stream, got)

	failing := &WebTransportSession{sess: &fakeWebTransportSession{acceptErr: errors.New("accept failed")}, readLimit: 16}
	got, err = failing.getOrAcceptStream()
	assert.Nil(t, got)
	assert.EqualError(t, err, "accept failed")
}

func TestNewWebTransportSession_AdaptsConcreteSession(t *testing.T) {
	concrete := &webtransport.Session{}

	session := NewWebTransportSession(concrete)

	assert.Same(t, concrete, session.sess)
}

func TestWebTransportSessionRetainsDeadlinesBeforeFirstStream(t *testing.T) {
	s := NewWebTransportSession(nil)
	readAt := time.Now().Add(time.Second)
	writeAt := readAt.Add(time.Second)
	require.NoError(t, s.SetReadDeadline(readAt))
	require.NoError(t, s.SetWriteDeadline(writeAt))
	// The peer accepts its first bidirectional stream only after setupConnection.
	stream := &fakeWebTransportStream{readData: []byte(`{"type":"join"}`)}
	s.stream = stream
	_, _, err := s.ReadMessage()
	require.NoError(t, err)
	assert.Equal(t, readAt, stream.readDeadlineAt)
	assert.Equal(t, writeAt, stream.writeDeadlineAt)
	require.NoError(t, s.WriteMessage(websocket.TextMessage, []byte(`{"type":"ready"}`)))
	assert.Equal(t, writeAt, stream.writeDeadlineAt)
}

func TestWebTransportSessionRejectsUnenforceablePendingReadDeadline(t *testing.T) {
	s := NewWebTransportSession(nil)
	require.NoError(t, s.SetReadDeadline(time.Now().Add(time.Second)))
	expected := errors.New("read deadline unavailable")
	s.stream = &fakeWebTransportStream{readData: []byte(`{"type":"join"}`), readDeadline: expected}
	_, data, err := s.ReadMessage()
	require.ErrorIs(t, err, expected)
	assert.Nil(t, data)
}

type deadlineInspectWebTransportSession struct {
	fakeWebTransportSession
	acceptCalls    int
	acceptDeadline time.Time
	datagramCalls  int
}

func (s *deadlineInspectWebTransportSession) AcceptStream(ctx context.Context) (*webtransport.Stream, error) {
	s.acceptCalls++
	s.acceptDeadline, _ = ctx.Deadline()
	return nil, ctx.Err()
}

func (s *deadlineInspectWebTransportSession) SendDatagram([]byte) error {
	s.datagramCalls++
	return nil
}

func TestWebTransportExpiredWriteDeadlineCannotFallBackToDatagram(t *testing.T) {
	session := &deadlineInspectWebTransportSession{}
	s := &WebTransportSession{sess: session}
	require.NoError(t, s.SetWriteDeadline(time.Now().Add(-time.Second)))
	err := s.WriteMessage(websocket.TextMessage, []byte(`{"type":"notification"}`))
	require.ErrorIs(t, err, context.DeadlineExceeded)
	assert.Zero(t, session.datagramCalls, "datagram fallback must not bypass an expired write deadline")
}

func TestWebTransportAcceptHonorsEarliestPendingDeadline(t *testing.T) {
	now := time.Now()
	for _, test := range []struct {
		name    string
		readAt  time.Time
		writeAt time.Time
		want    time.Time
		expired bool
	}{
		{name: "read before write", readAt: now.Add(2 * time.Second), writeAt: now.Add(3 * time.Second), want: now.Add(2 * time.Second)},
		{name: "write before read", readAt: now.Add(3 * time.Second), writeAt: now.Add(2 * time.Second), want: now.Add(2 * time.Second)},
		{name: "read only", readAt: now.Add(2 * time.Second), want: now.Add(2 * time.Second)},
		{name: "write only", writeAt: now.Add(2 * time.Second), want: now.Add(2 * time.Second)},
		{name: "expired read", readAt: now.Add(-time.Second), expired: true},
		{name: "expired write", writeAt: now.Add(-time.Second), expired: true},
		{name: "zero deadlines keep bounded accept"},
		{name: "later deadlines keep bounded accept", readAt: now.Add(time.Hour), writeAt: now.Add(time.Hour)},
	} {
		t.Run(test.name, func(t *testing.T) {
			session := &deadlineInspectWebTransportSession{}
			s := &WebTransportSession{sess: session}
			require.NoError(t, s.SetReadDeadline(test.readAt))
			require.NoError(t, s.SetWriteDeadline(test.writeAt))
			before := time.Now()
			_, err := s.getOrAcceptStream()
			if test.expired {
				require.ErrorIs(t, err, context.DeadlineExceeded)
				assert.Zero(t, session.acceptCalls, "an expired deadline must reject before transport I/O")
				return
			}
			require.NoError(t, err)
			require.Equal(t, 1, session.acceptCalls)
			if !test.want.IsZero() {
				assert.Equal(t, test.want, session.acceptDeadline)
			} else {
				assert.False(t, session.acceptDeadline.Before(before.Add(10*time.Second)))
				assert.False(t, session.acceptDeadline.After(time.Now().Add(10*time.Second)))
			}
		})
	}
}

func TestWebTransportStreamDeadlineFailureCannotFallBackToDatagram(t *testing.T) {
	session := &deadlineInspectWebTransportSession{}
	expected := errors.New("write deadline unavailable")
	s := &WebTransportSession{sess: session, stream: &fakeWebTransportStream{writeDeadline: expected}}
	require.ErrorIs(t, s.SetWriteDeadline(time.Now().Add(time.Minute)), expected)
	err := s.WriteMessage(websocket.TextMessage, []byte(`{"type":"notification"}`))
	require.ErrorIs(t, err, expected)
	assert.Zero(t, session.datagramCalls, "a stream deadline failure must not switch to an unchecked transport")
}

func TestWebTransportValidWriteDeadlinePreservesDatagramFallback(t *testing.T) {
	session := &deadlineInspectWebTransportSession{}
	s := &WebTransportSession{sess: session}
	require.NoError(t, s.SetWriteDeadline(time.Now().Add(time.Minute)))
	require.NoError(t, s.WriteMessage(websocket.TextMessage, []byte(`{"type":"notification"}`)))
	assert.Equal(t, 1, session.datagramCalls)
}

type blockingAcceptWebTransportSession struct {
	fakeWebTransportSession
	entered       chan struct{}
	release       chan struct{}
	datagramCalls int
}

func (s *blockingAcceptWebTransportSession) AcceptStream(context.Context) (*webtransport.Stream, error) {
	close(s.entered)
	<-s.release
	return s.accepted, s.acceptErr
}

func (s *blockingAcceptWebTransportSession) SendDatagram([]byte) error {
	s.datagramCalls++
	return s.datagramErr
}

func TestWebTransportSessionDoesNotHoldStreamMuAcrossAcceptStream(t *testing.T) {
	accepted := &webtransport.Stream{}
	transport := &blockingAcceptWebTransportSession{
		fakeWebTransportSession: fakeWebTransportSession{accepted: accepted},
		entered:                 make(chan struct{}),
		release:                 make(chan struct{}),
	}
	s := &WebTransportSession{sess: transport}

	firstDone := make(chan webTransportStream, 1)
	firstErr := make(chan error, 1)
	go func() {
		st, err := s.getOrAcceptStream()
		firstErr <- err
		firstDone <- st
	}()

	<-transport.entered

	deadlineDone := make(chan error, 3)
	go func() {
		deadlineDone <- s.SetWriteDeadline(time.Now().Add(time.Minute))
	}()
	go func() {
		deadlineDone <- s.SetReadDeadline(time.Now().Add(time.Minute))
	}()
	go func() {
		deadlineDone <- s.writeDatagram([]byte(`{"type":"notify"}`))
	}()

	for range 3 {
		select {
		case err := <-deadlineDone:
			require.NoError(t, err)
		case <-time.After(500 * time.Millisecond):
			close(transport.release)
			t.Fatal("deadline/datagram operation blocked on AcceptStream")
		}
	}
	assert.Equal(t, 1, transport.datagramCalls)

	// Start a second getOrAcceptStream that waits on acceptMu while the first
	// completes, exercising the double-checked existingStream() path.
	secondDone := make(chan webTransportStream, 1)
	secondErr := make(chan error, 1)
	go func() {
		st, err := s.getOrAcceptStream()
		secondErr <- err
		secondDone <- st
	}()

	// Detach stream before releasing so applyStreamDeadlines is not called on zero-value *webtransport.Stream.
	// Note: s.stream is set to accepted inside getOrAcceptStream, and applyStreamDeadlines runs only if
	// readDeadline/writeDeadline are non-zero; reset them to zero so &webtransport.Stream{} doesn't panic.
	require.NoError(t, s.SetReadDeadline(time.Time{}))
	require.NoError(t, s.SetWriteDeadline(time.Time{}))
	// Give the second goroutine a moment to pass the fast-path check and block on acceptMu.
	time.Sleep(15 * time.Millisecond)
	close(transport.release)

	require.NoError(t, <-firstErr)
	assert.Same(t, accepted, <-firstDone)
	require.NoError(t, <-secondErr)
	assert.Same(t, accepted, <-secondDone)
}

func TestWebTransportSessionAcceptCloseRaceReturnsEOF(t *testing.T) {
	transport := &blockingAcceptWebTransportSession{
		fakeWebTransportSession: fakeWebTransportSession{accepted: &webtransport.Stream{}},
		entered:                 make(chan struct{}),
		release:                 make(chan struct{}),
	}
	s := &WebTransportSession{sess: transport}

	errCh := make(chan error, 1)
	go func() {
		_, err := s.getOrAcceptStream()
		errCh <- err
	}()

	<-transport.entered
	require.NoError(t, s.Close())
	close(transport.release)

	require.ErrorIs(t, <-errCh, io.EOF)
}

type wtReadDeadlineTrackingConn struct {
	payloads         [][]byte
	readDeadlines    []time.Time
	setDeadlineErrAt int
	setDeadlineErr   error
}

func (c *wtReadDeadlineTrackingConn) ReadMessage() (int, []byte, error) {
	if len(c.payloads) == 0 {
		return 0, nil, io.EOF
	}
	p := c.payloads[0]
	c.payloads = c.payloads[1:]
	return websocket.TextMessage, p, nil
}

func (c *wtReadDeadlineTrackingConn) WriteMessage(int, []byte) error { return nil }
func (c *wtReadDeadlineTrackingConn) Close() error                   { return nil }
func (c *wtReadDeadlineTrackingConn) SetReadLimit(int64)             {}
func (c *wtReadDeadlineTrackingConn) SetReadDeadline(t time.Time) error {
	c.readDeadlines = append(c.readDeadlines, t)
	if c.setDeadlineErrAt > 0 && len(c.readDeadlines) >= c.setDeadlineErrAt {
		return c.setDeadlineErr
	}
	return nil
}
func (c *wtReadDeadlineTrackingConn) SetWriteDeadline(time.Time) error { return nil }
func (c *wtReadDeadlineTrackingConn) SetPongHandler(func(string) error) {
}
func (c *wtReadDeadlineTrackingConn) RemoteAddr() net.Addr {
	return &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 443}
}
func (c *wtReadDeadlineTrackingConn) TransportType() string { return "webtransport" }

func TestClientProcessNextMessageExtendsWebTransportReadDeadline(t *testing.T) {
	t.Run("refreshes read deadline on valid read", func(t *testing.T) {
		h := setupTestHub()
		h.sessionRevocationCheck = func(context.Context, string) error { return nil }
		conn := &wtReadDeadlineTrackingConn{
			payloads: [][]byte{
				[]byte(fmt.Sprintf(`{"type":"heartbeat_ping","nonce":%q}`, aud337ValidNonce())),
			},
		}
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		client := &Client{
			ID:               "wt-deadline-client",
			UserID:           "wt-user",
			SessionJTI:       "wt-jti",
			SessionExpiresAt: time.Now().Add(time.Hour),
			Hub:              h,
			Conn:             conn,
			Rooms:            make(map[string]bool),
			Send:             make(chan []byte, 4),
			ctx:              ctx,
			cancel:           cancel,
		}
		client.setupConnection()
		require.Len(t, conn.readDeadlines, 1)

		time.Sleep(15 * time.Millisecond)
		require.True(t, client.processNextMessage(client.ctx))
		require.Len(t, conn.readDeadlines, 2)
		assert.True(t, conn.readDeadlines[1].After(conn.readDeadlines[0]),
			"valid WebTransport read must extend SetReadDeadline beyond initial T0+60s")
	})

	t.Run("logs and continues when SetReadDeadline fails", func(t *testing.T) {
		h := setupTestHub()
		h.sessionRevocationCheck = func(context.Context, string) error { return nil }
		conn := &wtReadDeadlineTrackingConn{
			payloads: [][]byte{
				[]byte(fmt.Sprintf(`{"type":"heartbeat_ping","nonce":%q}`, aud337ValidNonce())),
			},
			setDeadlineErrAt: 2,
			setDeadlineErr:   errors.New("deadline update failed"),
		}
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		client := &Client{
			ID:               "wt-deadline-err-client",
			UserID:           "wt-user",
			SessionJTI:       "wt-jti",
			SessionExpiresAt: time.Now().Add(time.Hour),
			Hub:              h,
			Conn:             conn,
			Rooms:            make(map[string]bool),
			Send:             make(chan []byte, 4),
			ctx:              ctx,
			cancel:           cancel,
		}
		client.setupConnection()
		require.True(t, client.processNextMessage(client.ctx))
		require.Len(t, conn.readDeadlines, 2)
	})
}
