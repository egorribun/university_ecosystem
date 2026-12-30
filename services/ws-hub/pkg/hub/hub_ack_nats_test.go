// JetStream acknowledgement and NATS subscription contracts.
package hub

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
)

func TestSafeJetStreamAckNak_HandlesNilAndCoreMessages(t *testing.T) {
	assert.NotPanics(t, func() {
		safeAck(nil)
		safeNakWithDelay(nil, time.Second)
	})

	coreMessage := &nats.Msg{Subject: "chat.room-1", Data: []byte(`{}`)}
	assert.NotPanics(t, func() {
		safeAck(coreMessage)
		safeNakWithDelay(coreMessage, time.Millisecond)
	})
}

// TestBroadcastMessage_ClientEvictOnShutdown covers the case when the Hub is shut down while evicting a client on full buffer.
func TestBroadcastMessage_ClientEvictOnShutdown(t *testing.T) {
	h := setupTestHub()
	enableSecureReplayForTest(h)

	// Shut down the hub immediately
	h.ctx, h.ctxCancel = context.WithCancel(context.Background())
	h.ctxCancel() // hub context is done!

	c := &Client{
		ID:     "evicted-client",
		UserID: "user-1",
		Rooms:  make(map[string]bool),
		Hub:    h,
		ctx:    context.Background(),
		Send:   make(chan []byte, 1), // buffer size 1
	}

	// Register client in h.Clients and room-1 for sequenced room broadcast
	h.mu.Lock()
	h.Clients[c.ID] = c
	h.Rooms["room-1"] = map[*Client]bool{c: true}
	h.mu.Unlock()
	c.mu.Lock()
	c.Rooms["room-1"] = true
	c.mu.Unlock()

	// Fill client's buffer
	c.Send <- []byte("initial")

	// Trigger sequenced room broadcast which will try to send but fail because client Send buffer is full
	msg := &Message{
		Type:                  "new_message",
		Room:                  "room-1",
		Payload:               json.RawMessage([]byte(`"hello world"`)),
		MessageReplayMetadata: &MessageReplayMetadata{Seq: 1, Stream: h.streamChat},
	}

	var closed int32

	h.broadcastMessage(context.Background(), msg)

	// First drain the initial message to allow another read or check closed status
	select {
	case m := <-c.Send:
		assert.Equal(t, "initial", string(m))
	case <-time.After(5 * time.Second):
		t.Fatal("Timeout waiting for initial message")
	}

	// Now verify c.Send channel is closed
	select {
	case _, ok := <-c.Send:
		if !ok {
			atomic.StoreInt32(&closed, 1)
		}
	case <-time.After(5 * time.Second):
		// timeout, channel not closed
	}

	assert.Equal(t, int32(1), atomic.LoadInt32(&closed), "c.Send should have been closed directly on hub shutdown")
}
