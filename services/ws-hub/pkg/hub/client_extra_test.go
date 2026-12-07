package hub

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

func TestWritePump_WriteMessageError(t *testing.T) {
	h := setupTestHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go h.Run(ctx)

	srv, cli := newConnPair(t)
	c := newClientOn(h, srv, "c-werr", "u-werr")

	// Close both ends to trigger write error
	if err := srv.Close(); err != nil {
		t.Log(err)
	}
	if err := cli.Close(); err != nil {
		t.Log(err)
	}

	// Put a message in Send
	c.Send <- []byte("msg")

	// Run WritePump, it should attempt to write and fail, returning immediately
	done := make(chan struct{})
	go func() {
		c.WritePump()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("WritePump did not exit on WriteMessage error")
	}
}

func TestWritePump_CloseMessageError(t *testing.T) {
	h := setupTestHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go h.Run(ctx)

	srv, cli := newConnPair(t)
	c := newClientOn(h, srv, "c-close-err", "u-close-err")

	// Close the connection to force close message write to fail
	if err := srv.Close(); err != nil {
		t.Log(err)
	}
	if err := cli.Close(); err != nil {
		t.Log(err)
	}

	safeClose(c.Send)

	done := make(chan struct{})
	go func() {
		c.WritePump()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("WritePump did not exit on CloseMessage error")
	}
}

func TestClient_ReadPump_ErrorPaths(t *testing.T) {
	h := setupTestHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go h.Run(ctx)

	srv, cli := newConnPair(t)
	c := newClientOn(h, srv, "c-read-err", "u-read-err")

	// Add to registered list so unregister works
	h.Register <- c

	// Close client connection immediately to trigger read error inside ReadPump
	if err := cli.Close(); err != nil {
		t.Log(err)
	}

	done := make(chan struct{})
	go func() {
		c.ReadPump(c.ctx)
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ReadPump did not exit on ReadMessage error")
	}
}

func TestClient_NilHubAndLoggerSafety(t *testing.T) {
	var nilClient *Client
	assert.Nil(t, nilClient.log())

	noHub := &Client{
		ID:    "no-hub",
		Rooms: make(map[string]bool),
		Send:  make(chan []byte, 2),
		ctx:   context.Background(),
	}
	assert.Nil(t, noHub.log())
	assert.False(t, noHub.rejectOversizedMessage(make([]byte, 10)))
	assert.True(t, noHub.rejectOversizedMessage(make([]byte, 61*1024)))
	assert.NotPanics(t, func() {
		noHub.handleIncomingMessage(context.Background(), Message{Type: "unknown"}, nil)
		safeClose(noHub.Send)
		noHub.WritePump()
	})

	loggerlessHub := &Hub{
		Clients: make(map[string]*Client),
		Rooms:   make(map[string]map[*Client]bool),
	}
	withLoggerlessHub := &Client{
		ID:    "loggerless",
		Rooms: make(map[string]bool),
		Hub:   loggerlessHub,
		ctx:   context.Background(),
	}
	assert.Nil(t, withLoggerlessHub.log())
	assert.NotPanics(t, func() {
		withLoggerlessHub.JoinRoom("room-1")
	})
}
