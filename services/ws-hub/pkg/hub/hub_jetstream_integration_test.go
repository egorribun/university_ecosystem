//go:build integration

package hub

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/require"
	tcnats "github.com/testcontainers/testcontainers-go/modules/nats"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

var integrationNamespaceCounter atomic.Uint64

func validateExternalNATSTestURL(rawURL string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "nats" && parsed.Scheme != "tls") {
		return fmt.Errorf("NATS_TEST_URL must be a valid nats:// or tls:// URL")
	}
	host := parsed.Hostname()
	if host == "localhost" {
		return nil
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("NATS_TEST_URL must target a loopback address")
	}
	return nil
}

func integrationNamespace(t *testing.T) string {
	t.Helper()
	name := strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			return r
		}
		return '_'
	}, t.Name())
	return fmt.Sprintf("%s_%d_%d", name, os.Getpid(), integrationNamespaceCounter.Add(1))
}

func addOwnedMemoryStream(t *testing.T, js nats.JetStreamContext, name string, subjects ...string) {
	t.Helper()
	_, err := js.AddStream(&nats.StreamConfig{
		Name:      name,
		Subjects:  subjects,
		Storage:   nats.MemoryStorage,
		Retention: nats.LimitsPolicy,
	})
	require.NoError(t, err)
	t.Cleanup(func() {
		require.NoError(t, js.DeleteStream(name), "delete test-owned stream %s", name)
	})
}

func TestExternalNATSTestURLRequiresLoopback(t *testing.T) {
	for _, rawURL := range []string{
		"nats://127.0.0.1:4222",
		"nats://[::1]:4222",
		"nats://localhost:4222",
	} {
		require.NoError(t, validateExternalNATSTestURL(rawURL), rawURL)
	}
	for _, rawURL := range []string{
		"nats://10.0.0.5:4222",
		"nats://example.com:4222",
		"nats://:4222",
		"not-a-url",
	} {
		require.Error(t, validateExternalNATSTestURL(rawURL), rawURL)
	}
}

func startJetStreamNATSContainer(t *testing.T) (*nats.Conn, nats.JetStreamContext) {
	t.Helper()
	ctx := context.Background()
	if connectionString := os.Getenv("NATS_TEST_URL"); connectionString != "" {
		require.NoError(t, validateExternalNATSTestURL(connectionString))
		nc, err := nats.Connect(connectionString)
		if nc != nil {
			t.Cleanup(nc.Close)
		}
		require.NoError(t, err)
		js, err := nc.JetStream()
		require.NoError(t, err)
		return nc, js
	}

	container, err := tcnats.Run(
		ctx,
		"nats:2.15.0-alpine@sha256:ac8f88a6494bffc2c2a5289a0ca61cb28a9145c11ba5677cf24265d07f46d8d4",
		natsContainerOptions(t, "ws-hub-nats", "ws-hub-jetstream-integration")...,
	)
	if container != nil {
		t.Cleanup(func() {
			if err := container.Terminate(context.Background()); err != nil {
				t.Logf("JetStream NATS container cleanup: %v", err)
			}
		})
	}
	if err != nil {
		t.Fatalf("JetStream NATS container start: %v", err)
	}
	if container == nil {
		t.Fatal("JetStream NATS container start returned nil container")
	}

	connectionString, err := container.ConnectionString(ctx)
	if err != nil {
		t.Fatalf("JetStream NATS connection string: %v", err)
	}

	nc, err := nats.Connect(connectionString)
	if nc != nil {
		t.Cleanup(nc.Close)
	}
	if err != nil {
		t.Fatalf("JetStream NATS connect: %v", err)
	}
	js, err := nc.JetStream()
	if err != nil {
		t.Fatalf("JetStream context: %v", err)
	}

	return nc, js
}

// subscribedSubjects names what a hub listens to: the filter subject of a
// JetStream consumer, the subject of a core subscription.
func subscribedSubjects(h *Hub) []string {
	subjects := make([]string, 0, len(h.subs))
	for _, sub := range h.subs {
		subject := sub.Subject
		if info, err := sub.ConsumerInfo(); err == nil {
			subject = info.Config.FilterSubject
		}
		subjects = append(subjects, subject)
	}
	return subjects
}

func TestIntegration_SubscribeToNATSJetStreamConsumers(t *testing.T) {
	nc, js := startJetStreamNATSContainer(t)
	namespace := integrationNamespace(t)
	chatStream := "CHAT_" + strings.ToUpper(namespace)
	notificationStream := "NOTIFICATIONS_" + strings.ToUpper(namespace)
	cacheInvalidationStream := "CACHE_INVALIDATIONS_" + strings.ToUpper(namespace)
	room := "multi-replica-" + strings.ToLower(namespace)
	addOwnedMemoryStream(t, js, chatStream, "chat."+room)
	addOwnedMemoryStream(t, js, notificationStream, "notifications."+strings.ToLower(namespace))
	addOwnedMemoryStream(t, js, cacheInvalidationStream, "cache.invalidate", "cache.revoke")

	cfg := &config.Config{
		MaxClients:          10,
		BroadcastBufferSize: 10,
		BroadcastWorkers:    1,
		ClientMsgRateLimit:  10,
		ClientMsgRateBurst:  10,
		EnableJetStream:     true,
		NatsStreamChat:      chatStream,
		InternalSecret:      "integration-replay-signing-secret",
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	cacheAuthClients := []*recordingAuthClient{{}, {}}
	hubs := []*Hub{
		trackTestHub(mustNewTestHub(t, nc, logger, cacheAuthClients[0], cfg, nil)),
		trackTestHub(mustNewTestHub(t, nc, logger, cacheAuthClients[1], cfg, nil)),
	}
	subjects := []string{
		"chat.*", "notifications.*", "cache.invalidate", "cache.revoke",
		"ws_hub.control", "keys.rotated", "ws_hub.presence",
	}
	for _, h := range hubs {
		t.Cleanup(h.Stop)
		require.NoError(t, h.SubscribeToNATS(ctx))
		require.ElementsMatch(t, subjects, subscribedSubjects(h))
		require.True(t, h.chatReplayAvailable.Load())
	}
	coreModeCfg := *cfg
	coreModeCfg.EnableJetStream = false
	coreModeAuth := &recordingAuthClient{}
	coreModeHub := trackTestHub(mustNewTestHub(t, nc, logger, coreModeAuth, &coreModeCfg, nil))
	t.Cleanup(coreModeHub.Stop)
	require.NoError(t, coreModeHub.SubscribeToNATS(ctx))
	require.ElementsMatch(t, subjects, subscribedSubjects(coreModeHub))
	require.False(t, coreModeHub.chatReplayAvailable.Load())

	payload := []byte(fmt.Sprintf(
		`{"type":"new_message","room":%q,"payload":{"chat_id":%q}}`, room, room,
	))
	_, err := js.Publish("chat."+room, payload)
	require.NoError(t, err)
	for _, h := range hubs {
		delivered := recvBroadcast(t, h)
		require.Equal(t, room, delivered.Room,
			"each replica must own an independent live consumer")
	}

	const revocationUser = "11111111-1111-1111-1111-111111111111"
	const revocationRoom = "22222222-2222-2222-2222-222222222222"
	const pureUser = "33333333-3333-3333-3333-333333333333"
	const pureRoom = "44444444-4444-4444-4444-444444444444"

	// A pure invalidation is live-only: running replicas apply it, but a replica that
	// starts later must not replay it. Only the room revocation is replayed.
	pureInvalidation := signedInvalidationPayload(t, cfg.InternalSecret, invalidationData{
		RoomID:    pureRoom,
		Timestamp: 5677,
		UserID:    pureUser,
	})
	_, err = js.Publish("cache.invalidate", pureInvalidation)
	require.NoError(t, err)
	revocation := signedInvalidationPayload(t, cfg.InternalSecret, invalidationData{
		EvictRoom: true,
		RoomID:    revocationRoom,
		Timestamp: 5678,
		UserID:    revocationUser,
	})
	_, err = js.Publish("cache.revoke", revocation)
	require.NoError(t, err)
	for _, auth := range append(cacheAuthClients, coreModeAuth) {
		require.Eventually(t, func() bool {
			return len(auth.calls()) == 2
		}, 2*time.Second, 10*time.Millisecond,
			"each hub replica must receive the pure invalidation and the persisted membership revocation")
		require.ElementsMatch(t, [][2]string{{pureUser, pureRoom}, {revocationUser, revocationRoom}}, auth.calls())
	}

	lateAuth := &recordingAuthClient{}
	lateHub := trackTestHub(mustNewTestHub(t, nc, logger, lateAuth, cfg, nil))
	t.Cleanup(lateHub.Stop)
	require.NoError(t, lateHub.SubscribeToNATS(ctx))
	require.Eventually(t, func() bool {
		return len(lateAuth.calls()) == 1
	}, 2*time.Second, 10*time.Millisecond,
		"a replica that starts after publication must replay the stored revocation")
	require.Equal(t, [][2]string{{revocationUser, revocationRoom}}, lateAuth.calls(),
		"pure invalidations are live-only and must not be replayed to a late replica")
}

func TestIntegration_OwnedStreamCleanupPreservesForeignStreams(t *testing.T) {
	nc, js := startJetStreamNATSContainer(t)
	require.True(t, nc.IsConnected())
	namespace := integrationNamespace(t)
	foreignStream := "FOREIGN_" + strings.ToUpper(namespace)
	ownedStream := "OWNED_" + strings.ToUpper(namespace)
	_, err := js.AddStream(&nats.StreamConfig{
		Name: foreignStream, Subjects: []string{"foreign." + strings.ToLower(namespace)}, Storage: nats.MemoryStorage,
	})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, js.DeleteStream(foreignStream)) })

	t.Run("owned stream lifecycle", func(t *testing.T) {
		addOwnedMemoryStream(t, js, ownedStream, "owned."+strings.ToLower(namespace))
		_, err := js.StreamInfo(ownedStream)
		require.NoError(t, err)
	})

	_, err = js.StreamInfo(ownedStream)
	require.ErrorIs(t, err, nats.ErrStreamNotFound)
	_, err = js.StreamInfo(foreignStream)
	require.NoError(t, err, "cleanup must not delete streams it did not register")
}

func TestIntegration_ClientReplayOfflineMessagesFromJetStream(t *testing.T) {
	const replayUserID = "00000000-0000-4000-8000-000000000001"
	nc, js := startJetStreamNATSContainer(t)
	namespace := integrationNamespace(t)
	chatStream := "CHAT_" + strings.ToUpper(namespace)
	room := "replay-" + strings.ToLower(namespace)
	addOwnedMemoryStream(t, js, chatStream, "chat."+room)

	cfg := &config.Config{
		MaxClients:          10,
		BroadcastBufferSize: 10,
		BroadcastWorkers:    1,
		ClientMsgRateLimit:  10,
		ClientMsgRateBurst:  10,
		EnableJetStream:     true,
		NatsStreamChat:      chatStream,
		InternalSecret:      "integration-replay-signing-secret",
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	h := trackTestHub(mustNewTestHub(t, nc, logger, &mockAuthClient{allowed: true}, cfg, nil))
	t.Cleanup(h.Stop)
	streamInfo, err := js.StreamInfo(chatStream)
	require.NoError(t, err)
	h.chatStreamIncarnation = streamInfo.Created.UTC().Format(time.RFC3339Nano)

	for index, id := range []string{"msg-1", "msg-2", "msg-3"} {
		message := &nats.Msg{
			Subject: "chat." + room,
			Header:  nats.Header{},
			Data: []byte(fmt.Sprintf(
				`{"type":"new_message","room":%q,"audience":[%q],"payload":{"index":%s}}`, room, replayUserID, strconv.Itoa(index),
			)),
		}
		message.Header.Set("Nats-Msg-Id", id)
		_, err := js.PublishMsg(message)
		require.NoError(t, err)
	}

	client := &Client{
		ID:     "replay-client",
		UserID: replayUserID,
		Hub:    h,
		ctx:    context.Background(),
		Send:   make(chan []byte, 10),
	}
	client.replayOfflineMessagesContext(client.ctx, room, 0, "msg-1")

	for _, wantIndex := range []float64{1, 2} {
		select {
		case raw := <-client.Send:
			var replayed map[string]any
			require.NoError(t, json.Unmarshal(raw, &replayed))
			require.Equal(t, true, replayed["replayed"])
			require.Equal(t, wantIndex, replayed["payload"].(map[string]any)["index"])
			require.NotZero(t, replayed["seq"])
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for replayed message %v", wantIndex)
		}
	}

	// A numeric stream sequence uses the other resume cursor and must replay
	// messages after the requested sequence without relying on message IDs.
	client.replayOfflineMessagesContext(client.ctx, room, 1, "")
	select {
	case raw := <-client.Send:
		var replayed map[string]any
		require.NoError(t, json.Unmarshal(raw, &replayed))
		require.Equal(t, float64(1), replayed["payload"].(map[string]any)["index"])
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for sequence-based replay")
	}
}
