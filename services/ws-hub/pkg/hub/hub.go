package hub

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"log/slog"

	"github.com/gorilla/websocket"
	lru "github.com/hashicorp/golang-lru/v2"
	"github.com/lestrrat-go/httprc/v3"
	"github.com/lestrrat-go/jwx/v3/jwk"
	"github.com/nats-io/nats.go"
	goredis "github.com/redis/go-redis/v9"
	"github.com/university-ecosystem/ws-hub/pkg/config"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/trace"

	// semconv v1.27.0 adds messaging.* attributes for
	// NATS subjects, enabling correlation in Jaeger/Grafana Tempo.
	semconv "go.opentelemetry.io/otel/semconv/v1.27.0"
)

// MessageReplayMetadata carries optional sequencing data for replayable messages.
type MessageReplayMetadata struct {
	Seq         uint64 `json:"seq,omitempty"`
	ResumeToken string `json:"resume_token,omitempty"`
	Stream      string `json:"-"`
}

// Message represents a WebSocket message.
type Message struct {
	Type    string          `json:"type"`
	Room    string          `json:"room,omitempty"`
	Payload json.RawMessage `json:"payload"`
	From    string          `json:"from,omitempty"`
	To      string          `json:"to,omitempty"`
	// audience metadata is parsed only at the trusted NATS ingress. It is
	// intentionally private so client input cannot set it and JSON output cannot
	// expose the recipient list.
	audienceUserIDs map[string]struct{}
	audiencePresent bool
	// marshaledData caches the wire JSON produced by sequencedChatUndeliverableReason
	// so broadcastMessage does not marshal the same sequenced frame twice.
	marshaledData []byte
	*MessageReplayMetadata
}

type roomMembershipKey struct {
	userID string
	roomID string
}

type roomMembershipEpoch struct{ marker byte }

type roomRevocationPublication struct {
	publishedAt    time.Time
	streamSequence uint64
}

type pendingRoomRevocation struct {
	streamSequence uint64
	expiresAt      time.Time
	sticky         bool
}

const (
	pendingRoomRevocationTTL             = 125 * time.Second
	pendingRoomRevocationCleanupInterval = 30 * time.Second
)

// defaultRevocationReplayWindow matches the backend default access-token lifetime
// (access_token_expire_minutes=60). A replica that starts within this window after
// a room revocation must still learn of it, because the revoked token stays usable.
const defaultRevocationReplayWindow = time.Hour

type roomMembershipLockEntry struct {
	mu                sync.Mutex
	references        int
	revocationEpoch   *roomMembershipEpoch
	revocations       int
	mutationPending   bool
	changed           chan struct{}
	writesInFlight    int
	writesDrained     chan struct{}
	drainFailedClosed atomic.Bool
}

type roomMembershipLockRegistry struct {
	mu      sync.Mutex
	entries map[roomMembershipKey]*roomMembershipLockEntry
}

type roomMembershipLock struct {
	registry *roomMembershipLockRegistry
	key      roomMembershipKey
	entry    *roomMembershipLockEntry
}

func (r *roomMembershipLockRegistry) acquire(key roomMembershipKey) *roomMembershipLock {
	r.mu.Lock()
	if r.entries == nil {
		r.entries = make(map[roomMembershipKey]*roomMembershipLockEntry)
	}
	entry := r.entries[key]
	if entry == nil {
		entry = &roomMembershipLockEntry{changed: make(chan struct{})}
		r.entries[key] = entry
	}
	entry.references++
	r.mu.Unlock()

	return &roomMembershipLock{registry: r, key: key, entry: entry}
}

func (l *roomMembershipLock) Lock() {
	l.entry.mu.Lock()
}

func (l *roomMembershipLock) Unlock() {
	l.entry.mu.Unlock()
	l.release()
}

// unlockRetained releases the entry mutex while keeping this registry reference
// alive across an external authorization call or an in-flight socket write.
func (l *roomMembershipLock) unlockRetained() {
	l.entry.mu.Unlock()
}

func (l *roomMembershipLock) release() {
	l.registry.mu.Lock()
	defer l.registry.mu.Unlock()

	if l.registry.entries[l.key] != l.entry {
		return
	}
	l.entry.references--
	if l.entry.references == 0 {
		delete(l.registry.entries, l.key)
	}
}

func (e *roomMembershipLockEntry) changedLocked() <-chan struct{} {
	return e.changed
}

func (e *roomMembershipLockEntry) signalChangedLocked() {
	if e.changed != nil {
		close(e.changed)
	}
	e.changed = make(chan struct{})
}

// tryWritePermit atomically admits a room-scoped frame or returns a channel to
// wait on while revocation is being confirmed. The permit keeps the registry
// entry alive until the socket write finishes, but never holds its mutex then.
func (l *roomMembershipLock) tryWritePermit() (*roomWritePermit, <-chan struct{}) {
	l.Lock()
	e := l.entry
	if e.revocations > 0 || e.mutationPending || e.drainFailedClosed.Load() {
		wait := e.changedLocked()
		l.Unlock()
		return nil, wait
	}
	if e.writesInFlight == 0 {
		e.writesDrained = make(chan struct{})
	}
	e.writesInFlight++
	l.unlockRetained()
	return &roomWritePermit{lock: l}, nil
}

type roomWritePermit struct {
	lock *roomMembershipLock
}

func (p *roomWritePermit) release() {
	l := p.lock
	l.Lock()
	e := l.entry
	e.writesInFlight--
	if e.writesInFlight == 0 {
		if e.writesDrained != nil {
			close(e.writesDrained)
		}
		e.writesDrained = nil
		if e.drainFailedClosed.Load() {
			e.drainFailedClosed.Store(false)
			e.signalChangedLocked()
		}
	}
	l.unlockRetained()
	l.release()
}

func (m *Message) replaySequence() uint64 {
	if m == nil || m.MessageReplayMetadata == nil {
		return 0
	}
	return m.Seq
}

func (m *Message) replayStream() string {
	if m == nil || m.MessageReplayMetadata == nil {
		return ""
	}
	return m.Stream
}

// LOCK HIERARCHY
//
// Acquire locks in this exact order to prevent deadlock:
//   1. Hub.mu    (sync.RWMutex) — guards Clients and Rooms maps
//   2. Client.mu (sync.Mutex)   — guards per-client Rooms set
//
// NEVER acquire Hub.mu while holding Client.mu. Any code path that needs
// both locks MUST acquire Hub.mu first, then Client.mu.
// Violation will cause deadlock under concurrent JoinRoom/LeaveRoom/Unregister.

// Hub maintains the set of active clients and broadcasts messages.
type Hub struct {
	Clients         map[string]*Client
	clientsByUserID map[string]map[*Client]struct{}
	clientsByJTI    map[string]map[*Client]struct{}
	indexedClients  int
	Rooms           map[string]map[*Client]bool
	Register        chan *Client
	Unregister      chan *Client
	Broadcast       chan *Message
	Nats            *nats.Conn
	Logger          *slog.Logger
	mu              sync.RWMutex
	authClient      RoomAuthClient
	subs            []*nats.Subscription
	// presence records who is connected; nil without the cache Redis.
	presence *presenceTracker
	// presenceStamps holds, per person, the read time of the last presence event
	// sent. Owned by the single presence subscription callback.
	presenceStamps map[string]time.Time
	// UpgradeLimiter caps per-IP WebSocket upgrade attempts.
	UpgradeLimiter  *WSUpgradeRateLimiter
	jwksCache       *jwk.Cache
	jwksCacheCancel context.CancelFunc
	jwksURL         string
	jwksRefreshID   uint64 // guarded by jwksMu
	// Refresh cleanup releases this lock without taking jwksMu.
	jwksRefreshMu sync.Mutex
	// jwksRefreshCancels is guarded by jwksRefreshMu.
	jwksRefreshCancels map[uint64]context.CancelFunc
	// maxClients caps the number of concurrently connected WebSocket clients.
	maxClients int
	// maxConnectionsPerUser caps concurrently connected clients for one user.
	maxConnectionsPerUser int
	// broadcastWorkers is the size of the broadcast goroutine pool.
	broadcastWorkers int
	// roomMembershipLocks guard authorization epochs and room-write admission.
	// Their mutexes are released before backend calls and socket I/O; retained
	// references keep each per-key barrier alive until those operations finish.
	roomMembershipLocks roomMembershipLockRegistry
	// pendingRoomRevocations keep joins denied after an authorization refresh
	// fails. Refresh-capable clients retain markers only through the event's
	// publish-time grace window; clients without an authoritative refresher keep
	// a sticky fail-closed marker until a successful refresh clears it.
	pendingRoomRevocationsMu sync.RWMutex
	pendingRoomRevocations   map[roomMembershipKey]pendingRoomRevocation
	// subscribeCacheInvalidations is a package-test seam; production leaves it
	// nil so both cache-invalidation consumers use the JetStream stream below.
	subscribeCacheInvalidations func(nats.MsgHandler, ...nats.SubOpt) (*nats.Subscription, error)
	// registrationWaitTestHook observes only the rare synchronous shutdown fallback.
	// The bool is false before waiting and true after the registration decision.
	registrationWaitTestHook func(*Client, bool)
	// internalSecret is the shared secret for local HMAC validation.
	internalSecret string
	// msgLimiters is a per-client token-bucket map that limits NATS publish rate.
	msgLimiters sync.Map // map[clientID string]*rate.Limiter
	// per-client message rate limit fields.
	// Previously accessed via c.Hub.Config which did not exist on the Hub struct.
	clientMsgRateLimit float64
	clientMsgRateBurst int
	// ctx is the lifecycle context for the Hub, cancelled when Run() exits.
	// Used by ReadPump/WritePump goroutines to detect hub shutdown.
	ctx              context.Context
	ctxCancel        context.CancelFunc
	runStarted       bool
	runWG            sync.WaitGroup
	clientPumpWG     sync.WaitGroup
	clientEvictionWG sync.WaitGroup
	// replayWG joins replay workers admitted before shutdown. startReplayWorker
	// reserves each entry under lifecycleMu before Stop may begin waiting.
	replayWG         sync.WaitGroup
	limiterCleanupWG sync.WaitGroup
	limiterCancel    context.CancelFunc
	// sessionRevocationCancel owns the dedicated Redis Pub/Sub consumer.
	// It is cancelled during Stop so the tracked listener cannot outlive the Hub.
	sessionRevocationCancel context.CancelFunc
	// sessionRevocationWG lets Stop join every listener that was registered
	// before it marks the Hub stopped. Cancellation alone is not enough: a
	// caller must not observe shutdown complete while the Pub/Sub consumer can
	// still route a revocation event.
	sessionRevocationWG         sync.WaitGroup
	sessionRevocationGeneration uint64
	// admissionWatchNextID, admissionWatchCancels, and admissionWatchWG track
	// watcher goroutines (revocation catch-up and auth-cache admission) so
	// Hub.Stop cancels and joins them before draining NATS or closing clients.
	admissionWatchNextID  uint64
	admissionWatchCancels map[uint64]context.CancelFunc
	admissionWatchWG      sync.WaitGroup
	// authCacheStartupResetTimeout bounds the first authorization-cache reset;
	// non-positive means the default.
	authCacheStartupResetTimeout time.Duration
	// sessionRevocationSubscribeTimeout bounds security-listener bootstrap.
	// A listener that cannot establish within this interval fails closed rather
	// than entering a degraded running state.
	sessionRevocationSubscribeTimeout time.Duration
	lifecycleMu                       sync.Mutex
	stopOnce                          sync.Once
	// stopped prevents a listener bootstrap that races with or follows Stop.
	// Without this guard, a late subscription could outlive the Hub because
	// stopOnce cannot cancel a callback installed after it has run.
	stopped atomic.Bool
	jwksMu  sync.Mutex
	// revocationRedisClient is a distinct durable/noeviction security store. It
	// holds the one-time upgrade tickets (which replace
	// JWT-in-Sec-WebSocket-Protocol) and the revoked:jti tombstones; keeping it
	// separate prevents cache pressure or restart from erasing them.
	revocationRedisClient *goredis.Client
	// sessionRevocationCheck is deliberately injected for deterministic tests;
	// production always uses the durable Redis tombstone lookup below.
	sessionRevocationCheck func(context.Context, string) error
	limiterCleanupInterval time.Duration

	// JetStream fields
	js              nats.JetStreamContext
	dedupCache      *lru.Cache[string, time.Time]
	streamChat      string
	enableJetStream bool
	// revocationReplayWindow bounds how far back a late-starting replica replays
	// room membership revocations from the cache.revoke subject.
	revocationReplayWindow time.Duration
	// chatReplayAvailable is true only when the live chat subscription itself
	// uses JetStream. A non-nil JS context is insufficient after core fallback.
	chatReplayAvailable atomic.Bool
	// chatReplayPermanentlyDisabled is set once a recreated CHAT_EVENTS stream
	// invalidates resume replay until hub restart.
	chatReplayPermanentlyDisabled atomic.Bool
	chatStreamIncarnationMu       sync.RWMutex
	chatStreamIncarnation         string
	chatSeqMu                     sync.Mutex
	pendingChatSeqs               map[uint64]struct{}
	lastChatSeq                   atomic.Uint64
	chatSubGenSeq                 uint64
	activeChatSubGen              uint64
	pendingChatReconnect          atomic.Bool
	// revocationCatchingUp is set while the cache.revoke replay window is still
	// draining. Admission and readiness fail closed until it clears.
	revocationCatchingUp atomic.Bool
	// revocationDrainedReconnects is the NATS session whose revocation consumer last reported a drained replay.
	revocationDrainedReconnects atomic.Uint64
	// revocationWatchdogInterval is how often an open admission barrier re-checks the
	// replay consumer. revocationConnected overrides the connection probe in tests;
	// nil means the connection's own state.
	revocationWatchdogInterval time.Duration
	revocationConnected        func(*nats.Conn) bool
	// Authorization-cache admission barrier. authCacheAdmissionClosed is
	// true from startup until the local and shared authorization cache has been
	// reset after each NATS (re)connect. authCacheTracked turns on once the NATS
	// session is observed; observedNATSReconnects is the reconnect count that the
	// current reset cycle covers. natsReconnectCount overrides the live count in
	// tests. See cache_admission.go.
	authCacheAdmissionClosed atomic.Bool
	authCacheTracked         atomic.Bool
	observedNATSReconnects   atomic.Uint64
	natsReconnectCount       func(*nats.Conn) uint64
	// reconnectTransitionHook runs between the two stores of a session transition, so
	// tests can observe the barrier at the exact point a reconnect is recorded.
	reconnectTransitionHook func()
	// Durable cache-invalidation consumer contract, resolved from configuration.
	natsAckWait           time.Duration
	natsMaxDeliver        int
	natsInactiveThreshold time.Duration
	// subsMu guards subs and the live consumers below, which the recovery path
	// replaces after a reconnect or after the server drops one.
	subsMu          sync.Mutex
	invalidationSub *nats.Subscription
	revocationSub   *nats.Subscription
	chatSub         *nats.Subscription
	notifSub        *nats.Subscription
	// staleConsumers holds the consumers known to be lost and not yet recreated.
	// Admission and readiness stay closed while it is non-zero. consumerProbeInterval
	// is how often the recovery loop verifies the live consumers still exist.
	staleConsumers        atomic.Uint32
	consumerProbeInterval time.Duration
}

const (
	resumeTokenVersion = 1
	resumeTokenTTL     = 24 * time.Hour
)

type resumeTokenClaims struct {
	Version     int    `json:"v"`
	UserID      string `json:"uid"`
	Room        string `json:"room"`
	Stream      string `json:"stream"`
	Incarnation string `json:"inc"`
	Sequence    uint64 `json:"seq"`
	ExpiresAt   int64  `json:"exp"`
}

const (
	jwksCacheShutdownTimeout = 5 * time.Second
	jwksRefreshTimeout       = 5 * time.Second
)

var (
	newDedupLRUFunc = func(size int) (*lru.Cache[string, time.Time], error) {
		return lru.New[string, time.Time](size)
	}
	newJWKSCacheFunc = jwk.NewCache
	registerJWKSFunc = func(ctx context.Context, cache *jwk.Cache, url string, options ...jwk.RegisterOption) error {
		return cache.Register(ctx, url, options...)
	}
	shutdownJWKSCacheFunc = func(ctx context.Context, cache *jwk.Cache) error {
		return cache.Shutdown(ctx)
	}
	jetStreamAckFunc      = func(msg *nats.Msg) error { return msg.Ack() }
	jetStreamNakFunc      = func(msg *nats.Msg, delay time.Duration) error { return msg.NakWithDelay(delay) }
	jetStreamTermFunc     = func(msg *nats.Msg) error { return msg.Term() }
	jetStreamContextFunc  = func(conn *nats.Conn) (nats.JetStreamContext, error) { return conn.JetStream() }
	hubJSONMarshalFunc    = json.Marshal
	hubJSONUnmarshalFunc  = json.Unmarshal
	hmacWriteFunc         = func(dst hash.Hash, data []byte) (int, error) { return dst.Write(data) }
	broadcastMessageFunc  = func(h *Hub, ctx context.Context, msg *Message) { h.broadcastMessage(ctx, msg) }
	queueDepthInterval    = 5 * time.Second
	natsDrainTimeout      = 10 * time.Second
	resumeTokenNowFunc    = time.Now
	coreNATSSubscribeFunc = func(nc *nats.Conn, subject string, handler nats.MsgHandler) (*nats.Subscription, error) {
		return nc.Subscribe(subject, handler)
	}
	// revocationConsumerInfoFunc reads the cache.revoke consumer position. It is a
	// test seam so catch-up states can be driven without a live JetStream server.
	revocationConsumerInfoFunc = func(sub *nats.Subscription) (*nats.ConsumerInfo, error) {
		return sub.ConsumerInfo()
	}
)

// safeAck attempts to ACK a NATS message, suppressing nats.ErrNotJS for core/synthetic NATS messages.
func safeAck(msg *nats.Msg) {
	if msg == nil {
		return
	}
	err := jetStreamAckFunc(msg)
	if err == nil {
		JetStreamAcksTotal.Inc()
	}
}

// safeNakWithDelay attempts to NAK a NATS message with delay, suppressing nats.ErrNotJS.
func safeNakWithDelay(msg *nats.Msg, delay time.Duration) {
	if msg == nil {
		return
	}
	err := jetStreamNakFunc(msg, delay)
	if err == nil {
		JetStreamNaksTotal.Inc()
	}
}

// safeTerm permanently rejects a malformed JetStream message whose contents cannot
// become valid through redelivery. This prevents a poison event from retrying forever.
func safeTerm(msg *nats.Msg) error {
	if msg == nil {
		return nil
	}
	return jetStreamTermFunc(msg)
}

func (h *Hub) runNATSCallbackWithPanicRecovery(
	ctx context.Context,
	msg *nats.Msg,
	callback string,
	body func(),
) {
	h.runNATSCallbackWithPanicRecoveryFor(ctx, msg, callback, nil, body)
}

func (h *Hub) runNATSCallbackWithPanicRecoveryFor(
	ctx context.Context,
	msg *nats.Msg,
	callback string,
	tracker *chatSeqTracker,
	body func(),
) {
	completed := false
	defer func() {
		if recovered := recover(); !completed || recovered != nil {
			h.handleNATSCallbackPanicFor(ctx, msg, callback, tracker)
		}
	}()

	body()
	completed = true
}

func natsCallbackLogIdentity(callback string) (string, string) {
	switch callback {
	case "chat":
		return "chat", "chat.*"
	case "notifications":
		return "notifications", "notifications.*"
	case "cache.invalidate":
		return "cache.invalidate", "cache.invalidate"
	case "control":
		return "control", "ws_hub.control"
	default:
		return "unknown", ""
	}
}

func (h *Hub) handleNATSCallbackPanicFor(
	ctx context.Context,
	msg *nats.Msg,
	callback string,
	tracker *chatSeqTracker,
) {
	callbackName, subject := natsCallbackLogIdentity(callback)
	if h.Logger != nil {
		h.Logger.ErrorContext(ctx, "Recovered panic in NATS callback",
			"callback", callbackName, "subject", subject)
	}

	if err := safeTerm(msg); err != nil {
		if errors.Is(err, nats.ErrMsgNotBound) || errors.Is(err, nats.ErrNotJSMessage) {
			return
		}
		if h.Logger != nil {
			h.Logger.WarnContext(ctx, "Could not TERM NATS message after callback panic; retry NAK attempted",
				"callback", callbackName, "subject", subject)
		}
		safeNakWithDelay(msg, 5*time.Second)
		if callback == "chat" {
			h.recordChatStreamSeqNakFromMsgFor(msg, tracker)
		}
		return
	}
	if callback == "chat" {
		h.recordChatStreamSeqFromMsgFor(msg, tracker)
	}
}

// currentChatStreamIncarnation returns the active chat stream incarnation.
func (h *Hub) currentChatStreamIncarnation() string {
	h.chatStreamIncarnationMu.RLock()
	incarnation := h.chatStreamIncarnation
	h.chatStreamIncarnationMu.RUnlock()
	return incarnation
}

// setChatStreamIncarnation updates the active chat stream incarnation.
func (h *Hub) setChatStreamIncarnation(incarnation string) {
	h.chatStreamIncarnationMu.Lock()
	h.chatStreamIncarnation = incarnation
	h.chatStreamIncarnationMu.Unlock()
}

func (h *Hub) issueResumeToken(userID, room, stream string, sequence uint64) (string, error) {
	if h == nil || h.internalSecret == "" || userID == "" || room == "" || stream == "" || sequence == 0 {
		return "", fmt.Errorf("resume token prerequisites are incomplete")
	}
	incarnation := h.currentChatStreamIncarnation()
	if incarnation == "" {
		return "", fmt.Errorf("resume token prerequisites are incomplete")
	}
	claims := resumeTokenClaims{
		Version:     resumeTokenVersion,
		UserID:      userID,
		Room:        room,
		Stream:      stream,
		Incarnation: incarnation,
		Sequence:    sequence,
		ExpiresAt:   resumeTokenNowFunc().Add(resumeTokenTTL).Unix(),
	}
	payload, err := hubJSONMarshalFunc(claims)
	if err != nil {
		return "", err
	}
	encodedPayload := base64.RawURLEncoding.EncodeToString(payload)
	mac := hmac.New(sha256.New, []byte(h.internalSecret))
	_, _ = mac.Write([]byte(encodedPayload))
	signature := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return encodedPayload + "." + signature, nil
}

func (h *Hub) verifyResumeToken(token, userID, room string) (uint64, error) {
	if h == nil || h.internalSecret == "" {
		return 0, fmt.Errorf("resume tokens are unavailable")
	}
	if h.chatReplayPermanentlyDisabled.Load() {
		return 0, fmt.Errorf("resume replay is disabled after stream recreation")
	}
	incarnation := h.currentChatStreamIncarnation()
	if incarnation == "" {
		return 0, fmt.Errorf("resume tokens are unavailable")
	}
	claims, err := parseResumeToken(token, h.internalSecret)
	if err != nil {
		return 0, err
	}
	if !h.resumeTokenClaimsMatch(claims, userID, room, incarnation) {
		return 0, fmt.Errorf("resume token claims mismatch or expired")
	}
	return claims.Sequence, nil
}

func parseResumeToken(token, secret string) (resumeTokenClaims, error) {
	if len(token) == 0 || len(token) > 4096 {
		return resumeTokenClaims{}, fmt.Errorf("resume token size is invalid")
	}
	payloadPart, signaturePart, found := strings.Cut(token, ".")
	if !found || payloadPart == "" || signaturePart == "" || strings.Contains(signaturePart, ".") {
		return resumeTokenClaims{}, fmt.Errorf("malformed resume token")
	}
	signature, err := base64.RawURLEncoding.DecodeString(signaturePart)
	if err != nil {
		return resumeTokenClaims{}, fmt.Errorf("invalid resume token signature: %w", err)
	}
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(payloadPart))
	if !hmac.Equal(signature, mac.Sum(nil)) {
		return resumeTokenClaims{}, fmt.Errorf("resume token signature mismatch")
	}
	payload, err := base64.RawURLEncoding.DecodeString(payloadPart)
	if err != nil {
		return resumeTokenClaims{}, fmt.Errorf("invalid resume token payload: %w", err)
	}
	var claims resumeTokenClaims
	if err := json.Unmarshal(payload, &claims); err != nil {
		return resumeTokenClaims{}, fmt.Errorf("invalid resume token claims: %w", err)
	}
	return claims, nil
}

func (h *Hub) resumeTokenClaimsMatch(claims resumeTokenClaims, userID, room, incarnation string) bool {
	return claims.Version == resumeTokenVersion && claims.UserID == userID && claims.Room == room &&
		claims.Stream == h.streamChat && claims.Incarnation == incarnation &&
		claims.Sequence != 0 && claims.ExpiresAt > resumeTokenNowFunc().Unix()
}

func chatSubjectMatchesRoom(subject, room string) bool {
	subjectRoom, found := strings.CutPrefix(subject, "chat.")
	return found && subjectRoom != "" && !strings.Contains(subjectRoom, ".") && subjectRoom == room
}

func chatPayloadMatchesRoom(room string, payload any) bool {
	payloadMap, ok := payload.(map[string]any)
	if !ok {
		return false
	}
	for _, key := range []string{"chat_id", "room"} {
		if declared, exists := payloadMap[key]; exists {
			declaredRoom, valid := declared.(string)
			if !valid || declaredRoom != room {
				return false
			}
		}
	}
	if message, exists := payloadMap["message"]; exists {
		messageMap, valid := message.(map[string]any)
		if !valid {
			return false
		}
		if declared, exists := messageMap["chat_id"]; exists {
			declaredRoom, valid := declared.(string)
			if !valid || declaredRoom != room {
				return false
			}
		}
	}
	return true
}

func validateLiveChatBinding(subject string, message *Message) bool {
	if message == nil || !chatSubjectMatchesRoom(subject, message.Room) {
		return false
	}
	if len(message.Payload) == 0 {
		return true
	}
	var payload any
	if err := json.Unmarshal(message.Payload, &payload); err != nil {
		return false
	}
	return chatPayloadMatchesRoom(message.Room, payload)
}

func validateReplayChatBinding(subject, room string, frame map[string]any) bool {
	if !chatSubjectMatchesRoom(subject, room) {
		return false
	}
	declaredRoom, valid := frame["room"].(string)
	if !valid || declaredRoom != room {
		return false
	}
	payload, exists := frame["payload"]
	return exists && chatPayloadMatchesRoom(room, payload)
}

// wsUpgradeRatePerMinute returns the configured per-IP upgrade budget, or the
// default when a caller leaves it unset or configures a non-positive value.
func wsUpgradeRatePerMinute(cfg *config.Config) int {
	if cfg == nil || cfg.WSUpgradeRatePerMinute <= 0 {
		return config.DefaultWSUpgradeRatePerMinute
	}
	return cfg.WSUpgradeRatePerMinute
}

// NewHub creates a new Hub instance. Cache construction and revocation-client
// configuration failures are returned to the caller (AGENTS.md section 2.1).
func NewHub(nc *nats.Conn, logger *slog.Logger, authClient RoomAuthClient, cfg *config.Config, rdb *goredis.Client, revocationClients ...*goredis.Client) (*Hub, error) {
	bufSize := 4096
	maxC := 10000
	maxPerUser := config.DefaultMaxConnectionsPerUser
	workers := 4
	secret := ""
	rateLimit := 10.0
	rateBurst := 20
	streamChat := "CHAT_EVENTS"
	enableJS := true
	revocationReplayWindow := defaultRevocationReplayWindow
	consumerSettings := config.DefaultNATSConsumerSettings()

	if cfg != nil {
		resolvedConsumer, err := resolveNATSConsumerSettings(cfg.NATSConsumer)
		if err != nil {
			return nil, fmt.Errorf("ws-hub: %w", err)
		}
		consumerSettings = resolvedConsumer
		if cfg.BroadcastBufferSize > 0 {
			bufSize = cfg.BroadcastBufferSize
		}
		maxC = cfg.MaxClients
		maxPerUser = cfg.MaxConnectionsPerUser
		workers = cfg.BroadcastWorkers
		secret = cfg.InternalSecret // #pragma: allowlist secret
		if cfg.ClientMsgRateLimit > 0 {
			rateLimit = cfg.ClientMsgRateLimit
		}
		if cfg.ClientMsgRateBurst > 0 {
			rateBurst = cfg.ClientMsgRateBurst
		}
		if cfg.NatsStreamChat != "" {
			streamChat = cfg.NatsStreamChat
		}
		enableJS = cfg.EnableJetStream
		if cfg.RevocationReplayWindowSeconds > 0 {
			revocationReplayWindow = time.Duration(cfg.RevocationReplayWindowSeconds) * time.Second
		}
	}

	dedupCache, err := newDedupLRUFunc(10000)
	if err != nil {
		return nil, fmt.Errorf("failed to initialize dedup LRU cache: %w", err)
	}

	var js nats.JetStreamContext
	if nc != nil && enableJS {
		if jsc, err := jetStreamContextFunc(nc); err == nil {
			js = jsc
		}
	}
	revocationRedisClient := rdb
	if len(revocationClients) > 1 {
		return nil, errors.New("ws-hub: at most one revocation Redis client may be configured")
	}
	if len(revocationClients) == 1 {
		revocationRedisClient = revocationClients[0]
	}

	hub := &Hub{
		Clients:                           make(map[string]*Client),
		Rooms:                             make(map[string]map[*Client]bool),
		Register:                          make(chan *Client),
		Unregister:                        make(chan *Client),
		Broadcast:                         make(chan *Message, bufSize),
		Nats:                              nc,
		Logger:                            logger,
		authClient:                        authClient,
		UpgradeLimiter:                    NewWSUpgradeRateLimiter(wsUpgradeRatePerMinute(cfg), 60),
		jwksCache:                         nil, // Initialised via SetupJWKS()
		maxClients:                        maxC,
		maxConnectionsPerUser:             maxPerUser,
		broadcastWorkers:                  workers,
		internalSecret:                    secret,
		clientMsgRateLimit:                rateLimit,
		clientMsgRateBurst:                rateBurst,
		revocationRedisClient:             revocationRedisClient,
		sessionRevocationSubscribeTimeout: defaultSessionRevocationSubscribeTimeout,
		authCacheStartupResetTimeout:      defaultAuthCacheStartupResetTimeout,
		limiterCleanupInterval:            5 * time.Minute,
		js:                                js,
		dedupCache:                        dedupCache,
		streamChat:                        streamChat,
		enableJetStream:                   enableJS,
		revocationReplayWindow:            revocationReplayWindow,
		natsAckWait:                       time.Duration(consumerSettings.AckWaitSeconds) * time.Second,
		natsMaxDeliver:                    consumerSettings.MaxDeliver,
		natsInactiveThreshold:             time.Duration(consumerSettings.InactiveThresholdSeconds) * time.Second,
	}
	hub.sessionRevocationCheck = hub.checkJTINotRevoked
	hub.presence = newPresenceTracker(rdb, authClient, logger, hub.connectedUsers)
	hub.revocationWatchdogInterval = time.Second
	hub.consumerProbeInterval = defaultConsumerProbeInterval
	return hub, nil
}

// SetupJWKS initialises the JWKS cache for RS256 token verification.
func (h *Hub) SetupJWKS(ctx context.Context, jwksURL string) error {
	if jwksURL == "" {
		return nil
	}

	h.jwksMu.Lock()
	h.closeJWKSCacheLocked(ctx)

	jwksCtx, cancel := context.WithCancel(ctx)
	jwksHTTPClient := jwk.WrapHTTPClientDefaults(h.newJWKSHTTPClient(jwksURL))
	cache, err := newJWKSCacheFunc(
		jwksCtx,
		httprc.NewClient(
			httprc.WithHTTPClient(jwksHTTPClient),
			httprc.WithWhitelist(jwk.NewMapWhitelist().Add(jwksURL)),
		),
	)
	if err != nil {
		cancel()
		h.jwksMu.Unlock()
		return fmt.Errorf("failed to initialise JWKS cache: %w", err)
	}
	h.jwksCache = cache
	h.jwksCacheCancel = cancel

	// Keep registration non-blocking, matching the prior cache behavior. The
	// explicit refresh below performs the initial fetch and leaves startup
	// available if the trusted JWKS endpoint is temporarily unreachable.
	err = registerJWKSFunc(
		jwksCtx,
		h.jwksCache,
		jwksURL,
		// Register sets an explicit per-resource HTTP client; otherwise jwk.Cache
		// overrides httprc's worker client with its package default.
		jwk.WithHTTPClient(jwksHTTPClient),
		jwk.WithMinInterval(time.Hour),
		jwk.WithWaitReady(false),
	)
	if err != nil {
		h.closeJWKSCacheLocked(ctx)
		h.jwksMu.Unlock()
		return fmt.Errorf("failed to register JWKS URL %s: %w", jwksURL, err)
	}
	h.jwksURL = jwksURL
	h.jwksMu.Unlock()

	// Refresh outside jwksMu: Stop must be able to cancel this operation before
	// waiting for the cache workers to finish.
	if err := h.refreshJWKS(ctx); err != nil && h.Logger != nil {
		h.Logger.WarnContext(ctx, "Initial JWKS fetch failed; will retry in background", "err", err)
	}

	if h.Logger != nil {
		h.Logger.InfoContext(ctx, "JWKS cache initialised", "url", jwksURL)
	}
	return nil
}

// refreshJWKS snapshots the cache under jwksMu, then refreshes without holding
// the lock. The caller context bounds this wait, and the hub tracks the derived
// cancel function so cache shutdown also cancels every active HTTP refresh.
func (h *Hub) refreshJWKS(ctx context.Context) error {
	h.jwksMu.Lock()
	cache := h.jwksCache
	jwksURL := h.jwksURL
	if cache == nil || jwksURL == "" {
		h.jwksMu.Unlock()
		return nil
	}

	refreshCtx, cancel := context.WithTimeout(ctx, jwksRefreshTimeout)
	refreshID := h.jwksRefreshID
	h.jwksRefreshID++
	h.jwksRefreshMu.Lock()
	if h.jwksRefreshCancels == nil {
		h.jwksRefreshCancels = make(map[uint64]context.CancelFunc)
	}
	h.jwksRefreshCancels[refreshID] = cancel
	h.jwksRefreshMu.Unlock()
	h.jwksMu.Unlock()

	defer func() {
		cancel()
		h.jwksRefreshMu.Lock()
		delete(h.jwksRefreshCancels, refreshID)
		h.jwksRefreshMu.Unlock()
	}()

	_, err := cache.Refresh(refreshCtx, jwksURL)
	return err
}

// jwksURLSnapshot returns the configured URL while respecting cache lifecycle
// updates protected by jwksMu.
func (h *Hub) jwksURLSnapshot() string {
	h.jwksMu.Lock()
	defer h.jwksMu.Unlock()
	return h.jwksURL
}

// closeJWKSCacheLocked shuts down the v3 JWKS cache and its httprc workers.
// The caller must hold jwksMu. Cancel first so refresh callers and HTTP fetches
// stop before the bounded worker join begins.
func (h *Hub) closeJWKSCacheLocked(ctx context.Context) {
	h.jwksRefreshMu.Lock()
	for _, cancel := range h.jwksRefreshCancels {
		cancel()
	}
	h.jwksRefreshCancels = nil
	h.jwksRefreshMu.Unlock()
	if h.jwksCacheCancel != nil {
		h.jwksCacheCancel()
		h.jwksCacheCancel = nil
	}
	h.jwksURL = ""
	cache := h.jwksCache
	h.jwksCache = nil
	if cache == nil {
		return
	}

	shutdownCtx, cancel := context.WithTimeout(
		context.WithoutCancel(ctx), jwksCacheShutdownTimeout,
	)
	err := shutdownJWKSCacheFunc(shutdownCtx, cache)
	cancel()
	if err != nil && h.Logger != nil {
		h.Logger.WarnContext(ctx, "JWKS cache shutdown error", "err", err)
	}
}

// registerClient transfers a newly upgraded client to Run without allowing a
// handler to block forever when shutdown wins the race. The pump wait-group
// entries are reserved under lifecycleMu before Stop can start waiting.
func (h *Hub) registerClient(client *Client) bool {
	h.lifecycleMu.Lock()
	runCtx := h.ctx
	if h.stopped.Load() || runCtx == nil || runCtx.Err() != nil {
		h.lifecycleMu.Unlock()
		return false
	}
	if client.registrationStarted.Load() {
		h.lifecycleMu.Unlock()
		return false
	}
	// Reserve the admission decision before sending. Stop serializes this
	// reservation with its stopped transition, and fallback cleanup waits for
	// the Run loop to resolve it before unregistering.
	client.registrationWG.Add(1)
	client.registrationStarted.Store(true)
	h.clientPumpWG.Add(2)
	h.lifecycleMu.Unlock()

	select {
	case h.Register <- client:
		return true
	case <-runCtx.Done():
		client.registrationWG.Done()
		h.clientPumpWG.Done()
		h.clientPumpWG.Done()
		return false
	}
}

func (h *Hub) startClientPumps(client *Client, clientCtx context.Context) {
	StartTrackedGoroutine(func() {
		defer h.clientPumpWG.Done()
		client.WritePump()
	})
	StartTrackedGoroutine(func() {
		defer h.clientPumpWG.Done()
		client.ReadPump(clientCtx)
	})
}

// startReplayWorker prevents WaitGroup.Add from racing with Stop's Wait.
// Stop sets stopped under lifecycleMu before it starts joining these workers.
func (h *Hub) startReplayWorker(work func()) bool {
	h.lifecycleMu.Lock()
	if h.stopped.Load() {
		h.lifecycleMu.Unlock()
		return false
	}
	h.replayWG.Add(1)
	h.lifecycleMu.Unlock()

	StartTrackedGoroutine(func() {
		defer h.replayWG.Done()
		work()
	})
	return true
}

// unregisterClient routes teardown through the Run loop while it is live and
// performs it synchronously once that loop has stopped or is stopping.
func (h *Hub) unregisterClient(ctx context.Context, client *Client) {
	h.lifecycleMu.Lock()
	runCtx := h.ctx
	stopped := h.stopped.Load()
	h.lifecycleMu.Unlock()
	if stopped {
		h.unregisterAfterRegistration(ctx, client)
		return
	}
	if runCtx == nil {
		select {
		case h.Unregister <- client:
		default:
			h.unregisterAfterRegistration(ctx, client)
		}
		return
	}
	select {
	case h.Unregister <- client:
	case <-runCtx.Done():
		h.unregisterAfterRegistration(ctx, client)
	}
}

func (h *Hub) unregisterAfterRegistration(ctx context.Context, client *Client) {
	if client.registrationStarted.Load() {
		if hook := h.registrationWaitTestHook; hook != nil {
			hook(client, false)
		}
		client.registrationWG.Wait()
		if hook := h.registrationWaitTestHook; hook != nil {
			hook(client, true)
		}
		if !client.registrationAdmitted.Load() {
			return
		}
	}
	h.handleUnregister(ctx, client)
}

func roomShardIndex(room string, shards int) int {
	h := 5381
	for i := 0; i < len(room); i++ {
		h = ((h << 5) + h + int(room[i])) & 0x7fffffff
	}
	return h % shards
}

func totalBroadcastQueueDepth(broadcastCh chan *Message, sequencedChs []chan *Message) int {
	depth := len(broadcastCh)
	for _, ch := range sequencedChs {
		depth += len(ch)
	}
	return depth
}

func (h *Hub) dispatchBroadcast(ctx context.Context, msg *Message, broadcastCh chan<- *Message, sequencedChs []chan *Message) {
	target := broadcastCh
	if msg.replaySequence() > 0 {
		target = sequencedChs[roomShardIndex(msg.Room, len(sequencedChs))]
	}
	select {
	case target <- msg:
	default:
		BroadcastDropsTotal.Inc()
		if msg.replaySequence() > 0 {
			h.scheduleFailRoomClients(msg.Room)
		}
		h.Logger.WarnContext(ctx, "Broadcast worker pool full, dropping message",
			"type", msg.Type,
			"room", msg.Room)
	}
}

func (h *Hub) beginRun(parent context.Context) (context.Context, context.CancelFunc, bool) {
	runCtx, runCancel := context.WithCancel(parent)
	h.lifecycleMu.Lock()
	if h.stopped.Load() || h.runStarted {
		h.lifecycleMu.Unlock()
		runCancel()
		return nil, nil, false
	}
	h.runStarted = true
	h.ctx, h.ctxCancel = runCtx, runCancel
	h.runWG.Add(1)
	h.lifecycleMu.Unlock()
	return runCtx, runCancel, true
}

func (h *Hub) endRun(runCancel context.CancelFunc) {
	runCancel()
	h.lifecycleMu.Lock()
	h.ctx, h.ctxCancel = nil, nil
	h.runStarted = false
	h.lifecycleMu.Unlock()
	h.runWG.Done()
}

// Run starts the hub's main select loop.
//
// Broadcast messages are dispatched to a worker
// pool so that JSON marshalling and per-recipient writes do not block the
// Register/Unregister channels.  broadcastMessage already acquires h.mu.RLock
// so concurrent broadcasts are safe.
//
// worker count is now read from
// h.broadcastWorkers (set from cfg.BroadcastWorkers / WS_BROADCAST_WORKERS
// env var, default 2×GOMAXPROCS) instead of the hard-coded constant 4.
func (h *Hub) Run(ctx context.Context) {
	runCtx, runCancel, started := h.beginRun(ctx)
	if !started {
		return
	}
	defer h.endRun(runCancel)

	workers := h.broadcastWorkers
	if workers <= 0 {
		workers = 4 // safe minimum
	}
	broadcastCh := make(chan *Message, cap(h.Broadcast))
	sequencedChs := make([]chan *Message, workers)
	// Track broadcast worker goroutines
	// with WaitGroup so shutdown can verify all workers drained.
	var broadcastWg sync.WaitGroup
	for i := 0; i < workers; i++ {
		broadcastWg.Add(1)
		StartTrackedGoroutine(func() {
			defer broadcastWg.Done()
			for msg := range broadcastCh {
				broadcastMessageFunc(h, runCtx, msg)
			}
		})
	}
	// Shard sequenced delivery across per-room single-consumer lanes so
	// JetStream sequence order stays strict within each room while distinct rooms
	// fan out concurrently without head-of-line blocking.
	for i := 0; i < workers; i++ {
		shardCh := make(chan *Message, cap(h.Broadcast))
		sequencedChs[i] = shardCh
		broadcastWg.Add(1)
		StartTrackedGoroutine(func() {
			defer broadcastWg.Done()
			for msg := range shardCh {
				broadcastMessageFunc(h, runCtx, msg)
			}
		})
	}

	h.presence.start(ctx)

	// Sample broadcast queue depth every 5s for Prometheus.
	queueDepthTicker := time.NewTicker(queueDepthInterval)
	defer queueDepthTicker.Stop()

	for {
		select {
		case <-runCtx.Done():
			h.Logger.InfoContext(runCtx, "Hub.Run: context cancelled, stopping loop")
			close(broadcastCh)
			for _, shardCh := range sequencedChs {
				close(shardCh)
			}
			broadcastWg.Wait() // ensure all broadcast workers drained before return
			return

		case client := <-h.Register:
			h.handleRegister(runCtx, client)

		case client := <-h.Unregister:
			h.handleUnregister(ctx, client)

		case msg := <-h.Broadcast:
			h.dispatchBroadcast(ctx, msg, broadcastCh, sequencedChs)

		case <-queueDepthTicker.C:
			BroadcastQueueDepth.Set(float64(totalBroadcastQueueDepth(broadcastCh, sequencedChs)))
		}
	}
}

func (h *Hub) snapshotRoomClients(room string) []*Client {
	if room == "" {
		return nil
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	clients := make([]*Client, 0, len(h.Rooms[room]))
	for client := range h.Rooms[room] {
		clients = append(clients, client)
	}
	return clients
}

func (h *Hub) failRoomClientsList(clients []*Client) {
	closeClientTransportsInParallel(clients, func(client *Client) {
		// Fence every authorized action before closing the transport so a member
		// cannot keep acting during teardown, while running per client so one
		// blocked sessionGate or writeMu cannot hold up healthy room peers.
		client.sessionGate.Lock()
		client.sessionRevoked.Store(true)
		client.sessionGate.Unlock()
		client.cancelConnection()
		client.cancelAllRoomReplays()
		client.closeTransport("Failed to close replay session")
		h.unregisterAfterRegistration(client.ctx, client)
	})
}

// claimClientsForEviction returns clients not already scheduled for eviction.
func claimClientsForEviction(clients []*Client) []*Client {
	claimed := make([]*Client, 0, len(clients))
	for _, client := range clients {
		if client.evictionScheduled.CompareAndSwap(false, true) {
			claimed = append(claimed, client)
		}
	}
	return claimed
}

// scheduleFailRoomClients cancels room clients immediately and runs their
// blocking teardown asynchronously so a stalled socket cannot block the caller.
func (h *Hub) scheduleFailRoomClients(room string) {
	clients := claimClientsForEviction(h.snapshotRoomClients(room))
	if len(clients) == 0 {
		return
	}
	h.lifecycleMu.Lock()
	if h.stopped.Load() {
		runCtx := h.ctx
		h.lifecycleMu.Unlock()
		if runCtx != nil {
			for _, client := range clients {
				client.reserveControlFrameClose(websocket.CloseGoingAway, "server shutting down")
			}
			cancelClientWork(clients)
			return
		}
		for _, client := range clients {
			client.reserveControlFrameClose(websocket.CloseTryAgainLater, "room resynchronization required")
		}
		h.failRoomClientsList(clients)
		return
	}
	h.clientEvictionWG.Add(1)
	h.lifecycleMu.Unlock()
	for _, client := range clients {
		client.reserveControlFrameClose(websocket.CloseTryAgainLater, "room resynchronization required")
	}
	cancelClientWork(clients)
	startTrackedGoroutine(func() {
		h.failRoomClientsList(clients)
	}, h.clientEvictionWG.Done)
}

func (h *Hub) rejectRegistration(runCtx context.Context, client *Client, closeCode int, closeReason, logMessage string) {
	if closeCode != 0 {
		client.reserveControlFrameClose(closeCode, closeReason)
	}
	client.cancelConnection()
	h.handleUnregister(runCtx, client)

	closeTransport := func() {
		if closeCode != 0 {
			client.closeTransportWithControlFrame(closeCode, closeReason)
			return
		}
		client.closeTransport(logMessage)
	}

	if runCtx == nil || runCtx.Err() != nil {
		closeTransport()
		return
	}
	h.lifecycleMu.Lock()
	if h.stopped.Load() || !h.runStarted {
		h.lifecycleMu.Unlock()
		closeTransport()
		return
	}
	h.clientEvictionWG.Add(1)
	h.lifecycleMu.Unlock()
	startTrackedGoroutine(closeTransport, h.clientEvictionWG.Done)
}

func (h *Hub) rejectMaxClients(runCtx context.Context, client *Client) {
	if h.Logger != nil && h.Logger.Enabled(runCtx, slog.LevelWarn) {
		h.Logger.WarnContext(runCtx, "Max connections reached, rejecting client",
			"id", client.ID,
			"max", h.maxClients)
	}
	h.rejectRegistration(runCtx, client, 0, "", "Failed to close connection after max connections")
}

func (h *Hub) isUserAtCapacityLocked(client *Client) bool {
	return h.maxConnectionsPerUser > 0 &&
		client.UserID != "" &&
		len(h.clientsByUserID[client.UserID]) >= h.maxConnectionsPerUser
}

func (h *Hub) rejectMaxConnectionsPerUser(runCtx context.Context, client *Client) {
	AuthFailuresTotal.WithLabelValues("max_connections_per_user").Inc()
	if h.Logger != nil && h.Logger.Enabled(runCtx, slog.LevelWarn) {
		h.Logger.WarnContext(runCtx, "WebSocket connection rejected: per-user connection limit reached",
			"id", client.ID,
			"limit", h.maxConnectionsPerUser)
	}
	h.rejectRegistration(runCtx, client, websocket.ClosePolicyViolation, "max connections per user reached", "")
}

func (h *Hub) handleRegister(runCtx context.Context, client *Client) {
	registrationTracked := client.registrationStarted.Load()
	if registrationTracked {
		defer client.registrationWG.Done()
	}

	// The reservation happened under lifecycleMu before Run received this
	// client. Stop can mark the hub stopped without waiting for this map lock;
	// this in-lock check linearizes admission against that transition. Stop then
	// joins Run and closes any client whose admission won the race.
	h.mu.Lock()
	if h.stopped.Load() || runCtx == nil || runCtx.Err() != nil {
		h.mu.Unlock()
		h.rejectRegistration(runCtx, client, 0, "", "Failed to close connection after hub shutdown")
		return
	}

	if h.maxClients > 0 && len(h.Clients) >= h.maxClients {
		h.mu.Unlock()
		h.rejectMaxClients(runCtx, client)
		return
	}
	if h.isUserAtCapacityLocked(client) {
		h.mu.Unlock()
		h.rejectMaxConnectionsPerUser(runCtx, client)
		return
	}
	if len(h.Clients) > 0 {
		if prev, exists := h.Clients[client.ID]; exists && prev != client {
			h.unindexClientLocked(prev)
		}
	}
	h.Clients[client.ID] = client
	if !client.hubIndexed {
		h.indexClientLocked(client)
	}
	client.registrationAdmitted.Store(true)
	ActiveConnections.Inc()
	h.mu.Unlock()
	if h.Logger != nil && h.Logger.Enabled(runCtx, slog.LevelInfo) {
		h.Logger.InfoContext(runCtx, "Client connected", "id", client.ID)
	}
}

func (h *Hub) indexClientLocked(client *Client) {
	if client.UserID != "" {
		if h.clientsByUserID == nil {
			h.clientsByUserID = make(map[string]map[*Client]struct{})
		}
		set := h.clientsByUserID[client.UserID]
		if set == nil {
			set = make(map[*Client]struct{})
			h.clientsByUserID[client.UserID] = set
		}
		set[client] = struct{}{}
	}
	if client.SessionJTI != "" {
		if h.clientsByJTI == nil {
			h.clientsByJTI = make(map[string]map[*Client]struct{})
		}
		set := h.clientsByJTI[client.SessionJTI]
		if set == nil {
			set = make(map[*Client]struct{})
			h.clientsByJTI[client.SessionJTI] = set
		}
		set[client] = struct{}{}
	}
	client.indexedUserID = client.UserID
	client.indexedJTI = client.SessionJTI
	client.hubIndexed = true
	h.indexedClients++
	h.presence.mark(client.indexedUserID, client.indexedJTI)
}

func (h *Hub) unindexClientLocked(client *Client) {
	if !client.hubIndexed {
		return
	}
	if set := h.clientsByUserID[client.indexedUserID]; set != nil {
		delete(set, client)
		if len(set) == 0 {
			delete(h.clientsByUserID, client.indexedUserID)
		}
	}
	if set := h.clientsByJTI[client.indexedJTI]; set != nil {
		delete(set, client)
		if len(set) == 0 {
			delete(h.clientsByJTI, client.indexedJTI)
		}
	}
	h.presence.mark(client.indexedUserID, client.indexedJTI)
	client.indexedUserID = ""
	client.indexedJTI = ""
	client.hubIndexed = false
	h.indexedClients--
}

func (h *Hub) handleUnregister(ctx context.Context, client *Client) {
	client.cancelAllRoomReplays()
	h.mu.Lock()
	if existingClient, ok := h.Clients[client.ID]; ok && existingClient == client {
		delete(h.Clients, client.ID)
		h.unindexClientLocked(client)
	}
	h.mu.Unlock()

	client.closeOnce.Do(func() {
		safeClose(client.Send)

		h.mu.Lock()
		client.mu.Lock()
		for room := range client.Rooms {
			delete(client.Rooms, room)
			if clients, ok := h.Rooms[room]; ok {
				delete(clients, client)
				if len(clients) == 0 {
					delete(h.Rooms, room)
				}
			}
		}
		client.mu.Unlock()
		// Only admitted clients own a gauge increment. The atomic transition
		// keeps concurrent fallback/Run/Stop cleanup to one decrement.
		if client.registrationAdmitted.Swap(false) {
			ActiveConnections.Dec()
		}
		h.mu.Unlock()
	})
	if h.Logger != nil && h.Logger.Enabled(ctx, slog.LevelInfo) {
		h.Logger.InfoContext(ctx, "Client disconnected", "id", client.ID)
	}
}

type recipient struct {
	client      *Client
	evictOnFull bool
}

// collectRecipients gathers target clients under a read-lock.
// Collect recipients under read-lock,
// then fan-out writes lock-free. Go 1.24 range-over-map is stable for sets.
func (h *Hub) collectRecipients(msg *Message, span trace.Span) []recipient {
	h.mu.RLock()
	defer h.mu.RUnlock()

	switch {
	case msg.Type == "notification":
		return h.collectNotificationRecipientsLocked(msg, span)
	case msg.Room != "":
		return h.collectRoomRecipientsLocked(msg, span)
	case msg.To != "":
		c, ok := h.Clients[msg.To]
		if !ok {
			return nil
		}
		if span != nil && span.IsRecording() {
			span.SetAttributes(attribute.Int("recipient.count", 1))
		}
		return []recipient{{client: c}}
	default:
		if span != nil && span.IsRecording() {
			span.SetAttributes(attribute.Int("recipient.count", len(h.Clients)))
		}
		recipients := make([]recipient, len(h.Clients))
		i := 0
		for _, c := range h.Clients {
			recipients[i] = recipient{client: c, evictOnFull: true}
			i++
		}
		return recipients
	}
}

// collectRoomRecipientsLocked requires Hub.mu to be held for reading.
func (h *Hub) collectRoomRecipientsLocked(msg *Message, span trace.Span) []recipient {
	clients, ok := h.Rooms[msg.Room]
	if !ok {
		return nil
	}
	if msg.audiencePresent {
		recipients := make([]recipient, 0, min(len(clients), len(msg.audienceUserIDs)))
		for client := range clients {
			if client == nil {
				continue
			}
			if _, allowed := msg.audienceUserIDs[client.UserID]; allowed {
				recipients = append(recipients, recipient{client: client})
			}
		}
		if span != nil && span.IsRecording() {
			span.SetAttributes(attribute.Int("recipient.count", len(recipients)))
		}
		return recipients
	}
	if span != nil && span.IsRecording() {
		span.SetAttributes(attribute.Int("recipient.count", len(clients)))
	}
	recipients := make([]recipient, len(clients))
	i := 0
	for client := range clients {
		recipients[i] = recipient{client: client}
		i++
	}
	return recipients
}

// collectNotificationRecipientsLocked requires Hub.mu to be held for reading.
func (h *Hub) collectNotificationRecipientsLocked(msg *Message, span trace.Span) []recipient {
	// Notifications target authenticated users, not connection IDs. Never let a
	// missing target fall through to the generic all-client broadcast.
	if msg.To == "" || msg.Room != "" {
		return nil
	}
	var recipients []recipient
	if h.indexedClients == len(h.Clients) {
		set := h.clientsByUserID[msg.To]
		recipients = make([]recipient, 0, len(set))
		for client := range set {
			recipients = append(recipients, recipient{client: client})
		}
	} else {
		recipients = make([]recipient, 0)
		for _, client := range h.Clients {
			if client != nil && client.UserID == msg.To {
				recipients = append(recipients, recipient{client: client})
			}
		}
	}
	if span != nil && span.IsRecording() {
		span.SetAttributes(attribute.Int("recipient.count", len(recipients)))
	}
	return recipients
}

// maxBroadcastBytes bounds one fanned-out frame (AGENTS.md section 3.2).
const maxBroadcastBytes = 60 * 1024 // 60 KB

func (h *Hub) isOversized(bctx context.Context, msg *Message, data []byte, span trace.Span) bool {
	if len(data) <= maxBroadcastBytes {
		return false
	}
	if h.Logger != nil && h.Logger.Enabled(bctx, slog.LevelWarn) {
		h.Logger.WarnContext(bctx, "Broadcast message exceeds size limit, dropping",
			"size_bytes", len(data),
			"limit_bytes", maxBroadcastBytes,
			"type", msg.Type,
			"room", msg.Room)
	}
	BroadcastDropsTotal.Inc()
	if span != nil && span.IsRecording() {
		span.SetAttributes(attribute.Bool("dropped.oversized", true))
	}
	return true
}

func (h *Hub) broadcastMessage(parentCtx context.Context, msg *Message) {
	bctx := parentCtx

	tr := otel.Tracer("hub")
	_, span := tr.Start(bctx, "Hub.broadcastMessage",
		trace.WithAttributes(
			attribute.String("msg.type", msg.Type),
			attribute.String("msg.room", msg.Room),
			attribute.String("msg.to", msg.To),
		),
	)
	defer span.End()

	data := msg.marshaledData
	if len(data) == 0 {
		var err error
		data, err = hubJSONMarshalFunc(msg)
		if err != nil {
			if h.Logger != nil && h.Logger.Enabled(bctx, slog.LevelError) {
				h.Logger.ErrorContext(bctx, "Failed to marshal broadcast message", "err", err)
			}
			return
		}
	}

	if h.isOversized(bctx, msg, data, span) {
		return
	}

	recipients := h.collectRecipients(msg, span)
	for _, r := range recipients {
		h.deliverBroadcastRecipient(bctx, msg, data, r)
	}
}

func (h *Hub) deliverBroadcastRecipient(ctx context.Context, msg *Message, data []byte, recipient recipient) {
	enqueueResult, deliver := func() (roomEnqueueResult, bool) {
		if msg != nil && msg.Room != "" {
			lock := h.roomMembershipLock(recipient.client.UserID, msg.Room)
			lock.Lock()
			defer lock.Unlock()
			if !h.isRoomMember(msg.Room, recipient.client) {
				return roomEnqueueDelivered, false
			}
		}
		return recipient.client.enqueueRoomBroadcast(msg, data), true
	}()
	if !deliver {
		return
	}

	if enqueueResult == roomEnqueueDelivered {
		MessagesDeliveredTotal.Inc()
		return
	}
	if enqueueResult == roomEnqueueBuffered {
		return
	}
	if enqueueResult == roomEnqueueReplayFatal ||
		(msg.replaySequence() > 0 && enqueueResult == roomEnqueueBackpressured) {
		h.scheduleClientEviction(recipient.client)
		return
	}
	if !recipient.evictOnFull {
		return
	}
	if h.Logger != nil && h.Logger.Enabled(ctx, slog.LevelWarn) {
		h.Logger.WarnContext(ctx, "Client buffer full or closed, evicting", "id", recipient.client.ID)
	}
	h.scheduleClientEviction(recipient.client)
}
func (h *Hub) isRoomMember(room string, client *Client) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	_, ok := h.Rooms[room][client]
	return ok
}

func (h *Hub) scheduleClientEviction(client *Client) {
	if !client.evictionScheduled.CompareAndSwap(false, true) {
		return
	}
	h.lifecycleMu.Lock()
	if h.stopped.Load() {
		runCtx := h.ctx
		h.lifecycleMu.Unlock()
		if runCtx != nil {
			// Stop joins Run before closeActiveClients; only cancel here so a
			// pending broadcast cannot serialize shutdown on this socket.
			// Reserve the eventual 1001 close before cancellation. If ReadPump
			// cleanup unregisters this client before the shutdown snapshot, its
			// deferred close still fulfills the reservation.
			client.reserveControlFrameClose(1001, "server shutting down")
			client.cancelConnection()
			client.cancelAllRoomReplays()
			return
		}
		client.Disconnect(websocket.CloseTryAgainLater, "slow client evicted")
		return
	}
	h.clientEvictionWG.Add(1)
	client.reserveControlFrameClose(websocket.CloseTryAgainLater, "slow client evicted")
	client.cancelConnection()
	client.cancelAllRoomReplays()
	h.lifecycleMu.Unlock()

	startTrackedGoroutine(func() {
		client.Disconnect(websocket.CloseTryAgainLater, "slow client evicted")
	}, h.clientEvictionWG.Done)
}

// SubscribeToNATS registers NATS subscriptions and stores them for graceful shutdown.
//
// replaced over-broad "chat.>" wildcard
// with the specific single-level wildcard "chat.*".  The ">" token matches ALL
// subjects at any depth under "chat." (e.g. chat.admin, chat.audit.*.raw),
// which could deliver internal or future subjects to client WebSockets
// unintentionally.  "chat.*" matches exactly one additional token, restricting
// delivery to the current chat.{room_id} pattern.  Same tightening applied to
// "notifications.*".  Both are intentional breaking changes if any internal
// service currently publishes multi-level subjects under these prefixes.
func (h *Hub) SubscribeToNATS(appCtx context.Context) error {
	// the admission barrier starts closed. Only the cache.revoke replay
	// watcher opens it, so every failure path below leaves admission refused.
	h.revocationCatchingUp.Store(true)
	// the authorization-cache barrier also starts closed. It opens only
	// after the first reset below, which runs after the live invalidation consumer
	// exists, so no event published in between is missed.
	h.authCacheAdmissionClosed.Store(true)
	if h.Nats == nil {
		err := fmt.Errorf("NATS connection is not configured")
		if h.Logger != nil {
			h.Logger.ErrorContext(appCtx, "NATS subscriptions cannot start without a connection", "err", err)
		}
		return err
	}

	h.chatReplayAvailable.Store(false)
	h.chatReplayPermanentlyDisabled.Store(false)
	h.setChatStreamIncarnation("")
	h.resetChatStreamSeq(0)
	if err := h.ensureJetStreamContext(); err != nil {
		return err
	}
	if err := h.subscribeChatAndNotifications(appCtx); err != nil {
		return err
	}
	invSub, err := h.subscribeCacheInvalidation(appCtx)
	if err != nil {
		return err
	}
	h.setInvalidationSubscription(invSub)
	revocationSub, err := h.subscribeCacheRevocation(appCtx)
	if err != nil {
		return err
	}
	if err := h.subscribeControl(appCtx); err != nil {
		return err
	}
	h.subscribeKeyRotation(appCtx)
	h.subscribePresence(appCtx)
	h.recordRevocationSubscription(revocationSub)
	h.watchRevocationCatchUp(appCtx, revocationSub)
	h.startAuthCacheAdmission(appCtx)

	if h.chatReplayAvailable.Load() {
		h.Logger.InfoContext(appCtx, "Subscribed to NATS JetStream streams (CHAT_EVENTS, NOTIFICATIONS_EVENTS)")
	} else {
		h.Logger.InfoContext(appCtx, "Subscribed to NATS topics")
	}
	return nil
}

// ensureJetStreamContext creates the JetStream context used by the durable
// cache-invalidation consumers when NewHub did not supply one.
func (h *Hub) ensureJetStreamContext() error {
	if h.js != nil {
		return nil
	}
	js, err := jetStreamContextFunc(h.Nats)
	h.js = js
	if err != nil {
		return fmt.Errorf("initialize JetStream for durable cache invalidations: %w", err)
	}
	return nil
}

func (h *Hub) log() *slog.Logger {
	if h == nil {
		return nil
	}
	return h.Logger
}

// subscribeChatAndNotifications binds the chat and notification subjects. The
// JetStream path is used only when enabled; the Core NATS fallback delivers the
// same subjects without replay.
func (h *Hub) subscribeChatAndNotifications(appCtx context.Context) error {
	var chatSub, notifSub *nats.Subscription
	var err error
	if h.enableJetStream {
		chatSub, notifSub, err = h.subscribeJetStreamChatAndNotifications(appCtx)
	} else {
		chatSub, notifSub, err = h.subscribeCoreChatAndNotifications(appCtx)
	}
	if err != nil {
		return err
	}
	h.subsMu.Lock()
	h.subs = append(h.subs, chatSub, notifSub)
	h.chatSub, h.notifSub = chatSub, notifSub
	h.subsMu.Unlock()
	return nil
}

func (h *Hub) subscribeJetStreamChatConsumers(
	appCtx context.Context,
	chatStartOpt nats.SubOpt,
	tracker *chatSeqTracker,
) (*nats.Subscription, *nats.Subscription, error) {
	// Chat and notification consumers are ephemeral. Each replica must receive
	// every live event for its own sockets, so no shared durable name is used:
	// nats.go rejects a second non-queue subscriber on one push consumer.
	chatSub, err := h.js.Subscribe("chat.*",
		h.handleChatDeliveryFor(appCtx, h.enableJetStream, tracker),
		chatStartOpt,
		nats.AckExplicit(),
		nats.ManualAck(),
	)
	if err != nil {
		return nil, nil, fmt.Errorf("subscribe to JetStream chat events: %w", err)
	}
	notifSub, err := h.js.Subscribe("notifications.*", h.handleNotifications(appCtx),
		nats.DeliverNew(),
		nats.AckExplicit(),
		nats.ManualAck(),
	)
	if err != nil {
		cleanupErr := chatSub.Unsubscribe()
		return nil, nil, fmt.Errorf("subscribe to JetStream notification events: %w", errors.Join(err, cleanupErr))
	}
	return chatSub, notifSub, nil
}

func (h *Hub) subscribeJetStreamChatAndNotifications(appCtx context.Context) (*nats.Subscription, *nats.Subscription, error) {
	if h.internalSecret == "" {
		return nil, nil, fmt.Errorf("secure chat replay requires a non-empty signing secret")
	}
	streamInfo, err := h.js.StreamInfo(h.streamChat)
	if err != nil {
		return nil, nil, fmt.Errorf("load chat stream metadata: %w", err)
	}
	if streamInfo == nil || streamInfo.Created.IsZero() {
		return nil, nil, fmt.Errorf("chat stream incarnation is unavailable")
	}
	incarnation := streamInfo.Created.UTC().Format(time.RFC3339Nano)
	tracker := h.newChatSeqTracker(false)
	defer h.abortChatSeqTracker(tracker)
	chatSub, notifSub, err := h.subscribeJetStreamChatConsumers(appCtx, nats.DeliverNew(), tracker)
	if err != nil {
		return nil, nil, err
	}
	h.activateChatSeqTracker(tracker)
	h.setChatStreamIncarnation(incarnation)
	h.recordChatStreamSeq(streamInfo.State.LastSeq)
	h.chatReplayAvailable.Store(true)
	return chatSub, notifSub, nil
}

func (h *Hub) subscribeCoreChatAndNotifications(appCtx context.Context) (*nats.Subscription, *nats.Subscription, error) {
	chatSub, err := coreNATSSubscribeFunc(h.Nats, "chat.*", h.handleCoreChat(appCtx))
	if err != nil {
		h.Logger.ErrorContext(appCtx, "NATS chat subscription failed — hub cannot deliver messages", "err", err)
		return nil, nil, err
	}
	notifSub, err := coreNATSSubscribeFunc(h.Nats, "notifications.*", h.handleNotifications(appCtx))
	if err != nil {
		h.Logger.ErrorContext(appCtx, "NATS notifications subscription failed — hub cannot deliver messages", "err", err)
		return nil, nil, err
	}
	return chatSub, notifSub, nil
}

// subscribeCacheInvalidation binds pure authorization-cache invalidations.
//
// The backend transactional outbox publishes two signed event classes on separate
// subjects of CACHE_INVALIDATIONS: pure authorization-cache invalidations on
// cache.invalidate and room membership revocations (evict_room) on cache.revoke.
// Each subject has exactly one ephemeral consumer per replica, so every verified
// event is applied once per replica.
//
// Pure invalidations are live-only. ws-hub replicas are stateless, so a fresh
// replica holds no invalidation-derived state and must not replay the
// seven-day CACHE_INVALIDATIONS retention on every start. Both consumers
// remain JetStream consumers, so acknowledgements still apply even when Core NATS
// is selected for chat delivery.
//
// Retention: this consumer contract does not depend on the stream's seven-day
// retention. DeliverNew starts at the first message published after the consumer
// exists, and the only bounded replay left is the cache.revoke window below.
//
// The subscription is returned unregistered. SubscribeToNATS and the reconnect path
// register it with setInvalidationSubscription, so a consumer opened during shutdown
// is never added to the drain list.
func (h *Hub) subscribeCacheInvalidation(appCtx context.Context) (*nats.Subscription, error) {
	invHandler := h.handleCacheInvalidation(appCtx)
	invOpts := append([]nats.SubOpt{nats.DeliverNew()}, h.invalidationConsumerOpts()...)
	var invSub *nats.Subscription
	var err error
	if h.subscribeCacheInvalidations != nil {
		invSub, err = h.subscribeCacheInvalidations(invHandler, invOpts...)
	} else {
		invSub, err = h.js.Subscribe("cache.invalidate", invHandler, invOpts...)
	}
	if err != nil {
		h.Logger.ErrorContext(appCtx, "JetStream cache invalidation subscription failed", "err", err)
		return nil, err
	}
	return invSub, nil
}

// setInvalidationSubscription records the live pure-invalidation consumer for drain
// on shutdown. It is the only writer of invalidationSub outside the reconnect path.
func (h *Hub) setInvalidationSubscription(sub *nats.Subscription) {
	h.subsMu.Lock()
	defer h.subsMu.Unlock()
	h.invalidationSub = sub
	if sub != nil {
		h.subs = append(h.subs, sub)
	}
}

// invalidationConsumerOpts applies the configured durable contract to both
// cache-invalidation consumers: explicit ack, the configured ack wait, max
// deliver and inactive threshold. A zero field is omitted only for hubs that were
// not built by NewHub; NewHub always resolves every field to a non-zero value.
func (h *Hub) invalidationConsumerOpts() []nats.SubOpt {
	opts := []nats.SubOpt{nats.AckExplicit(), nats.ManualAck()}
	if h.natsAckWait > 0 {
		opts = append(opts, nats.AckWait(h.natsAckWait))
	}
	if h.natsMaxDeliver != 0 {
		opts = append(opts, nats.MaxDeliver(h.natsMaxDeliver))
	}
	if h.natsInactiveThreshold > 0 {
		opts = append(opts, nats.InactiveThreshold(h.natsInactiveThreshold))
	}
	return opts
}

// subscribeCacheRevocation binds room revocations (evict_room) on cache.revoke.
//
// A room revocation must still reach a replica that starts after publication,
// for as long as the revoked token can remain usable. This consumer therefore
// starts at now minus the revocation replay window, which is bounded by the
// access-token lifetime rather than by stream retention.
func (h *Hub) subscribeCacheRevocation(appCtx context.Context) (*nats.Subscription, error) {
	revocationHandler := h.handleCacheInvalidation(appCtx)
	revocationOpts := append([]nats.SubOpt{
		nats.StartTime(time.Now().Add(-h.revocationReplayWindow)),
	}, h.invalidationConsumerOpts()...)
	var revocationSub *nats.Subscription
	var err error
	if h.subscribeCacheInvalidations != nil {
		revocationSub, err = h.subscribeCacheInvalidations(revocationHandler, revocationOpts...)
	} else {
		revocationSub, err = h.js.Subscribe("cache.revoke", revocationHandler, revocationOpts...)
	}
	if err != nil {
		h.Logger.ErrorContext(appCtx, "JetStream room revocation subscription failed", "err", err)
		return nil, err
	}
	if revocationSub != nil {
		h.subsMu.Lock()
		h.subs = append(h.subs, revocationSub)
		h.subsMu.Unlock()
	}
	return revocationSub, nil
}

// recordRevocationSubscription remembers the live cache.revoke consumer so the
// recovery path can replace it.
func (h *Hub) recordRevocationSubscription(sub *nats.Subscription) {
	h.subsMu.Lock()
	h.revocationSub = sub
	h.subsMu.Unlock()
}

// revocationCatchUpPollInterval bounds how often the admission barrier re-reads
// the cache.revoke consumer position while the replay is still draining.
const revocationCatchUpPollInterval = 50 * time.Millisecond

// startAdmissionWatcher runs a watcher under a Hub-owned cancellable
// child context tracked by admissionWatchWG so Hub.Stop joins it cleanly.
func (h *Hub) startAdmissionWatcher(appCtx context.Context, fn func(context.Context)) {
	h.lifecycleMu.Lock()
	if h.stopped.Load() {
		h.lifecycleMu.Unlock()
		return
	}
	watchCtx, watchCancel := context.WithCancel(appCtx)
	if h.admissionWatchCancels == nil {
		h.admissionWatchCancels = make(map[uint64]context.CancelFunc)
	}
	watchID := h.admissionWatchNextID
	h.admissionWatchNextID++
	h.admissionWatchCancels[watchID] = watchCancel
	h.admissionWatchWG.Add(1)
	h.lifecycleMu.Unlock()

	StartTrackedGoroutine(func() {
		defer h.admissionWatchWG.Done()
		defer func() {
			watchCancel()
			h.lifecycleMu.Lock()
			delete(h.admissionWatchCancels, watchID)
			h.lifecycleMu.Unlock()
		}()
		fn(watchCtx)
	})
}

// watchRevocationCatchUp starts the watcher that opens the admission barrier. A
// nil subscription has no replay to observe, so the barrier stays closed.
func (h *Hub) watchRevocationCatchUp(appCtx context.Context, sub *nats.Subscription) {
	if sub == nil {
		return
	}
	h.startAdmissionWatcher(appCtx, func(watchCtx context.Context) {
		h.awaitRevocationCatchUp(watchCtx, sub)
	})
}

// isCurrentRevocationSub reports whether sub is the active cache.revoke
// subscription, or whether no subscription is registered yet.
func (h *Hub) isCurrentRevocationSub(sub *nats.Subscription) bool {
	h.subsMu.Lock()
	defer h.subsMu.Unlock()
	return h.revocationSub == nil || h.revocationSub == sub
}

// awaitRevocationCatchUp ties the admission barrier to the cache.revoke consumer for
// the life of the subscription. The barrier closes when the NATS connection
// is down, when the consumer position cannot be read, or when the subscription is
// gone. It opens only when the consumer reports no undelivered and no unacknowledged
// messages, so a replica that lost its replay stays closed until the consumer has
// drained again. Live revocations in flight do not close an open barrier. The watcher
// exits when the context ends or the subscription is no longer valid.
func (h *Hub) awaitRevocationCatchUp(ctx context.Context, sub *nats.Subscription) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	lastReason := ""
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		if !h.isCurrentRevocationSub(sub) {
			return
		}
		if !sub.IsValid() {
			h.closeRevocationAdmissionIfCurrent(ctx, sub, &lastReason, "the cache.revoke subscription is closed", nil)
			return
		}
		timer.Reset(h.checkRevocationCatchUp(ctx, sub, &lastReason))
	}
}

// checkRevocationCatchUp evaluates the admission barrier once and returns the delay
// before the next evaluation.
func (h *Hub) checkRevocationCatchUp(ctx context.Context, sub *nats.Subscription, lastReason *string) time.Duration {
	if !h.natsConnectionUp() {
		h.closeRevocationAdmissionIfCurrent(ctx, sub, lastReason, "the NATS connection is down", nil)
		return revocationCatchUpPollInterval
	}
	reconnects := h.natsReconnects()
	h.subsMu.Lock()
	if h.revocationSub != nil && h.revocationSub != sub {
		h.subsMu.Unlock()
		return h.revocationWatchdogInterval
	}
	if h.revocationDrainedReconnects.Load() != reconnects {
		h.revocationCatchingUp.Store(true)
	}
	h.subsMu.Unlock()
	info, err := revocationConsumerInfoFunc(sub)
	if err != nil {
		h.closeRevocationAdmissionIfCurrent(ctx, sub, lastReason, "the cache.revoke consumer position is unavailable", err)
		return revocationCatchUpPollInterval
	}
	// A position requested in an earlier session cannot certify the new session.
	if !h.natsConnectionUp() || h.natsReconnects() != reconnects {
		h.closeRevocationAdmissionIfCurrent(ctx, sub, lastReason, "the NATS session changed during the cache.revoke consumer position check", nil)
		return revocationCatchUpPollInterval
	}
	if info.NumPending == 0 && info.NumAckPending == 0 {
		h.subsMu.Lock()
		if h.revocationSub != nil && h.revocationSub != sub {
			h.subsMu.Unlock()
			return h.revocationWatchdogInterval
		}
		h.revocationDrainedReconnects.Store(reconnects)
		opened := h.revocationCatchingUp.Swap(false)
		h.subsMu.Unlock()
		*lastReason = ""
		if opened {
			h.Logger.InfoContext(ctx, "Room revocation replay caught up; WebSocket admission enabled")
		}
		return h.revocationWatchdogInterval
	}
	// Live revocations are in flight. An open barrier stays open, and a closed barrier
	// stays closed until the consumer has drained.
	if h.revocationCatchingUp.Load() {
		return revocationCatchUpPollInterval
	}
	return h.revocationWatchdogInterval
}

// closeRevocationAdmissionIfCurrent closes the admission barrier only when sub
// is still the active cache.revoke subscription. The loss is logged when it
// starts and whenever its reason changes, not on every poll.
func (h *Hub) closeRevocationAdmissionIfCurrent(ctx context.Context, sub *nats.Subscription, lastReason *string, reason string, err error) {
	h.subsMu.Lock()
	if h.revocationSub != nil && h.revocationSub != sub {
		h.subsMu.Unlock()
		return
	}
	h.revocationCatchingUp.Store(true)
	h.subsMu.Unlock()
	if *lastReason == reason {
		return
	}
	*lastReason = reason
	h.Logger.WarnContext(ctx, "Room revocation replay not current; WebSocket admission closed until it drains",
		"reason", reason, "err", err)
}

// natsConnectionUp reports whether the connection that carries the replay consumer is up.
func (h *Hub) natsConnectionUp() bool {
	if h.revocationConnected != nil {
		return h.revocationConnected(h.Nats)
	}
	return h.Nats != nil && h.Nats.IsConnected()
}

// RevocationCatchingUp reports whether the cache.revoke replay is still draining.
// While it reports true, WebSocket admission and readiness fail closed.
func (h *Hub) RevocationCatchingUp() bool {
	return h.revocationCatchingUp.Load()
}

func (h *Hub) subscribeControl(appCtx context.Context) error {
	ctrlSub, err := coreNATSSubscribeFunc(h.Nats, "ws_hub.control", h.handleControlMessage(appCtx))
	if err != nil {
		h.Logger.ErrorContext(appCtx, "NATS control subscription failed — hub cannot receive session control events", "err", err)
		return err
	}
	h.subsMu.Lock()
	h.subs = append(h.subs, ctrlSub)
	h.subsMu.Unlock()
	return nil
}

// subscribeKeyRotation pre-warms the JWKS cache on key rotation. Failure
// is not fatal: the hub falls back to on-demand JWKS refresh.
func (h *Hub) subscribeKeyRotation(appCtx context.Context) {
	jwksSub, err := coreNATSSubscribeFunc(h.Nats, "keys.rotated", func(msg *nats.Msg) {
		h.Logger.InfoContext(appCtx, "JWKS rotation event received — pre-warming cache")
		h.tryForceRefreshJWKS(appCtx)
	})
	if err != nil {
		h.Logger.WarnContext(appCtx, "NATS keys.rotated subscription failed — falling back to on-demand refresh", "err", err)
		return
	}
	h.subsMu.Lock()
	h.subs = append(h.subs, jwksSub)
	h.subsMu.Unlock()
}

func (h *Hub) handleCoreChat(appCtx context.Context) nats.MsgHandler {
	return h.handleChatDeliveryFor(appCtx, false, nil)
}

func (h *Hub) handleChatDeliveryFor(
	appCtx context.Context,
	requireSequence bool,
	tracker *chatSeqTracker,
) nats.MsgHandler {
	return func(msg *nats.Msg) {
		h.runNATSCallbackWithPanicRecoveryFor(appCtx, msg, "chat", tracker, func() {
			h.handleChatDeliveryCallbackFor(appCtx, msg, requireSequence, tracker)
		})
	}
}

func (h *Hub) handleChatDeliveryCallbackFor(
	appCtx context.Context,
	msg *nats.Msg,
	requireSequence bool,
	tracker *chatSeqTracker,
) {
	if h.stopped.Load() {
		return
	}
	const natsCallbackTimeout = 30 * time.Second
	select {
	case <-appCtx.Done():
		return
	default:
	}

	msgCtx, cancel := context.WithTimeout(appCtx, natsCallbackTimeout)
	defer cancel()
	msgCtx = otel.GetTextMapPropagator().Extract(msgCtx, propagation.HeaderCarrier(msg.Header))
	_, span := otel.Tracer("hub").Start(msgCtx, "NATS.Subscribe.Chat",
		trace.WithAttributes(
			semconv.MessagingSystemKey.String("nats"),
			semconv.MessagingOperationTypeKey.String("receive"),
			semconv.MessagingDestinationNameKey.String("chat.*"),
		),
	)
	defer span.End()
	h.processChatDeliveryFor(msgCtx, msg, requireSequence, tracker)
}

func (h *Hub) processChatDeliveryFor(
	ctx context.Context,
	msg *nats.Msg,
	requireSequence bool,
	tracker *chatSeqTracker,
) {
	msgID := natsMessageID(msg)
	if h.isDuplicateChatMessage(msgID) {
		JetStreamDedupHitsTotal.Inc()
		if requireSequence {
			h.recordChatStreamSeqFromMsgFor(msg, tracker)
		}
		safeAck(msg)
		return
	}

	var wsMsg Message
	err := hubJSONUnmarshalFunc(msg.Data, &wsMsg)
	if h.stopped.Load() {
		return
	}
	if err != nil {
		h.Logger.WarnContext(ctx, "ws-hub: malformed NATS chat message dropped",
			"size", len(msg.Data), "error_type", fmt.Sprintf("%T", err))
		if requireSequence {
			h.recordChatStreamSeqFromMsgFor(msg, tracker)
		}
		safeAck(msg)
		return
	}
	if !validateLiveChatBinding(msg.Subject, &wsMsg) {
		h.Logger.WarnContext(ctx, "ws-hub: chat subject/envelope/payload room mismatch")
		h.terminateChatMessageFor(ctx, msg, "room binding mismatch", tracker)
		return
	}
	if !h.applyChatSequenceFor(ctx, msg, &wsMsg, requireSequence, tracker) {
		return
	}
	audienceUserIDs, audiencePresent, audienceErr := decodeChatAudience(msg.Data)
	if audienceErr != nil {
		h.Logger.WarnContext(ctx, "ws-hub: malformed NATS chat audience dropped",
			"size", len(msg.Data), "error_type", fmt.Sprintf("%T", audienceErr))
		if requireSequence {
			h.rejectUndeliverableSequencedChatFor(ctx, msg, &wsMsg, "invalid audience", tracker)
		} else {
			safeAck(msg)
		}
		return
	}
	if !audiencePresent {
		var eventPayload struct {
			Type string `json:"type"`
		}
		refreshRequired := json.Unmarshal(wsMsg.Payload, &eventPayload) == nil &&
			shouldRefreshMissingAudienceCheckpoint(wsMsg.Type, eventPayload.Type)
		checkpointFields := map[string]any{
			"type":    "replay_checkpoint",
			"chat_id": wsMsg.Room,
		}
		if refreshRequired {
			checkpointFields["refresh_required"] = true
		}
		checkpointPayload, err := hubJSONMarshalFunc(checkpointFields)
		if err != nil {
			h.Logger.WarnContext(ctx, "ws-hub: failed to build missing-audience checkpoint",
				"subject", msg.Subject, "room", wsMsg.Room, "err", err)
			if requireSequence {
				h.rejectUndeliverableSequencedChatFor(ctx, msg, &wsMsg, "checkpoint marshal failed", tracker)
			} else {
				safeAck(msg)
			}
			return
		}
		// Do not trust room-wide delivery of an old producer's full payload.
		// Preserve the outer routing fields and sequence while replacing only
		// the browser-visible event body with an event-free checkpoint/control
		// frame. refresh_required only asks the client to recover persisted state.
		wsMsg.Payload = checkpointPayload
	}
	wsMsg.audienceUserIDs = audienceUserIDs
	wsMsg.audiencePresent = audiencePresent
	h.enqueueChatDeliveryFor(ctx, msg, &wsMsg, msgID, requireSequence, tracker)
}

func (h *Hub) isDuplicateChatMessage(msgID string) bool {
	if msgID == "" || h.dedupCache == nil {
		return false
	}
	_, found := h.dedupCache.Get(msgID)
	return found
}

// chatSeqTracker isolates sequence and pending-NAK updates for a single
// JetStream chat subscription across recovery and replacement. All fields are
// guarded by Hub.chatSeqMu.
type chatSeqTracker struct {
	gen       uint64
	active    bool
	committed bool
	aborted   bool
	maxSeq    uint64
	pending   map[uint64]struct{}
}

func (h *Hub) applyChatSequenceFor(
	ctx context.Context,
	msg *nats.Msg,
	wsMsg *Message,
	requireSequence bool,
	tracker *chatSeqTracker,
) bool {
	// Replay metadata is server-owned. Core NATS fallback has no trusted stream
	// sequence and must not retain client- or publisher-supplied JSON fields.
	wsMsg.MessageReplayMetadata = nil
	metadata, err := msg.Metadata()
	if err == nil && metadata.Sequence.Stream > 0 {
		wsMsg.MessageReplayMetadata = &MessageReplayMetadata{
			Seq:    metadata.Sequence.Stream,
			Stream: metadata.Stream,
		}
		return true
	}
	if !requireSequence {
		return true
	}
	h.Logger.WarnContext(ctx, "ws-hub: unsequenced JetStream chat message rejected",
		"error_type", fmt.Sprintf("%T", err))
	h.terminateChatMessageFor(ctx, msg, "missing JetStream sequence", tracker)
	return false
}

func (h *Hub) terminateChatMessageFor(
	ctx context.Context,
	msg *nats.Msg,
	reason string,
	tracker *chatSeqTracker,
) {
	if err := safeTerm(msg); err != nil {
		if errors.Is(err, nats.ErrMsgNotBound) || errors.Is(err, nats.ErrNotJSMessage) {
			return
		}
		h.Logger.WarnContext(ctx, "Failed to terminate rejected NATS chat message",
			"reason", reason, "error_type", fmt.Sprintf("%T", err))
		safeNakWithDelay(msg, 5*time.Second)
		h.recordChatStreamSeqNakFromMsgFor(msg, tracker)
		return
	}
	h.recordChatStreamSeqFromMsgFor(msg, tracker)
}

// recordChatStreamSeq advances the highest terminally handled chat stream
// sequence without ever regressing it and clears any pending NAK for it.
func (h *Hub) recordChatStreamSeq(seq uint64) {
	h.recordChatStreamSeqFor(seq, nil)
}

func (h *Hub) recordChatStreamSeqFor(seq uint64, tracker *chatSeqTracker) {
	if seq == 0 {
		return
	}
	h.chatSeqMu.Lock()
	if tracker != nil {
		if tracker.aborted {
			h.chatSeqMu.Unlock()
			return
		}
		if tracker.active {
			delete(tracker.pending, seq)
			if seq > tracker.maxSeq {
				tracker.maxSeq = seq
			}
			h.chatSeqMu.Unlock()
			return
		}
		if tracker.gen < h.activeChatSubGen {
			h.chatSeqMu.Unlock()
			return
		}
	}
	delete(h.pendingChatSeqs, seq)
	if seq > h.lastChatSeq.Load() {
		h.lastChatSeq.Store(seq)
	}
	h.chatSeqMu.Unlock()
}

// recordChatStreamSeqNakFor marks seq as unhandled so recovery does not skip it.
func (h *Hub) recordChatStreamSeqNakFor(seq uint64, tracker *chatSeqTracker) {
	if seq == 0 {
		return
	}
	h.chatSeqMu.Lock()
	if tracker != nil {
		if tracker.aborted {
			h.chatSeqMu.Unlock()
			return
		}
		if tracker.active {
			if tracker.pending == nil {
				tracker.pending = make(map[uint64]struct{})
			}
			tracker.pending[seq] = struct{}{}
			h.chatSeqMu.Unlock()
			return
		}
		if tracker.gen < h.activeChatSubGen {
			h.chatSeqMu.Unlock()
			return
		}
	}
	if h.pendingChatSeqs == nil {
		h.pendingChatSeqs = make(map[uint64]struct{})
	}
	h.pendingChatSeqs[seq] = struct{}{}
	h.chatSeqMu.Unlock()
}

// recordChatStreamSeqNakFromMsgFor marks the JetStream sequence from msg as
// unhandled when metadata is present.
func (h *Hub) recordChatStreamSeqNakFromMsgFor(msg *nats.Msg, tracker *chatSeqTracker) {
	if msg == nil {
		return
	}
	metadata, err := msg.Metadata()
	if err != nil || metadata.Sequence.Stream == 0 {
		return
	}
	h.recordChatStreamSeqNakFor(metadata.Sequence.Stream, tracker)
}

// resetChatStreamSeq clears pending NAKs and sets lastChatSeq to seq.
func (h *Hub) resetChatStreamSeq(seq uint64) {
	h.chatSeqMu.Lock()
	clear(h.pendingChatSeqs)
	h.lastChatSeq.Store(seq)
	h.chatSeqMu.Unlock()
}

// newChatSeqTracker allocates a generation-scoped tracker for one chat
// subscription. When recoveryWindow is true, updates buffer inside the tracker
// until finishChatRecovery commits them.
func (h *Hub) newChatSeqTracker(recoveryWindow bool) *chatSeqTracker {
	h.chatSeqMu.Lock()
	h.chatSubGenSeq++
	tracker := &chatSeqTracker{
		gen:    h.chatSubGenSeq,
		active: recoveryWindow,
	}
	h.chatSeqMu.Unlock()
	return tracker
}

// abortChatSeqTracker discards buffered updates from an uncommitted chat
// subscription so late callbacks cannot mutate hub sequence state.
func (h *Hub) abortChatSeqTracker(tracker *chatSeqTracker) {
	h.chatSeqMu.Lock()
	if !tracker.committed {
		tracker.active = false
		tracker.aborted = true
		tracker.pending = nil
	}
	h.chatSeqMu.Unlock()
}

// activateChatSeqTracker promotes tracker as the active chat subscription
// generation without resetting sequence state.
func (h *Hub) activateChatSeqTracker(tracker *chatSeqTracker) {
	h.chatSeqMu.Lock()
	tracker.committed = true
	tracker.active = false
	if tracker.gen > h.activeChatSubGen {
		h.activeChatSubGen = tracker.gen
	}
	h.chatSeqMu.Unlock()
}

// finishChatRecovery promotes tracker and reconciles lastChatSeq and pending
// NAKs after a gap or stream recreation while keeping newer arrivals and NAKs
// observed on the replacement subscription.
func (h *Hub) finishChatRecovery(tracker *chatSeqTracker, seq uint64, resetLast bool) {
	h.chatSeqMu.Lock()
	var windowMax uint64
	if tracker != nil {
		tracker.committed = true
		tracker.active = false
		if tracker.gen > h.activeChatSubGen {
			h.activeChatSubGen = tracker.gen
		}
		windowMax = tracker.maxSeq
	}
	if resetLast {
		h.lastChatSeq.Store(max(seq, windowMax))
	} else if nextSeq := max(seq, windowMax); nextSeq > h.lastChatSeq.Load() {
		h.lastChatSeq.Store(nextSeq)
	}
	clear(h.pendingChatSeqs)
	if tracker != nil {
		if len(tracker.pending) > 0 && h.pendingChatSeqs == nil {
			h.pendingChatSeqs = make(map[uint64]struct{})
		}
		for pending := range tracker.pending {
			if pending > seq {
				h.pendingChatSeqs[pending] = struct{}{}
			}
		}
		tracker.pending = nil
	}
	h.chatSeqMu.Unlock()
}

// effectiveLastChatSeq returns the highest sequence before any pending NAK, or
// lastChatSeq when no earlier sequence is waiting for redelivery.
func (h *Hub) effectiveLastChatSeq() uint64 {
	h.chatSeqMu.Lock()
	defer h.chatSeqMu.Unlock()
	last := h.lastChatSeq.Load()
	var minPending uint64
	for seq := range h.pendingChatSeqs {
		if minPending == 0 || seq < minPending {
			minPending = seq
		}
	}
	if minPending > 0 && minPending-1 < last {
		return minPending - 1
	}
	return last
}

// recordChatStreamSeqFromMsgFor records the JetStream stream sequence from msg
// when metadata is present.
func (h *Hub) recordChatStreamSeqFromMsgFor(msg *nats.Msg, tracker *chatSeqTracker) {
	if msg == nil {
		return
	}
	metadata, err := msg.Metadata()
	if err != nil || metadata.Sequence.Stream == 0 {
		return
	}
	h.recordChatStreamSeqFor(metadata.Sequence.Stream, tracker)
}

// sequencedChatUndeliverableReason reports why a sequenced chat message cannot
// be fanned out. Broadcast drops such messages after the JetStream ACK, which
// would leave a silent gap in the client's replay sequence.
func sequencedChatUndeliverableReason(wsMsg *Message) string {
	data, err := hubJSONMarshalFunc(wsMsg)
	if err != nil {
		return "marshal failed"
	}
	if len(data) > maxBroadcastBytes {
		return "oversized"
	}
	wsMsg.marshaledData = data
	return ""
}

// replaceOversizedChatPayload replaces an oversized message payload with a
// replay checkpoint while keeping routing, audience, and sequence metadata.
func replaceOversizedChatPayload(wsMsg *Message) string {
	checkpointPayload, err := hubJSONMarshalFunc(map[string]any{
		"type":             "replay_checkpoint",
		"chat_id":          wsMsg.Room,
		"refresh_required": true,
	})
	if err != nil {
		return "checkpoint marshal failed"
	}
	wsMsg.Payload = checkpointPayload
	wsMsg.marshaledData = nil
	return sequencedChatUndeliverableReason(wsMsg)
}

// rejectUndeliverableSequencedChatFor terminates the message instead of
// acknowledging it, then resynchronizes the room: connected clients reconnect
// and resume from their last delivered sequence instead of continuing past the
// gap. Termination stops JetStream from redelivering a poison message forever.
func (h *Hub) rejectUndeliverableSequencedChatFor(
	ctx context.Context,
	msg *nats.Msg,
	wsMsg *Message,
	reason string,
	tracker *chatSeqTracker,
) {
	BroadcastDropsTotal.Inc()
	h.Logger.WarnContext(ctx, "ws-hub: sequenced chat message cannot be broadcast; resynchronizing room",
		"sequence", wsMsg.replaySequence(), "reason", reason)
	h.scheduleFailRoomClients(wsMsg.Room)
	h.terminateChatMessageFor(ctx, msg, reason, tracker)
}

func (h *Hub) enqueueChatDeliveryFor(
	ctx context.Context,
	msg *nats.Msg,
	wsMsg *Message,
	msgID string,
	requireSequence bool,
	tracker *chatSeqTracker,
) {
	if h.stopped.Load() {
		return
	}
	sequenced := requireSequence && wsMsg.replaySequence() > 0
	reason := sequencedChatUndeliverableReason(wsMsg)
	if reason == "oversized" {
		reason = replaceOversizedChatPayload(wsMsg)
	}
	if reason != "" {
		if sequenced {
			h.rejectUndeliverableSequencedChatFor(ctx, msg, wsMsg, reason, tracker)
			return
		}
		BroadcastDropsTotal.Inc()
		h.Logger.WarnContext(ctx, "ws-hub: unsequenced chat message cannot be broadcast; resynchronizing room",
			"room", wsMsg.Room, "reason", reason)
		h.scheduleFailRoomClients(wsMsg.Room)
		return
	}
	select {
	case h.Broadcast <- wsMsg:
		if msgID != "" && h.dedupCache != nil {
			h.dedupCache.Add(msgID, time.Now())
		}
		if requireSequence {
			h.recordChatStreamSeqFor(wsMsg.replaySequence(), tracker)
		}
		safeAck(msg)
	default:
		BroadcastDropsTotal.Inc()
		if requireSequence && wsMsg.replaySequence() > 0 {
			h.recordChatStreamSeqNakFor(wsMsg.replaySequence(), tracker)
			h.scheduleFailRoomClients(wsMsg.Room)
		}
		h.Logger.WarnContext(ctx, "Broadcast channel full, dropping NATS chat message",
			"queue_capacity", cap(h.Broadcast))
		safeNakWithDelay(msg, 5*time.Second)
	}
}

func notificationUserIDFromSubject(subject string) (string, bool) {
	userID, ok := strings.CutPrefix(subject, "notifications.")
	if !ok || userID == "" || strings.ContainsAny(userID, ".*> \t\r\n") {
		return "", false
	}
	return userID, true
}

func (h *Hub) handleNotifications(appCtx context.Context) nats.MsgHandler {
	return func(msg *nats.Msg) {
		h.runNATSCallbackWithPanicRecovery(appCtx, msg, "notifications", func() {
			h.handleNotificationsCallback(appCtx, msg)
		})
	}
}

func (h *Hub) handleNotificationsCallback(appCtx context.Context, msg *nats.Msg) {
	if h.stopped.Load() {
		return
	}
	const natsCallbackTimeout = 30 * time.Second
	select {
	case <-appCtx.Done():
		return
	default:
	}

	msgCtx, cancel := context.WithTimeout(appCtx, natsCallbackTimeout)
	defer cancel()
	msgCtx = otel.GetTextMapPropagator().Extract(msgCtx, propagation.HeaderCarrier(msg.Header))
	_, span := otel.Tracer("hub").Start(msgCtx, "NATS.Subscribe.Notifications",
		trace.WithAttributes(
			semconv.MessagingSystemKey.String("nats"),
			semconv.MessagingOperationTypeKey.String("receive"),
			semconv.MessagingDestinationNameKey.String("notifications.*"),
		),
	)
	defer span.End()

	msgID := ""
	if msg.Header != nil {
		msgID = msg.Header.Get("Nats-Msg-Id")
	}
	if msgID != "" && h.dedupCache != nil {
		if _, ok := h.dedupCache.Get(msgID); ok {
			JetStreamDedupHitsTotal.Inc()
			safeAck(msg)
			return
		}
	}

	wsMsg, valid := h.decodeNotification(msgCtx, msg)
	if !valid {
		return
	}
	select {
	case h.Broadcast <- wsMsg:
		if msgID != "" && h.dedupCache != nil {
			h.dedupCache.Add(msgID, time.Now())
		}
		safeAck(msg)
	default:
		BroadcastDropsTotal.Inc()
		h.Logger.WarnContext(msgCtx, "Broadcast channel full, dropping NATS notification")
		safeNakWithDelay(msg, 5*time.Second)
	}
}

func (h *Hub) decodeNotification(msgCtx context.Context, msg *nats.Msg) (*Message, bool) {
	var wsMsg Message
	err := hubJSONUnmarshalFunc(msg.Data, &wsMsg)
	if h.stopped.Load() {
		return nil, false
	}
	if err != nil {
		h.Logger.WarnContext(msgCtx, "ws-hub: malformed NATS notification dropped",
			"size", len(msg.Data), "error_type", fmt.Sprintf("%T", err))
		safeAck(msg)
		return nil, false
	}
	subjectUserID, validSubject := notificationUserIDFromSubject(msg.Subject)
	if !validSubject || wsMsg.To == "" || wsMsg.To != subjectUserID || wsMsg.Room != "" {
		h.Logger.WarnContext(msgCtx, "ws-hub: NATS notification destination rejected",
			"valid_subject", validSubject, "has_to", wsMsg.To != "", "has_room", wsMsg.Room != "")
		safeAck(msg)
		return nil, false
	}
	wsMsg.Type = "notification"
	return &wsMsg, true
}

type cacheInvalidationPayload struct {
	Data struct {
		EvictRoom bool   `json:"evict_room,omitempty"`
		RoomID    string `json:"room_id"`
		Timestamp uint64 `json:"timestamp"`
		UserID    string `json:"user_id"`
	} `json:"data"`
	Signature string `json:"signature"`
}

// handleCacheInvalidation returns the consumer callback for the cache-invalidation
// subjects. Both subjects share this handler: the verified payload decides how an
// event is applied, and the subject decides only its replay policy.
func (h *Hub) handleCacheInvalidation(appCtx context.Context) nats.MsgHandler {
	return func(msg *nats.Msg) {
		h.runNATSCallbackWithPanicRecovery(appCtx, msg, "cache.invalidate", func() {
			h.handleCacheInvalidationCallback(appCtx, msg)
		})
	}
}

func (h *Hub) handleCacheInvalidationCallback(appCtx context.Context, msg *nats.Msg) {
	const natsCallbackTimeout = 30 * time.Second
	select {
	case <-appCtx.Done():
		return
	default:
	}

	msgCtx, cancel := context.WithTimeout(appCtx, natsCallbackTimeout)
	defer cancel()
	msgCtx = otel.GetTextMapPropagator().Extract(msgCtx, propagation.HeaderCarrier(msg.Header))
	msgCtx, span := otel.Tracer("hub").Start(msgCtx, "NATS.Subscribe.CacheInvalidate",
		trace.WithAttributes(
			semconv.MessagingSystemKey.String("nats"),
			semconv.MessagingOperationTypeKey.String("receive"),
			semconv.MessagingDestinationNameKey.String(msg.Subject),
		),
	)
	defer span.End()

	h.processCacheInvalidationMessage(msgCtx, msg, span)
}

func (h *Hub) processCacheInvalidationMessage(ctx context.Context, msg *nats.Msg, span trace.Span) {
	payload, ok := h.decodeCacheInvalidationMessage(ctx, msg)
	if !ok {
		return
	}
	if !h.verifyCacheInvalidationSignature(ctx, msg, payload) {
		return
	}
	h.checkCacheInvalidationSubject(ctx, msg, payload)
	if !h.applyCacheInvalidation(ctx, msg, span, payload) {
		return
	}
	safeAck(msg)
}

// checkCacheInvalidationSubject enforces the publisher contract after verification:
// room revocations (evict_room) travel on cache.revoke and pure invalidations on
// cache.invalidate. A mismatch is logged as a contract violation, but the verified
// event is still applied. Dropping a revocation would leave a removed member
// connected, and applying a misrouted pure invalidation only forces a re-check.
func (h *Hub) checkCacheInvalidationSubject(ctx context.Context, msg *nats.Msg, payload cacheInvalidationPayload) {
	expected := "cache.invalidate"
	if payload.Data.EvictRoom {
		expected = "cache.revoke"
	}
	if msg.Subject == expected {
		return
	}
	h.Logger.ErrorContext(ctx, "ws-hub: cache invalidation contract violation; applying verified event",
		"subject", msg.Subject, "expected_subject", expected, "evict_room", payload.Data.EvictRoom)
}

func (h *Hub) decodeCacheInvalidationMessage(
	ctx context.Context,
	msg *nats.Msg,
) (cacheInvalidationPayload, bool) {
	var payload cacheInvalidationPayload
	if err := hubJSONUnmarshalFunc(msg.Data, &payload); err != nil {
		h.Logger.WarnContext(ctx, "ws-hub: malformed NATS cache.invalidate message dropped",
			"subject", msg.Subject, "size", len(msg.Data), "err", err)
		h.rejectCacheInvalidation(ctx, msg)
		return payload, false
	}
	if !cacheInvalidationIdentifiersValid(payload) {
		h.Logger.WarnContext(ctx, "ws-hub: invalid cache.invalidate identifiers dropped",
			"subject", msg.Subject)
		h.rejectCacheInvalidation(ctx, msg)
		return payload, false
	}
	return payload, true
}

func cacheInvalidationIdentifiersValid(payload cacheInvalidationPayload) bool {
	return isValidUUID(payload.Data.UserID) &&
		(!payload.Data.EvictRoom || isValidUUID(payload.Data.RoomID)) &&
		(payload.Data.EvictRoom || payload.Data.RoomID == "" || isValidUUID(payload.Data.RoomID))
}

func (h *Hub) verifyCacheInvalidationSignature(
	ctx context.Context,
	msg *nats.Msg,
	payload cacheInvalidationPayload,
) bool {
	dataBytes, err := hubJSONMarshalFunc(payload.Data)
	if err != nil {
		h.Logger.ErrorContext(ctx, "Failed to marshal validation data", "err", err)
		h.rejectCacheInvalidation(ctx, msg)
		return false
	}

	hFunc := hmac.New(sha256.New, []byte(h.internalSecret))
	if _, err := hmacWriteFunc(hFunc, dataBytes); err != nil {
		h.Logger.ErrorContext(ctx, "Failed to write data to HMAC", "err", err)
		h.rejectCacheInvalidation(ctx, msg)
		return false
	}
	expectedSigBytes := hFunc.Sum(nil)

	payloadSigBytes, decodeErr := hex.DecodeString(payload.Signature)
	if decodeErr != nil || !hmac.Equal(payloadSigBytes, expectedSigBytes) {
		h.Logger.WarnContext(ctx, "Invalid internal NATS signature — dropping event")
		h.rejectCacheInvalidation(ctx, msg)
		return false
	}
	return true
}

func (h *Hub) rejectCacheInvalidation(ctx context.Context, msg *nats.Msg) {
	if err := safeTerm(msg); err != nil &&
		!errors.Is(err, nats.ErrMsgNotBound) && !errors.Is(err, nats.ErrNotJSMessage) {
		h.Logger.WarnContext(ctx, "Failed to terminate invalid cache invalidation", "err", err)
		safeNakWithDelay(msg, 5*time.Second)
	}
}

func roomRevocationPublicationFromMessage(msg *nats.Msg) roomRevocationPublication {
	if msg != nil {
		if metadata, err := msg.Metadata(); err == nil &&
			metadata.Sequence.Stream > 0 && !metadata.Timestamp.IsZero() {
			return roomRevocationPublication{
				publishedAt:    metadata.Timestamp,
				streamSequence: metadata.Sequence.Stream,
			}
		}
	}
	return roomRevocationPublication{publishedAt: time.Now()}
}

func (h *Hub) applyCacheInvalidation(
	ctx context.Context,
	msg *nats.Msg,
	span trace.Span,
	payload cacheInvalidationPayload,
) bool {
	if payload.Data.EvictRoom {
		publication := roomRevocationPublicationFromMessage(msg)
		if err := h.evictRoomMembershipAt(ctx, payload.Data.UserID, payload.Data.RoomID, publication); err != nil {
			errorType := fmt.Sprintf("%T", err)
			h.Logger.ErrorContext(ctx, "Room membership revocation could not be confirmed; retrying",
				"error_type", errorType)
			span.AddEvent(semconv.ExceptionEventName, trace.WithAttributes(
				semconv.ExceptionType(errorType),
				semconv.ExceptionMessage("room membership revocation could not be confirmed"),
			))
			safeNakWithDelay(msg, 5*time.Second)
			return false
		}
		CacheInvalidationsTotal.Inc()
	} else if h.authClient != nil {
		var invalidationErr error
		if !runAuthorizationCallback(func() {
			if invalidator, ok := h.authClient.(RoomAuthCacheInvalidator); ok {
				invalidationErr = invalidator.InvalidateRoomAuthorization(ctx, payload.Data.UserID, payload.Data.RoomID)
				return
			}
			h.authClient.Invalidate(payload.Data.UserID, payload.Data.RoomID)
		}) {
			err := errors.New("authorization cache invalidation panicked")
			h.Logger.ErrorContext(ctx, "Cache invalidation failed; retrying", "err", err)
			span.RecordError(err)
			safeNakWithDelay(msg, 5*time.Second)
			return false
		}
		if invalidationErr != nil {
			errorType := fmt.Sprintf("%T", invalidationErr)
			h.Logger.ErrorContext(ctx, "Cache invalidation failed; retrying", "error_type", errorType)
			span.AddEvent(semconv.ExceptionEventName, trace.WithAttributes(
				semconv.ExceptionType(errorType),
				semconv.ExceptionMessage("authorization cache invalidation failed"),
			))
			safeNakWithDelay(msg, 5*time.Second)
			return false
		}
		CacheInvalidationsTotal.Inc()
	}
	return true
}

func (h *Hub) roomMembershipLock(userID, roomID string) *roomMembershipLock {
	return h.roomMembershipLocks.acquire(roomMembershipKey{userID: userID, roomID: roomID})
}

const roomMembershipWriteDrainTimeout = 10 * time.Second

func (h *Hub) evictRoomMembershipAt(
	ctx context.Context,
	userID string,
	roomID string,
	publication roomRevocationPublication,
) error {
	lock, epoch, drained, err := h.beginRoomMembershipRevocation(ctx, userID, roomID)
	if err != nil {
		return err
	}
	defer lock.release()

	if err := h.drainRoomMembershipWrites(ctx, lock, epoch, userID, roomID, drained, publication); err != nil {
		return err
	}
	allowed, authErr, canRefresh := h.refreshRoomAuthorizationForRevocation(ctx, userID, roomID)
	h.finishRoomMembershipRevocationAt(lock, epoch, userID, roomID, allowed, authErr, canRefresh, publication)
	if authErr != nil {
		if !canRefresh {
			return authErr
		}
		return fmt.Errorf("refresh room authorization: %w", authErr)
	}
	return nil
}

func (h *Hub) beginRoomMembershipRevocation(
	ctx context.Context,
	userID string,
	roomID string,
) (*roomMembershipLock, *roomMembershipEpoch, chan struct{}, error) {
	for {
		lock := h.roomMembershipLock(userID, roomID)
		lock.Lock()
		entry := lock.entry
		if entry.mutationPending {
			changed := entry.changedLocked()
			lock.Unlock()
			select {
			case <-changed:
				continue
			case <-ctx.Done():
				return nil, nil, nil, fmt.Errorf("wait for room membership mutation: %w", ctx.Err())
			}
		}
		epoch := &roomMembershipEpoch{marker: 1}
		entry.revocationEpoch = epoch
		if entry.revocations == 0 {
			entry.signalChangedLocked()
		}
		entry.revocations++
		drained := entry.writesDrained
		lock.unlockRetained()
		return lock, epoch, drained, nil
	}
}

func (h *Hub) drainRoomMembershipWrites(
	ctx context.Context,
	lock *roomMembershipLock,
	epoch *roomMembershipEpoch,
	userID string,
	roomID string,
	drained <-chan struct{},
	publication roomRevocationPublication,
) error {
	if drained == nil {
		return nil
	}
	drainCtx, cancel := context.WithTimeout(ctx, roomMembershipWriteDrainTimeout)
	defer cancel()
	select {
	case <-drained:
		return nil
	case <-drainCtx.Done():
		drainErr := drainCtx.Err()
		h.failClosedRoomMembershipDrainAt(lock, epoch, userID, roomID, publication)
		return fmt.Errorf("wait for in-flight room writes: %w", drainErr)
	}
}

func (h *Hub) failClosedRoomMembershipDrainAt(
	lock *roomMembershipLock,
	epoch *roomMembershipEpoch,
	userID string,
	roomID string,
	publication roomRevocationPublication,
) {
	lock.Lock()
	entry := lock.entry
	current := entry.revocationEpoch == epoch
	if current {
		entry.drainFailedClosed.Store(true)
		entry.mutationPending = true
		h.markRoomRevocationPending(userID, roomID, publication, !h.roomAuthorizationRefresherAvailable())
	}
	lock.unlockRetained()
	if current {
		h.removeRoomMemberWithoutWriteLock(userID, roomID)
	}
	lock.Lock()
	entry = lock.entry
	if current {
		entry.mutationPending = false
		if entry.writesInFlight == 0 {
			entry.drainFailedClosed.Store(false)
		}
	}
	entry.revocations--
	if current || entry.revocations == 0 {
		entry.signalChangedLocked()
	}
	lock.unlockRetained()
}

// runAuthorizationCallback confines recovery to external authorization calls.
// A panic is an unconfirmed operation, not proof that the NATS event is poison.
func runAuthorizationCallback(callback func()) (completed bool) {
	defer func() {
		if recover() != nil {
			completed = false
		}
	}()
	callback()
	return true
}

func (h *Hub) refreshRoomAuthorizationForRevocation(
	ctx context.Context,
	userID string,
	roomID string,
) (allowed bool, authErr error, canRefresh bool) {
	refresher, ok := h.authClient.(RoomAuthorizationRefresher)
	if !ok {
		return false, errors.New("room auth client cannot confirm uncached membership state"), false
	}
	if err := ctx.Err(); err != nil {
		return false, err, true
	}
	if !runAuthorizationCallback(func() {
		allowed, authErr = refresher.RefreshRoomAuthorization(ctx, userID, roomID)
	}) {
		return false, errors.New("room authorization refresh panicked"), true
	}
	return allowed, authErr, true
}

func (h *Hub) roomAuthorizationRefresherAvailable() bool {
	_, ok := h.authClient.(RoomAuthorizationRefresher)
	return ok
}

func (h *Hub) finishRoomMembershipRevocationAt(
	lock *roomMembershipLock,
	epoch *roomMembershipEpoch,
	userID string,
	roomID string,
	allowed bool,
	authErr error,
	canRefresh bool,
	publication roomRevocationPublication,
) {
	lock.Lock()
	entry := lock.entry
	current := entry.revocationEpoch == epoch
	removeMembership := current && (authErr != nil || !allowed)
	if current {
		if authErr != nil {
			h.markRoomRevocationPending(userID, roomID, publication, !canRefresh)
		} else {
			h.clearRoomRevocationPending(userID, roomID)
		}
		if removeMembership {
			entry.mutationPending = true
		}
	}
	lock.unlockRetained()

	if removeMembership {
		h.removeRoomMemberWithoutWriteLock(userID, roomID)
	}

	lock.Lock()
	entry = lock.entry
	if removeMembership {
		entry.mutationPending = false
		entry.signalChangedLocked()
	}
	entry.revocations--
	if entry.revocations == 0 {
		entry.signalChangedLocked()
	}
	lock.unlockRetained()
}

func roomAccessRevokedNotice(roomID string) []byte {
	return []byte(
		`{"code":"` + roomAccessRevokedCode +
			`","detail":"` + roomAccessRevokedDetail +
			`","room":"` + roomID +
			`","type":"error"}`,
	)
}

// removeRoomMemberWithoutWriteLock runs only while the keyed admission barrier
// is closed. Membership maps have their own locks; avoiding writeMu keeps a
// non-room socket write from making revocation wait without a bound.
func (h *Hub) removeRoomMemberWithoutWriteLock(userID, roomID string) {
	h.mu.RLock()
	clients := make([]*Client, 0, len(h.Rooms[roomID]))
	for client := range h.Rooms[roomID] {
		if client.UserID == userID {
			clients = append(clients, client)
		}
	}
	h.mu.RUnlock()

	for _, client := range clients {
		client.leaveRoomLocked(roomID)
		_ = safeSend(client.Send, roomAccessRevokedNotice(roomID))
	}
}

func (h *Hub) markRoomRevocationPending(
	userID string,
	roomID string,
	publication roomRevocationPublication,
	sticky bool,
) {
	now := time.Now()
	if publication.publishedAt.IsZero() {
		publication.publishedAt = now
	}
	marker := pendingRoomRevocation{
		streamSequence: publication.streamSequence,
		expiresAt:      publication.publishedAt.Add(pendingRoomRevocationTTL),
		sticky:         sticky,
	}
	if sticky {
		marker.expiresAt = time.Time{}
	}

	key := roomMembershipKey{userID: userID, roomID: roomID}
	h.pendingRoomRevocationsMu.Lock()
	defer h.pendingRoomRevocationsMu.Unlock()
	h.pruneExpiredRoomRevocationsLocked(now)
	if h.pendingRoomRevocations == nil {
		h.pendingRoomRevocations = make(map[roomMembershipKey]pendingRoomRevocation)
	}

	current, exists := h.pendingRoomRevocations[key]
	if exists {
		if current.sticky {
			return
		}
		if sticky {
			h.pendingRoomRevocations[key] = marker
			return
		}
		if publication.streamSequence == 0 || publication.streamSequence <= current.streamSequence {
			return
		}
		if !marker.expiresAt.After(now) {
			return
		}
		if marker.expiresAt.Before(current.expiresAt) {
			marker.expiresAt = current.expiresAt
		}
	}
	if !sticky && !marker.expiresAt.After(now) {
		return
	}
	h.pendingRoomRevocations[key] = marker
}

func (h *Hub) clearRoomRevocationPending(userID, roomID string) {
	h.pendingRoomRevocationsMu.Lock()
	defer h.pendingRoomRevocationsMu.Unlock()
	delete(h.pendingRoomRevocations, roomMembershipKey{userID: userID, roomID: roomID})
}

func (h *Hub) isRoomRevocationPending(userID, roomID string) bool {
	key := roomMembershipKey{userID: userID, roomID: roomID}
	now := time.Now()
	h.pendingRoomRevocationsMu.Lock()
	defer h.pendingRoomRevocationsMu.Unlock()
	marker, pending := h.pendingRoomRevocations[key]
	if !pending {
		return false
	}
	if !marker.sticky && !now.Before(marker.expiresAt) {
		delete(h.pendingRoomRevocations, key)
		return false
	}
	return true
}

func (h *Hub) pruneExpiredRoomRevocations(now time.Time) int {
	h.pendingRoomRevocationsMu.Lock()
	defer h.pendingRoomRevocationsMu.Unlock()
	return h.pruneExpiredRoomRevocationsLocked(now)
}

func (h *Hub) pruneExpiredRoomRevocationsLocked(now time.Time) int {
	removed := 0
	for key, marker := range h.pendingRoomRevocations {
		if !marker.sticky && !now.Before(marker.expiresAt) {
			delete(h.pendingRoomRevocations, key)
			removed++
		}
	}
	return removed
}

type controlPayload struct {
	Data struct {
		Action    string `json:"action"`
		Reason    string `json:"reason"`
		Timestamp uint64 `json:"timestamp"`
		UserID    string `json:"user_id"`
	} `json:"data"`
	Signature string `json:"signature"`
}

func (h *Hub) handleControlMessage(appCtx context.Context) nats.MsgHandler {
	return func(msg *nats.Msg) {
		h.runNATSCallbackWithPanicRecovery(appCtx, msg, "control", func() {
			h.handleControlMessageCallback(appCtx, msg)
		})
	}
}

// signedByBackend checks the HMAC-SHA256 that the backend puts over the
// compact, key-sorted JSON of an event it sends over core NATS.
func (h *Hub) signedByBackend(ctx context.Context, data any, signature string) bool {
	if h.internalSecret == "" {
		h.Logger.WarnContext(ctx, "ws-hub: internalSecret empty, dropping control event")
		return false
	}

	dataBytes, err := hubJSONMarshalFunc(data)
	if err != nil {
		h.Logger.ErrorContext(ctx, "Failed to marshal control payload data for HMAC verification", "err", err)
		return false
	}

	hFunc := hmac.New(sha256.New, []byte(h.internalSecret))
	if _, err := hmacWriteFunc(hFunc, dataBytes); err != nil {
		h.Logger.ErrorContext(ctx, "Failed to write data to HMAC", "err", err)
		return false
	}

	signatureBytes, decodeErr := hex.DecodeString(signature)
	if decodeErr != nil || !hmac.Equal(signatureBytes, hFunc.Sum(nil)) {
		h.Logger.WarnContext(ctx, "Invalid internal NATS control signature — dropping event")
		return false
	}
	return true
}

func (h *Hub) handleControlMessageCallback(appCtx context.Context, msg *nats.Msg) {
	const natsCallbackTimeout = 30 * time.Second
	select {
	case <-appCtx.Done():
		return
	default:
	}

	msgCtx, cancel := context.WithTimeout(appCtx, natsCallbackTimeout)
	defer cancel()
	msgCtx = otel.GetTextMapPropagator().Extract(msgCtx, propagation.HeaderCarrier(msg.Header))
	_, span := otel.Tracer("hub").Start(msgCtx, "NATS.Subscribe.Control",
		trace.WithAttributes(
			semconv.MessagingSystemKey.String("nats"),
			semconv.MessagingOperationTypeKey.String("receive"),
			semconv.MessagingDestinationNameKey.String("ws_hub.control"),
		),
	)
	defer span.End()

	var payload controlPayload
	if err := hubJSONUnmarshalFunc(msg.Data, &payload); err != nil {
		h.Logger.WarnContext(msgCtx, "ws-hub: malformed NATS control message dropped",
			"subject", msg.Subject, "size", len(msg.Data), "err", err)
		return
	}

	if !h.signedByBackend(msgCtx, payload.Data, payload.Signature) {
		return
	}

	h.Logger.InfoContext(msgCtx, "Received valid NATS control event",
		"action", payload.Data.Action, "reason", payload.Data.Reason)

	if h.authClient != nil {
		h.authClient.Invalidate(payload.Data.UserID, "")
	}

	if payload.Data.Action == "disconnect" || payload.Data.Reason == "access_revoked" {
		reason := payload.Data.Reason
		if reason == "" || reason == "access_revoked" {
			reason = "Access Revoked"
		}
		//nolint:contextcheck
		h.DisconnectUser(payload.Data.UserID, 4401, reason)
		SessionsRevokedTotal.Inc()
	} else {
		h.Logger.WarnContext(msgCtx, "Unknown control action ignored", "action", payload.Data.Action)
	}
}

func (h *Hub) targetsForUserLocked(userID string) []*Client {
	if h.indexedClients == len(h.Clients) {
		set := h.clientsByUserID[userID]
		targets := make([]*Client, 0, len(set)+1)
		for client := range set {
			targets = append(targets, client)
		}
		if byID, ok := h.Clients[userID]; ok {
			if _, already := set[byID]; !already {
				targets = append(targets, byID)
			}
		}
		return targets
	}
	var targets []*Client
	for _, client := range h.Clients {
		if client.UserID == userID || client.ID == userID {
			targets = append(targets, client)
		}
	}
	return targets
}

func (h *Hub) targetsForJTILocked(jti string) []*Client {
	if h.indexedClients == len(h.Clients) {
		set := h.clientsByJTI[jti]
		targets := make([]*Client, 0, len(set))
		for client := range set {
			targets = append(targets, client)
		}
		return targets
	}
	var targets []*Client
	for _, client := range h.Clients {
		if client.SessionJTI == jti {
			targets = append(targets, client)
		}
	}
	return targets
}

func fenceClientsForDisconnect(targets []*Client, closeCode int, reason string) {
	for _, client := range targets {
		client.reserveControlFrameClose(closeCode, reason)
		client.sessionGate.Lock()
		client.sessionRevoked.Store(true)
		client.sessionGate.Unlock()
	}
}

// DisconnectUser finds active client(s) for the given userID under a read lock (Hub.mu.RLock),
// then writes a WebSocket close control frame (code 4401, reason) and triggers unregistration.
// Adheres strictly to the lock hierarchy: Hub.mu is released BEFORE transport teardown begins.
func (h *Hub) DisconnectUser(userID string, closeCode int, reason string) {
	if userID == "" {
		return
	}

	h.mu.RLock()
	targets := h.targetsForUserLocked(userID)
	h.mu.RUnlock()

	if len(targets) == 0 {
		h.Logger.DebugContext(context.Background(), "DisconnectUser: no active connections found")
		return
	}

	h.Logger.InfoContext(context.Background(), "Disconnecting active user sessions",
		"count", len(targets), "code", closeCode, "reason", reason)

	fenceClientsForDisconnect(targets, closeCode, reason)
	closeClientTransportsInParallelWithAfterDispatch(targets, closeCode, reason, func(client *Client) {
		client.closeTransportWithControlFrame(closeCode, reason)
	}, func() {
		cancelClientWork(targets)
	})
	for _, client := range targets {
		h.unregisterClient(client.ctx, client)
	}
}

// disconnectSessionContext disconnects all active clients matching jti
// after releasing Hub.mu so transport teardown never blocks hub locks.
func (h *Hub) disconnectSessionContext(ctx context.Context, jti string, closeCode int, reason string) {
	if h == nil || jti == "" {
		return
	}

	h.mu.RLock()
	targets := h.targetsForJTILocked(jti)
	h.mu.RUnlock()

	if len(targets) == 0 {
		return
	}

	// Do not log JTI values: they are bearer-session correlators.
	if h.Logger != nil {
		h.Logger.InfoContext(ctx, "Disconnecting revoked WebSocket sessions",
			"count", len(targets), "code", closeCode, "reason", reason)
	}
	// Reserve the event close before publishing revocation to concurrent pumps.
	// Close each action gate before transport teardown can block on a write mutex.
	fenceClientsForDisconnect(targets, closeCode, reason)
	closeClientTransportsInParallelWithAfterDispatch(targets, closeCode, reason, func(client *Client) {
		client.closeTransportWithControlFrame(closeCode, reason)
	}, func() {
		cancelClientWork(targets)
	})
	for _, client := range targets {
		h.unregisterClient(ctx, client)
	}
}

// StartLimiterCleanup launches a background goroutine that periodically
// removes orphaned rate.Limiter entries from msgLimiters.
func (h *Hub) StartLimiterCleanup(ctx context.Context) {
	cleanupCtx, cancel := context.WithCancel(ctx)
	h.lifecycleMu.Lock()
	if h.stopped.Load() {
		h.lifecycleMu.Unlock()
		cancel()
		return
	}
	if h.limiterCancel != nil {
		h.limiterCancel()
	}
	h.limiterCancel = cancel
	// Add under lifecycleMu so Stop cannot begin Wait until all admitted
	// cleanup workers have reserved their completion count.
	h.limiterCleanupWG.Add(1)
	h.lifecycleMu.Unlock()

	StartTrackedGoroutine(func() {
		defer h.limiterCleanupWG.Done()
		defer func() {
			if r := recover(); r != nil {
				h.Logger.ErrorContext(cleanupCtx, "CRITICAL: Panic in LimiterCleanup goroutine avoided ws-hub crash", "panic", r)
			}
		}()
		interval := h.limiterCleanupInterval
		if interval == 0 {
			interval = 5 * time.Minute
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		revocationTicker := time.NewTicker(min(interval, pendingRoomRevocationCleanupInterval))
		defer revocationTicker.Stop()
		for {
			select {
			case <-cleanupCtx.Done():
				return
			case <-revocationTicker.C:
				h.pruneExpiredRoomRevocations(time.Now())
			case <-ticker.C:
				h.mu.RLock()
				active := make(map[string]struct{}, len(h.Clients))
				for id := range h.Clients {
					active[id] = struct{}{}
				}
				h.mu.RUnlock()

				var removed int
				h.msgLimiters.Range(func(key, _ any) bool {
					if _, ok := active[key.(string)]; !ok {
						h.msgLimiters.Delete(key)
						removed++
					}
					return true
				})
				if removed > 0 {
					h.Logger.InfoContext(cleanupCtx, "Cleaned up orphaned msgLimiters",
						"removed", removed)
				}
			}
		}
	})
}

// MarkStopping marks the hub as shutting down synchronously so readiness and
// WebSocket admission fail closed before asynchronous Stop work begins.
func (h *Hub) MarkStopping() {
	h.stopped.Store(true)
}

// Stop drains all NATS subscriptions (flushing in-flight messages).
func (h *Hub) Stop() {
	//nolint:contextcheck // Stop is a context-free lifecycle API; its shutdown cannot be canceled by callers.
	h.stop(context.Background())
}

func (h *Hub) stop(ctx context.Context) {
	h.stopOnce.Do(func() {
		h.lifecycleMu.Lock()
		h.stopped.Store(true)
		if h.ctxCancel != nil {
			h.ctxCancel()
		}
		if h.limiterCancel != nil {
			h.limiterCancel()
			h.limiterCancel = nil
		}
		if h.sessionRevocationCancel != nil {
			h.sessionRevocationCancel()
			h.sessionRevocationCancel = nil
		}
		for id, cancel := range h.admissionWatchCancels {
			cancel()
			delete(h.admissionWatchCancels, id)
		}
		h.lifecycleMu.Unlock()
		h.limiterCleanupWG.Wait()
		h.admissionWatchWG.Wait()
		h.runWG.Wait()
		h.clientEvictionWG.Wait()
		h.closeActiveClients(ctx)
		h.clientPumpWG.Wait()
		// Stop closed replay admission under lifecycleMu before waiting. No
		// client pump can still be preparing a replay worker after this point.
		h.replayWG.Wait()
		// A stopped Hub must not leave a Pub/Sub consumer behind. The listener's
		// WaitGroup entry is registered while lifecycleMu is held, before Stop
		// can set stopped and begin this join.
		h.sessionRevocationWG.Wait()
		h.presence.close(ctx)
		h.subsMu.Lock()
		subs := append([]*nats.Subscription(nil), h.subs...)
		h.subsMu.Unlock()
		h.drainSubscriptions(ctx, subs)
		if h.UpgradeLimiter != nil {
			h.UpgradeLimiter.Stop()
		}
		h.jwksMu.Lock()
		h.closeJWKSCacheLocked(ctx)
		h.jwksMu.Unlock()
	})
}

func (h *Hub) drainSubscriptions(ctx context.Context, subs []*nats.Subscription) {
	drainCtx, cancel := context.WithTimeout(ctx, natsDrainTimeout)
	defer cancel()
	closedChans := make([]<-chan nats.SubStatus, 0, len(subs))
	for _, sub := range subs {
		if sub == nil {
			continue
		}
		closed := sub.StatusChanged(nats.SubscriptionClosed)
		if err := sub.Drain(); err != nil {
			h.Logger.WarnContext(ctx, "NATS subscription drain error", "err", err)
			continue
		}
		closedChans = append(closedChans, closed)
	}
	// nats.go counts a message as pending until its callback has returned and
	// closes a draining subscription only then, so this also waits for the
	// callbacks that are running.
	if !h.waitForSubscriptionsClosed(drainCtx, closedChans) {
		h.Logger.WarnContext(ctx, "NATS subscription drain timed out", "timeout", natsDrainTimeout)
	}
}

func (h *Hub) waitForSubscriptionsClosed(ctx context.Context, closedChans []<-chan nats.SubStatus) bool {
	for _, closed := range closedChans {
		select {
		case <-closed:
		case <-ctx.Done():
			return false
		}
	}
	return true
}

func (h *Hub) closeActiveClients(ctx context.Context) {
	h.mu.RLock()
	clients := make([]*Client, 0, len(h.Clients))
	for _, client := range h.Clients {
		clients = append(clients, client)
	}
	h.mu.RUnlock()
	closeClientTransportsInParallelWithAfterDispatch(clients, 1001, "server shutting down", func(client *Client) {
		client.closeTransportWithControlFrame(1001, "server shutting down")
	}, func() {
		cancelClientWork(clients)
	})
	for _, client := range clients {
		h.handleUnregister(ctx, client)
	}
}

func cancelClientWork(clients []*Client) {
	for _, client := range clients {
		client.cancelConnection()
		client.cancelAllRoomReplays()
	}
}

const maxParallelClientCloses = 16

// closeClientTransportsInParallel bounds helper goroutines while preventing one
// socket holding writeMu from serializing the rest of a teardown fanout.
func closeClientTransportsInParallel(clients []*Client, closeClient func(*Client)) {
	closeClientTransportsInParallelCore(clients, 0, "", closeClient, false, nil)
}

// closeClientTransportsInParallelWithAfterDispatch reserves each control close
// before starting bounded workers. It runs afterDispatch after all work is
// queued, but before joining workers, so cancellation cannot let a WritePump's
// deferred plain close consume the requested control-frame close.
func closeClientTransportsInParallelWithAfterDispatch(
	clients []*Client,
	closeCode int,
	reason string,
	closeClient func(*Client),
	afterDispatch func(),
) {
	closeClientTransportsInParallelCore(clients, closeCode, reason, closeClient, true, afterDispatch)
}

func closeClientTransportsInParallelCore(
	clients []*Client,
	closeCode int,
	reason string,
	closeClient func(*Client),
	reserveControlFrame bool,
	afterDispatch func(),
) {
	if reserveControlFrame {
		for _, client := range clients {
			client.reserveControlFrameClose(closeCode, reason)
		}
	}

	workerCount := min(len(clients), maxParallelClientCloses)
	if workerCount == 0 {
		if afterDispatch != nil {
			afterDispatch()
		}
		return
	}

	// Buffer the bounded fanout so a set of writeMu-blocked workers cannot
	// prevent cancellation from running after the close requests are queued.
	jobs := make(chan *Client, len(clients))
	var workers sync.WaitGroup
	for worker := 0; worker < workerCount; worker++ {
		workers.Add(1)
		startTrackedGoroutine(func() {
			for client := range jobs {
				closeClient(client)
			}
		}, workers.Done)
	}
	for _, client := range clients {
		jobs <- client
	}
	close(jobs)
	if afterDispatch != nil {
		afterDispatch()
	}
	workers.Wait()
}

// HasJWKSCache reports whether the JWKS cache has been initialised.
// Used by the readiness health endpoint to detect degraded state.
func (h *Hub) HasJWKSCache() bool {
	h.jwksMu.Lock()
	defer h.jwksMu.Unlock()
	return h.jwksCache != nil
}

// authorizeRoomJoinStatus performs external authorization without holding the
// keyed membership mutex and reports whether a refusal only means the
// authorization backend could not answer. That refusal must not leave an
// eligible member silently outside the room, so the caller asks the client to
// reconnect and join again.
func (h *Hub) authorizeRoomJoinStatus(ctx context.Context, userID, room string, pending bool) (allowed, refreshed, unavailable bool) {
	if pending {
		refresher, ok := h.authClient.(RoomAuthorizationRefresher)
		if !ok {
			return false, false, false
		}
		allowed, err := refresher.RefreshRoomAuthorization(ctx, userID, room)
		return allowed && err == nil, err == nil, err != nil
	}
	if h.authClient == nil {
		if h.Logger != nil {
			h.Logger.WarnContext(ctx, "AuthorizeRoomJoin: no auth client configured, denying",
				"user", userID, "room", room)
		}
		return false, false, false
	}
	if checker, ok := h.authClient.(RoomJoinStatusClient); ok {
		allowed, unavailable = checker.CheckRoomJoin(ctx, userID, room)
		return allowed, false, unavailable
	}
	return h.authClient.CanJoinRoom(ctx, userID, room), false, false
}
