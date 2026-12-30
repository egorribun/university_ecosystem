package hub

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestWriteQueuedRoomMessageResumesAfterAdmissionOpens(t *testing.T) {
	const userID = "11111111-1111-4111-8111-111111111111"
	const roomID = "22222222-2222-4222-8222-222222222222"
	const frame = `{"type":"chat","room":"22222222-2222-4222-8222-222222222222"}`

	h := setupTestHub()
	client, session := newRevocationTestClient(h, "queued-resumes", userID, "session-jti")
	client.JoinRoom(roomID)
	client.sessionCheckedUntil = time.Now().Add(time.Minute)
	observedCtx := &observedDoneContext{Context: client.ctx, observed: make(chan struct{})}
	client.ctx = observedCtx

	barrier := h.roomMembershipLock(userID, roomID)
	barrier.Lock()
	barrier.entry.mutationPending = true
	barrier.unlockRetained()
	barrierHeld := true
	releaseBarrier := func() {
		if !barrierHeld {
			return
		}
		barrier.Lock()
		barrier.entry.mutationPending = false
		barrier.entry.signalChangedLocked()
		barrier.unlockRetained()
		barrier.release()
		barrierHeld = false
	}

	writeDone := make(chan error, 1)
	writerFinished := false
	t.Cleanup(func() {
		releaseBarrier()
		client.cancel()
		if !writerFinished {
			select {
			case <-writeDone:
			case <-time.After(2 * time.Second):
				t.Error("queued room writer did not exit during cleanup")
			}
		}
	})
	go func() { writeDone <- client.writeQueuedMessage([]byte(frame), true) }()

	waitRoomMembershipSignal(t, observedCtx.observed, "queued room writer did not wait for the admission permit")
	session.mu.Lock()
	writesBeforeAdmission := len(session.writes)
	session.mu.Unlock()
	require.Zero(t, writesBeforeAdmission, "room frame must remain queued while admission is closed")

	releaseBarrier()
	select {
	case err := <-writeDone:
		writerFinished = true
		require.NoError(t, err)
	case <-time.After(2 * time.Second):
		t.Fatal("queued room writer did not resume after admission opened")
	}

	session.mu.Lock()
	writes := append([]recordedSessionWrite(nil), session.writes...)
	session.mu.Unlock()
	require.Len(t, writes, 1)
	require.Equal(t, []byte(frame), writes[0].data)
}
