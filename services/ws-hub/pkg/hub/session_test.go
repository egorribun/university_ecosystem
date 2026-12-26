package hub

import (
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWebSocketSession_Methods(t *testing.T) {
	srv, cli := newConnPair(t)

	sess := NewWebSocketSession(srv)
	assert.Equal(t, "websocket", sess.TransportType())
	assert.NotNil(t, sess.RemoteAddr())

	sess.SetReadLimit(1024)
	require.NoError(t, sess.SetReadDeadline(time.Now().Add(10*time.Second)))
	require.NoError(t, sess.SetWriteDeadline(time.Now().Add(10*time.Second)))
	sess.SetPongHandler(func(string) error { return nil })

	err := sess.WriteMessage(websocket.TextMessage, []byte("hello"))
	assert.NoError(t, err)

	_, msg, err := cli.ReadMessage()
	assert.NoError(t, err)
	assert.Equal(t, "hello", string(msg))

	err = sess.Close()
	assert.NoError(t, err)
}
