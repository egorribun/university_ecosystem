// HTTP upgrade and transport-handler edge-case contracts.
package hub

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestUpgradeWebSocket_RejectsDisallowedOriginBeforeUpgrade(t *testing.T) {
	SetAllowedOrigins([]string{"https://allowed.example"})
	t.Cleanup(func() { SetAllowedOrigins(nil) })

	rejected := httptest.NewRequest(http.MethodGet, "/ws", nil)
	rejected.Header.Set("Origin", "https://attacker.example")
	recorder := httptest.NewRecorder()
	conn, err := upgradeWebSocket(recorder, rejected)
	assert.Nil(t, conn)
	assert.ErrorIs(t, err, errUpgradeOriginRejected)
	assert.Equal(t, http.StatusForbidden, recorder.Code)

	// An allowed origin with a valid handshake passes the gate and reaches
	// gorilla. The recorder cannot be hijacked, so the upgrade fails after the
	// origin check, and the failure must not be the origin rejection.
	allowed := httptest.NewRequest(http.MethodGet, "/ws", nil)
	allowed.Header.Set("Origin", "https://allowed.example")
	allowed.Header.Set("Connection", "Upgrade")
	allowed.Header.Set("Upgrade", "websocket")
	allowed.Header.Set("Sec-WebSocket-Version", "13")
	nonce := make([]byte, 16)
	_, err = rand.Read(nonce)
	require.NoError(t, err)
	allowed.Header.Set("Sec-WebSocket-Key", base64.StdEncoding.EncodeToString(nonce))
	allowedRecorder := httptest.NewRecorder()
	conn, err = upgradeWebSocket(allowedRecorder, allowed)
	assert.Nil(t, conn)
	assert.Error(t, err)
	assert.NotErrorIs(t, err, errUpgradeOriginRejected)
	assert.NotEqual(t, http.StatusForbidden, allowedRecorder.Code)
}

func TestUpgradeOriginChecks_AllowOnlyExplicitOrigins(t *testing.T) {
	SetAllowedOrigins([]string{"https://allowed.example"})
	t.Cleanup(func() { SetAllowedOrigins(nil) })

	noOrigin := httptest.NewRequest(http.MethodGet, "/ws", nil)
	assert.True(t, upgrader.CheckOrigin(noOrigin))

	configured := httptest.NewRequest(http.MethodGet, "/ws", nil)
	configured.Header.Set("Origin", "https://allowed.example")
	assert.True(t, upgrader.CheckOrigin(configured))

	t.Setenv("WS_ALLOWED_ORIGINS", "https://env.example, https://second.example")
	fromEnv := httptest.NewRequest(http.MethodGet, "/ws", nil)
	fromEnv.Header.Set("Origin", "https://second.example")
	assert.True(t, upgrader.CheckOrigin(fromEnv))

	unknown := httptest.NewRequest(http.MethodGet, "/ws", nil)
	unknown.Header.Set("Origin", "https://blocked.example")
	assert.False(t, upgrader.CheckOrigin(unknown))

	t.Setenv("WS_ALLOWED_ORIGINS", "")
	assert.False(t, upgrader.CheckOrigin(unknown))
	assert.True(t, upgrader.CheckOrigin(configured))
}

func TestUpgradeHandlers_RejectEmptyValidatedUser(t *testing.T) {
	h := setupTestHub()
	oldValidate := validateUpgradeTicketIdentityFunc
	t.Cleanup(func() { validateUpgradeTicketIdentityFunc = oldValidate })
	validateUpgradeTicketIdentityFunc = func(*Hub, context.Context, string) (upgradeTicketIdentity, error) {
		return upgradeTicketIdentity{}, nil
	}
	cfg := &config.Config{MaxClients: 100}

	wsResponse := httptest.NewRecorder()
	h.HandleWebSocket(wsResponse, httptest.NewRequest(http.MethodGet, "/ws?ticket="+validTicket, nil), cfg)
	assert.Equal(t, http.StatusUnauthorized, wsResponse.Code)
}

func TestNewConnectionID_IsUniqueAndNotUserDerived(t *testing.T) {
	first := newConnectionID()
	second := newConnectionID()

	assert.NotEmpty(t, first)
	assert.NotEqual(t, first, second)
	assert.NotEqual(t, "user-1", first)
}

func TestTryForceRefreshJWKS_RespectsCooldown(t *testing.T) {
	previous := _lastJWKSForceRefreshUnix.Load()
	oldCAS := jwksForceRefreshCASFunc
	t.Cleanup(func() {
		_lastJWKSForceRefreshUnix.Store(previous)
		jwksForceRefreshCASFunc = oldCAS
	})

	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"keys":[]}`))
	}))
	t.Cleanup(server.Close)

	h := setupTestHub()
	t.Cleanup(h.Stop)
	require.NoError(t, h.SetupJWKS(context.Background(), server.URL))
	hits.Store(0)

	var casCalls int
	jwksForceRefreshCASFunc = func(old, updated int64) bool {
		casCalls++
		return oldCAS(old, updated)
	}

	cooldownStamp := time.Now().Unix()
	_lastJWKSForceRefreshUnix.Store(cooldownStamp)
	h.tryForceRefreshJWKS(context.Background())

	assert.Zero(t, casCalls)
	assert.Zero(t, hits.Load())
	assert.Equal(t, cooldownStamp, _lastJWKSForceRefreshUnix.Load())
}

func TestTryForceRefreshJWKS_EmptyURLReturnsEarly(t *testing.T) {
	previous := _lastJWKSForceRefreshUnix.Load()
	oldCAS := jwksForceRefreshCASFunc
	t.Cleanup(func() {
		_lastJWKSForceRefreshUnix.Store(previous)
		jwksForceRefreshCASFunc = oldCAS
	})

	_lastJWKSForceRefreshUnix.Store(0)

	var casCalls int
	jwksForceRefreshCASFunc = func(old, updated int64) bool {
		casCalls++
		return oldCAS(old, updated)
	}

	h := setupTestHub()
	h.tryForceRefreshJWKS(context.Background())

	assert.Zero(t, casCalls)
	assert.Zero(t, _lastJWKSForceRefreshUnix.Load())
}

func TestHandleUpgrade_NilConfigAndLoggerSafetyAndAuthMetrics(t *testing.T) {
	beforeToken := testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("invalid_token"))
	beforeOrigin := testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("origin_rejected"))
	beforeMax := testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("max_clients"))

	h := &Hub{
		Clients: make(map[string]*Client),
		Rooms:   make(map[string]map[*Client]bool),
	}

	// Nil cfg, nil Logger, nil UpgradeLimiter: missing ticket returns 401 without panicking.
	rec := httptest.NewRecorder()
	h.HandleWebSocket(rec, httptest.NewRequest(http.MethodGet, "/ws", nil), nil)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)

	// Origin rejection increments origin_rejected metric even with nil Logger.
	SetAllowedOrigins([]string{"https://allowed.example"})
	t.Cleanup(func() { SetAllowedOrigins(nil) })

	originReq := httptest.NewRequest(http.MethodGet, "/ws?ticket="+validTicket, nil)
	originReq.Header.Set("Origin", "https://blocked.example")
	originRec := httptest.NewRecorder()
	h.HandleWebSocket(originRec, originReq, nil)
	assert.Equal(t, http.StatusForbidden, originRec.Code)

	// Capacity rejection increments max_clients metric even with nil Logger.
	h.maxClients = 1
	h.Clients["existing"] = &Client{ID: "existing"}

	capReq := httptest.NewRequest(http.MethodGet, "/ws?ticket="+validTicket, nil)
	capReq.Header.Set("Origin", "https://allowed.example")
	capRec := httptest.NewRecorder()
	h.HandleWebSocket(capRec, capReq, nil)
	assert.Equal(t, http.StatusServiceUnavailable, capRec.Code)

	assert.GreaterOrEqual(t, testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("invalid_token")), beforeToken+1)
	assert.GreaterOrEqual(t, testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("origin_rejected")), beforeOrigin+1)
	assert.GreaterOrEqual(t, testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("max_clients")), beforeMax+1)
}

func TestHandleUpgrade_NilHubReturnsServiceUnavailable(t *testing.T) {
	var nilHub *Hub

	wsRec := httptest.NewRecorder()
	wsReq := httptest.NewRequest(http.MethodGet, "/ws", nil)
	require.NotPanics(t, func() {
		nilHub.HandleWebSocket(wsRec, wsReq, nil)
	})
	assert.Equal(t, http.StatusServiceUnavailable, wsRec.Code)
}
