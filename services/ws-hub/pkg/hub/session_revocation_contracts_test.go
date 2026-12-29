package hub

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func findTimeoutLogEntry(t *testing.T, raw string) map[string]any {
	t.Helper()
	entries, err := decodeJSONLogLines(raw)
	require.NoError(t, err)
	for _, entry := range entries {
		if entry["event"] == "session_revocation_subscribe_timeout" {
			return entry
		}
	}
	require.Failf(t, "timeout log not found", "logs=%s", raw)
	return nil
}

func TestSessionRevocationStartupTimeoutBeforePubSubLogsLimit(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	release := make(chan struct{})
	serverFinished := make(chan struct{})
	go func() {
		defer close(serverFinished)
		connection, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		defer func() { _ = connection.Close() }()
		<-release
	}()
	t.Cleanup(func() {
		close(release)
		require.NoError(t, listener.Close())
		select {
		case <-serverFinished:
		case <-time.After(time.Second):
			t.Error("black-hole test server did not exit")
		}
	})

	redisClient := goredis.NewClient(&goredis.Options{
		Addr:            listener.Addr().String(),
		Protocol:        2,
		DisableIdentity: true,
		DialTimeout:     time.Second,
		ReadTimeout:     -1,
		MaxRetries:      0,
	})
	t.Cleanup(func() { require.NoError(t, redisClient.Close()) })

	logs := &lockedLogBuffer{}
	h := mustNewTestHub(t, nil, slog.New(slog.NewJSONHandler(logs, nil)), nil, nil, nil, redisClient)
	const limit = 200 * time.Millisecond
	h.sessionRevocationSubscribeTimeout = limit
	t.Cleanup(h.Stop)

	err = h.StartSessionRevocationListener(context.Background())
	require.ErrorIs(t, err, context.DeadlineExceeded)

	entry := findTimeoutLogEntry(t, logs.String())
	assert.Equal(t, "ERROR", entry["level"])
	assert.Equal(t, "session_revocation_subscribe_timeout", entry["event"])
	assert.Equal(t, limit.String(), entry["limit"])
	assert.Equal(t, "Redis did not confirm the session revocation subscription in time; ws-hub does not start without revocation", entry["msg"])
}

func TestSessionRevocationReceiveTimeoutJoinsUnderlyingErrorAndLogsDetails(t *testing.T) {
	server := newStalledSubscribeServer(t)
	redisClient := goredis.NewClient(&goredis.Options{
		Addr:            server.Addr(),
		Protocol:        2,
		DisableIdentity: true,
		MaxRetries:      0,
	})
	t.Cleanup(func() { require.NoError(t, redisClient.Close()) })

	logs := &lockedLogBuffer{}
	h := mustNewTestHub(t, nil, slog.New(slog.NewJSONHandler(logs, nil)), nil, nil, nil, redisClient)
	const limit = 200 * time.Millisecond
	h.sessionRevocationSubscribeTimeout = limit
	t.Cleanup(h.Stop)

	err := h.StartSessionRevocationListener(context.Background())
	require.ErrorIs(t, err, context.DeadlineExceeded)
	assert.NotEqual(t, "subscribe to session revocations: context deadline exceeded", err.Error())

	entry := findTimeoutLogEntry(t, logs.String())
	assert.Equal(t, "ERROR", entry["level"])
	assert.Equal(t, "session_revocation_subscribe_timeout", entry["event"])
	assert.Equal(t, limit.String(), entry["limit"])
	assert.Equal(t, "Redis did not confirm the session revocation subscription in time; ws-hub does not start without revocation", entry["msg"])
}

func TestSessionRevocationConfirmationRacingAbortFailsClosed(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	subscribeSeen := make(chan struct{})
	sendConfirm := make(chan struct{})
	confirmSent := make(chan struct{})
	serverStop := make(chan struct{})
	serverFinished := make(chan struct{})
	go func() {
		defer close(serverFinished)
		connection, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		defer func() { _ = connection.Close() }()
		reader := bufio.NewReader(connection)
		for {
			command, readErr := readRESPCommand(reader)
			if readErr != nil {
				return
			}
			if len(command) > 0 && strings.EqualFold(command[0], "subscribe") {
				close(subscribeSeen)
				select {
				case <-sendConfirm:
				case <-serverStop:
					return
				}
				ack := fmt.Sprintf("*3\r\n$9\r\nsubscribe\r\n$%d\r\n%s\r\n:1\r\n", len(sessionRevocationsChannel), sessionRevocationsChannel)
				if _, writeErr := io.WriteString(connection, ack); writeErr == nil {
					close(confirmSent)
				}
				<-serverStop
				return
			}
			reply := "+OK\r\n"
			if len(command) > 0 && strings.EqualFold(command[0], "hello") {
				reply = "-ERR unknown command 'HELLO'\r\n"
			}
			if _, writeErr := io.WriteString(connection, reply); writeErr != nil {
				return
			}
		}
	}()

	var captured atomic.Pointer[sessionRevocationSubscriber]
	var confirmOnce sync.Once
	var abortCalled atomic.Bool
	oldClose := closeSessionRevocationSubscriberFunc
	closeSessionRevocationSubscriberFunc = func(subscriber *sessionRevocationSubscriber) error {
		captured.Store(subscriber)
		abortCalled.Store(true)
		confirmOnce.Do(func() { close(sendConfirm) })
		return nil
	}

	redisClient := goredis.NewClient(&goredis.Options{
		Addr:            listener.Addr().String(),
		Protocol:        2,
		DisableIdentity: true,
		DialTimeout:     time.Second,
		ReadTimeout:     -1,
		MaxRetries:      0,
	})
	t.Cleanup(func() { require.NoError(t, redisClient.Close()) })

	logs := &lockedLogBuffer{}
	h := mustNewTestHub(t, nil, slog.New(slog.NewJSONHandler(logs, nil)), nil, nil, nil, redisClient)
	const limit = 250 * time.Millisecond
	h.sessionRevocationSubscribeTimeout = limit
	t.Cleanup(h.Stop)
	t.Cleanup(func() {
		closeSessionRevocationSubscriberFunc = oldClose
		confirmOnce.Do(func() { close(sendConfirm) })
		close(serverStop)
		require.NoError(t, listener.Close())
		select {
		case <-serverFinished:
		case <-time.After(time.Second):
			t.Error("confirmation race test server did not exit")
		}
		if sub := captured.Load(); sub != nil {
			require.NoError(t, sub.close())
		}
	})

	startResult := make(chan error, 1)
	go func() { startResult <- h.StartSessionRevocationListener(context.Background()) }()

	select {
	case <-subscribeSeen:
	case <-time.After(2 * time.Second):
		t.Fatal("listener did not send SUBSCRIBE")
	}

	select {
	case err = <-startResult:
	case <-time.After(5 * time.Second):
		t.Fatal("StartSessionRevocationListener did not return after abort")
	}

	select {
	case <-confirmSent:
	case <-time.After(time.Second):
		t.Fatal("test server did not send SUBSCRIBE confirmation")
	}

	assert.True(t, abortCalled.Load())
	require.ErrorIs(t, err, context.DeadlineExceeded)
	entry := findTimeoutLogEntry(t, logs.String())
	assert.Equal(t, "ERROR", entry["level"])
	assert.Equal(t, "session_revocation_subscribe_timeout", entry["event"])
	assert.Equal(t, limit.String(), entry["limit"])
	h.lifecycleMu.Lock()
	assert.Nil(t, h.sessionRevocationCancel)
	h.lifecycleMu.Unlock()
}

func TestReportSessionRevocationStartLimitGuardsLoggerAndNonTimeout(t *testing.T) {
	t.Run("nil logger does not panic on deadline exceeded", func(t *testing.T) {
		expired, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer cancel()
		h := &Hub{}
		assert.NotPanics(t, func() {
			h.reportSessionRevocationStartLimit(context.Background(), expired, 250*time.Millisecond)
		})
	})

	t.Run("active and canceled contexts emit no timeout log", func(t *testing.T) {
		var logs bytes.Buffer
		h := &Hub{Logger: slog.New(slog.NewJSONHandler(&logs, nil))}
		canceled, cancel := context.WithCancel(context.Background())
		cancel()

		h.reportSessionRevocationStartLimit(context.Background(), context.Background(), 250*time.Millisecond)
		h.reportSessionRevocationStartLimit(context.Background(), canceled, 250*time.Millisecond)

		assert.Empty(t, logs.String())
	})
}
