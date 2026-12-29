package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRecoveryJitterDelayExactBoundariesAndByteAssembly(t *testing.T) {
	oldRand := readRecoveryRand
	t.Cleanup(func() { readRecoveryRand = oldRand })

	cases := []struct {
		name string
		raw  [8]byte
		want time.Duration
	}{
		{
			name: "exact five second max jitter is reachable",
			raw:  [8]byte{0x00, 0xf2, 0x05, 0x2a, 0x01, 0x00, 0x00, 0x00},
			want: 5 * time.Second,
		},
		{
			name: "five second plus one nanosecond wraps to zero",
			raw:  [8]byte{0x01, 0xf2, 0x05, 0x2a, 0x01, 0x00, 0x00, 0x00},
			want: 0,
		},
		{
			name: "byte zero contributes lowest nanosecond",
			raw:  [8]byte{0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00},
			want: time.Nanosecond,
		},
		{
			name: "byte four contributes bit thirty two",
			raw:  [8]byte{0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00},
			want: 4294967296,
		},
		{
			name: "byte five contributes bit forty",
			raw:  [8]byte{0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00},
			want: 4511627557,
		},
		{
			name: "byte six contributes bit forty eight",
			raw:  [8]byte{0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00},
			want: 4976654362,
		},
		{
			name: "byte seven bit six is preserved",
			raw:  [8]byte{0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40},
			want: 2505050701,
		},
		{
			name: "byte seven retains all non-sign bits",
			raw:  [8]byte{0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x7f},
			want: 986584984,
		},
		{
			name: "byte seven sign bit is masked off",
			raw:  [8]byte{0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80},
			want: 0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			readRecoveryRand = func(p []byte) (int, error) {
				return copy(p, tc.raw[:]), nil
			}
			assert.Equal(t, tc.want, recoveryJitterDelay())
		})
	}
}

func TestRecoveryDisconnectDelayAlwaysRejectsCanceledContextAtZeroDelay(t *testing.T) {
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()

	for range 64 {
		require.False(t, recoveryDisconnectDelayFunc(cancelled, 0))
	}
}

func TestChatRecoveryGapPurgedBoundaries(t *testing.T) {
	assert.True(t, chatRecoveryGapPurged(10, nats.StreamState{Msgs: 0, FirstSeq: 0, LastSeq: 12}))
	assert.True(t, chatRecoveryGapPurged(10, nats.StreamState{Msgs: 0, FirstSeq: 11, LastSeq: 12}))
	assert.False(t, chatRecoveryGapPurged(10, nats.StreamState{Msgs: 1, FirstSeq: 11, LastSeq: 11}))
	assert.True(t, chatRecoveryGapPurged(10, nats.StreamState{Msgs: 0, FirstSeq: 12, LastSeq: 11}))
}

func TestRunRecoveryDisconnectPlanStopsImmediatelyOnDelayCancelAndStop(t *testing.T) {
	t.Run("delay cancellation returns without calling delay for later clients", func(t *testing.T) {
		oldDelay := recoveryDisconnectDelayFunc
		t.Cleanup(func() { recoveryDisconnectDelayFunc = oldDelay })

		h := setupTestHub()
		ctx := context.Background()
		c1, _ := attachTestClient(t, h, ctx, "cancel-c1", "u1")
		c2, _ := attachTestClient(t, h, ctx, "cancel-c2", "u2")
		var delayCalls atomic.Int32
		recoveryDisconnectDelayFunc = func(context.Context, time.Duration) bool {
			delayCalls.Add(1)
			return false
		}

		h.runRecoveryDisconnectPlan(ctx, []scheduledClientDisconnect{
			{client: c1, delay: 0},
			{client: c2, delay: time.Second},
		})

		assert.Equal(t, int32(1), delayCalls.Load())
		assert.False(t, c1.evictionScheduled.Load())
		assert.False(t, c2.evictionScheduled.Load())
		h.mu.RLock()
		assert.Contains(t, h.Clients, c1.ID)
		assert.Contains(t, h.Clients, c2.ID)
		h.mu.RUnlock()
	})

	t.Run("hub stop returns without calling delay for later clients", func(t *testing.T) {
		oldDelay := recoveryDisconnectDelayFunc
		t.Cleanup(func() { recoveryDisconnectDelayFunc = oldDelay })

		h := setupTestHub()
		ctx := context.Background()
		c1, _ := attachTestClient(t, h, ctx, "stop-c1", "u1")
		c2, _ := attachTestClient(t, h, ctx, "stop-c2", "u2")
		var delayCalls atomic.Int32
		recoveryDisconnectDelayFunc = func(context.Context, time.Duration) bool {
			delayCalls.Add(1)
			h.stopped.Store(true)
			return true
		}

		h.runRecoveryDisconnectPlan(ctx, []scheduledClientDisconnect{
			{client: c1, delay: 0},
			{client: c2, delay: time.Second},
		})

		assert.Equal(t, int32(1), delayCalls.Load())
		assert.False(t, c1.evictionScheduled.Load())
		assert.False(t, c2.evictionScheduled.Load())
		h.mu.RLock()
		assert.Contains(t, h.Clients, c1.ID)
		assert.Contains(t, h.Clients, c2.ID)
		h.mu.RUnlock()
	})
}

func TestRunRecoveryDisconnectPlanSkipsAlreadyScheduledAndReservesClose(t *testing.T) {
	t.Run("already scheduled entry does not block subsequent client", func(t *testing.T) {
		stubInstantRecoveryDelay(t)
		h := setupTestHub()
		h.maxClients = maxParallelClientCloses + 4
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)

		already, _ := attachTestClient(t, h, ctx, "already-first", "u1")
		pending, pendingPeer := attachTestClient(t, h, ctx, "pending-second", "u2")
		already.evictionScheduled.Store(true)

		h.runRecoveryDisconnectPlan(ctx, []scheduledClientDisconnect{
			{client: already, delay: 0},
			{client: pending, delay: 0},
		})

		assertPeerClosedWithTryAgainLater(t, pendingPeer)
		assert.False(t, already.hasReservedControlClose())
		h.mu.RLock()
		_, alreadyConnected := h.Clients[already.ID]
		_, pendingConnected := h.Clients[pending.ID]
		h.mu.RUnlock()
		assert.True(t, alreadyConnected)
		assert.False(t, pendingConnected)
	})

	t.Run("reserves try again later close before worker dequeues client", func(t *testing.T) {
		oldDelay := recoveryDisconnectDelayFunc
		t.Cleanup(func() { recoveryDisconnectDelayFunc = oldDelay })

		h := setupTestHub()
		h.maxClients = maxParallelClientCloses + 4
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)

		stalled := make([]*Client, maxParallelClientCloses)
		locked := make([]bool, maxParallelClientCloses)
		unlockAll := func() {
			for i, client := range stalled {
				if locked[i] {
					locked[i] = false
					client.writeMu.Unlock()
				}
			}
		}
		defer unlockAll()

		plan := make([]scheduledClientDisconnect, 0, maxParallelClientCloses+2)
		for i := range maxParallelClientCloses {
			sess := newBlockingWriteSession(false)
			client := newStalledTestClient(t, h, "stalled-"+string(rune('a'+i)), "u-stalled-"+string(rune('a'+i)), 1, sess)
			h.handleRegister(ctx, client)
			client.writeMu.Lock()
			locked[i] = true
			stalled[i] = client
			plan = append(plan, scheduledClientDisconnect{client: client, delay: 0})
		}

		target, targetSess := newRevocationTestClient(h, "queued-target", "u-target", "target-jti")
		h.handleRegister(ctx, target)
		sentinel, _ := newRevocationTestClient(h, "sentinel-target", "u-sentinel", "sentinel-jti")
		h.handleRegister(ctx, sentinel)
		plan = append(plan,
			scheduledClientDisconnect{client: target, delay: 0},
			scheduledClientDisconnect{client: sentinel, delay: 0},
		)

		atTarget := make(chan struct{})
		proceedTarget := make(chan struct{})
		atSentinel := make(chan struct{})
		proceedSentinel := make(chan struct{})
		var targetOnce, sentinelOnce sync.Once
		releaseTarget := func() { targetOnce.Do(func() { close(proceedTarget) }) }
		releaseSentinel := func() { sentinelOnce.Do(func() { close(proceedSentinel) }) }
		defer releaseTarget()
		defer releaseSentinel()
		var calls atomic.Int32
		recoveryDisconnectDelayFunc = func(context.Context, time.Duration) bool {
			call := int(calls.Add(1))
			switch call {
			case maxParallelClientCloses + 1:
				close(atTarget)
				<-proceedTarget
				return true
			case maxParallelClientCloses + 2:
				close(atSentinel)
				<-proceedSentinel
				return false
			default:
				return true
			}
		}

		done := make(chan struct{})
		go func() {
			defer close(done)
			h.runRecoveryDisconnectPlan(ctx, plan)
		}()

		select {
		case <-atTarget:
		case <-time.After(2 * time.Second):
			releaseTarget()
			releaseSentinel()
			unlockAll()
			t.Fatal("scheduler did not reach target item")
		}

		require.Eventually(t, func() bool {
			for _, client := range stalled {
				client.transportCloseStateMu.Lock()
				started := client.transportCloseStarted
				client.transportCloseStateMu.Unlock()
				if !started {
					return false
				}
			}
			return true
		}, 2*time.Second, time.Millisecond, "all worker slots must be occupied by stalled clients")

		releaseTarget()
		select {
		case <-atSentinel:
		case <-time.After(2 * time.Second):
			releaseSentinel()
			unlockAll()
			t.Fatal("scheduler blocked while queueing target into worker pool")
		}

		target.closeTransport("plain close")
		assert.False(t, sentinel.hasReservedControlClose())

		releaseSentinel()
		unlockAll()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("runRecoveryDisconnectPlan did not finish after releasing stalled clients")
		}

		targetSess.mu.Lock()
		defer targetSess.mu.Unlock()
		require.Len(t, targetSess.writes, 1)
		assert.Equal(t, websocket.CloseMessage, targetSess.writes[0].messageType)
		assert.Equal(t, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, recoveryDisconnectReason), targetSess.writes[0].data)
	})
}

func decodeJSONLogLines(raw string) ([]map[string]any, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	lines := strings.Split(trimmed, "\n")
	entries := make([]map[string]any, 0, len(lines))
	for _, line := range lines {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			return nil, err
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

func TestApplyChatRecoveryStateClearsPendingNaksAndLogs(t *testing.T) {
	t.Run("recreated stream clears pending nak and logs only recreation warning", func(t *testing.T) {
		var logs bytes.Buffer
		h := setupTestHub()
		h.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
		h.recordChatStreamSeq(10)
		h.recordChatStreamSeqNakFor(8, nil)

		h.applyChatRecoveryStateFor(
			context.Background(),
			nil,
			"2026-12-01T09:00:00Z",
			true,
			true,
			7,
			nats.StreamState{FirstSeq: 1, LastSeq: 20},
		)

		assert.Equal(t, uint64(20), h.effectiveLastChatSeq())
		assert.True(t, h.chatReplayPermanentlyDisabled.Load())
		assert.False(t, h.chatReplayAvailable.Load())
		assert.Equal(t, "2026-12-01T09:00:00Z", h.currentChatStreamIncarnation())
		entries, err := decodeJSONLogLines(logs.String())
		require.NoError(t, err)
		require.Len(t, entries, 1)
		assert.Equal(t, "WARN", entries[0]["level"])
		assert.Equal(t, "Chat stream was recreated; resume replay is disabled until the hub restarts", entries[0]["msg"])
		assert.NotContains(t, logs.String(), "purged messages")
	})

	t.Run("purged gap clears pending nak and logs exact metadata", func(t *testing.T) {
		var logs bytes.Buffer
		h := setupTestHub()
		h.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
		h.recordChatStreamSeq(12)
		h.recordChatStreamSeqNakFor(11, nil)

		h.applyChatRecoveryStateFor(
			context.Background(),
			nil,
			"same",
			false,
			true,
			10,
			nats.StreamState{FirstSeq: 12, LastSeq: 14},
		)

		assert.Equal(t, uint64(14), h.effectiveLastChatSeq())
		entries, err := decodeJSONLogLines(logs.String())
		require.NoError(t, err)
		require.Len(t, entries, 1)
		assert.Equal(t, "WARN", entries[0]["level"])
		assert.Equal(t, "Chat stream purged messages before consumer recovery; disconnecting clients to resynchronize", entries[0]["msg"])
		assert.Equal(t, float64(10), entries[0]["last_delivered_seq"])
		assert.Equal(t, float64(12), entries[0]["stream_first_seq"])
		assert.Equal(t, float64(14), entries[0]["stream_last_seq"])
	})

	t.Run("purged gap does not regress higher last sequence", func(t *testing.T) {
		var logs bytes.Buffer
		h := setupTestHub()
		h.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
		h.recordChatStreamSeq(20)
		h.recordChatStreamSeqNakFor(5, nil)

		h.applyChatRecoveryStateFor(
			context.Background(),
			nil,
			"same",
			false,
			true,
			4,
			nats.StreamState{FirstSeq: 10, LastSeq: 15},
		)

		assert.Equal(t, uint64(20), h.effectiveLastChatSeq())
		entries, err := decodeJSONLogLines(logs.String())
		require.NoError(t, err)
		require.Len(t, entries, 1)
		assert.Equal(t, float64(4), entries[0]["last_delivered_seq"])
		assert.Equal(t, float64(10), entries[0]["stream_first_seq"])
		assert.Equal(t, float64(15), entries[0]["stream_last_seq"])
	})
}

func TestResubscribeChatAndNotificationsNormalizesStreamCreatedToUTC(t *testing.T) {
	utcCreated := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	sameInstantPlusTwo := utcCreated.In(time.FixedZone("plus2", 2*3600))
	h, recorder, ctx := newWireChatRecoveryHub(t, utcCreated, nats.StreamState{
		Msgs:     10,
		FirstSeq: 1,
		LastSeq:  10,
	})
	client, _ := attachTestClient(t, h, ctx, "client-utc", "user-1")
	recorder.setStreamInfo(sameInstantPlusTwo, nats.StreamState{
		Msgs:     2,
		FirstSeq: 11,
		LastSeq:  12,
	})

	require.NoError(t, h.resubscribeChatAndNotifications(ctx))

	chatCfg := recorder.consumerForFilter(t, "chat.*")
	assert.Equal(t, "by_start_sequence", chatCfg["deliver_policy"])
	assert.Equal(t, float64(11), chatCfg["opt_start_seq"])
	assert.True(t, h.chatReplayAvailable.Load())
	h.mu.RLock()
	_, stillConnected := h.Clients[client.ID]
	h.mu.RUnlock()
	assert.True(t, stillConnected)
}
