package hub

// Coverage tests (testing session 16) for the NATS-handler branches the existing
// hub_nats_test.go leaves out: the appCtx.Done() early-return in
// handleCacheInvalidation. Mirrors the handleChatDeliveryFor cancelled/full tests.

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type scriptedJetStream struct {
	nats.JetStreamContext
	subscribe  func(string, nats.MsgHandler, ...nats.SubOpt) (*nats.Subscription, error)
	streamInfo func(string, ...nats.JSOpt) (*nats.StreamInfo, error)
}

func (s *scriptedJetStream) StreamInfo(name string, opts ...nats.JSOpt) (*nats.StreamInfo, error) {
	return s.streamInfo(name, opts...)
}

func (s *scriptedJetStream) Subscribe(subject string, handler nats.MsgHandler, opts ...nats.SubOpt) (*nats.Subscription, error) {
	return s.subscribe(subject, handler, opts...)
}

func TestHandleCacheInvalidation_CancelledContextReturnsEarly(t *testing.T) {
	auth := &recordingAuthClient{}
	h := newNatsTestHub(auth, "secret", 10)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	handler := h.handleCacheInvalidation(ctx)

	payload := signedInvalidationPayload(t, "secret", invalidationData{
		RoomID: "11111111-1111-1111-1111-111111111111",
		UserID: "22222222-2222-2222-2222-222222222222",
	})
	handler(&nats.Msg{Subject: "cache.invalidate", Data: payload})

	assert.Empty(t, auth.calls(), "cancelled context must short-circuit before any Invalidate")
}

func TestSubscribeToNATS_RejectsMissingConnection(t *testing.T) {
	h := newNatsTestHub(&mockAuthClient{allowed: true}, "", 10)
	h.Nats = nil

	err := h.SubscribeToNATS(context.Background())

	assert.EqualError(t, err, "NATS connection is not configured")
	assert.Empty(t, h.subs)
}

func TestSubscribeToNATS_ChatSubscriptionFailure(t *testing.T) {
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	h := setupTestHub()
	h.Nats = nc
	nc.Close()

	err = h.SubscribeToNATS(context.Background())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "connection")
	assert.Empty(t, h.subs)
}

func TestSubscribeToNATS_JetStreamFailureDoesNotSilentlyFallback(t *testing.T) {
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	h := setupTestHub()
	h.Nats = nc
	h.enableJetStream = true
	h.internalSecret = "replay-signing-secret" // pragma: allowlist secret -- inert unit-test fixture
	calledSubjects := make([]string, 0, 2)
	h.js = &scriptedJetStream{
		subscribe: func(subject string, _ nats.MsgHandler, _ ...nats.SubOpt) (*nats.Subscription, error) {
			calledSubjects = append(calledSubjects, subject)
			return nil, errors.New("scripted JetStream subscription failure")
		},
		streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
			return &nats.StreamInfo{Created: time.Now()}, nil
		},
	}
	t.Cleanup(h.Stop)

	err = h.SubscribeToNATS(context.Background())
	require.Error(t, err)
	assert.Equal(t, []string{"chat.*"}, calledSubjects)
	assert.Empty(t, h.subs, "failed replay startup must not expose a partially initialized hub")
}

func TestApplyCacheInvalidation_IncrementsMetricOnSuccess(t *testing.T) {
	before := testutil.ToFloat64(CacheInvalidationsTotal)

	auth := &recordingAuthClient{}
	h := newNatsTestHub(auth, "secret", 10)
	handler := h.handleCacheInvalidation(context.Background())

	payload := signedInvalidationPayload(t, "secret", invalidationData{
		RoomID: "11111111-1111-1111-1111-111111111111",
		UserID: "22222222-2222-2222-2222-222222222222",
	})
	handler(&nats.Msg{Subject: "cache.invalidate", Data: payload})

	assert.Equal(t, before+1, testutil.ToFloat64(CacheInvalidationsTotal))
}
