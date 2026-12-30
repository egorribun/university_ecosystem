package hub

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	goredis "github.com/redis/go-redis/v9"
	"github.com/redis/go-redis/v9/maintnotifications"
)

const (
	// sessionRevocationsChannel is the backend's canonical durable-store event.
	// The backend writes revoked:jti before publishing this message.
	sessionRevocationsChannel = "session:revocations"
	// Confirmed revoked sessions use the same close contract regardless of delivery path.
	sessionRevocationCloseCode   = 4401
	sessionRevocationCloseReason = "Session revoked"
	// sessionActionRevocationTimeout bounds the security-store lookup before an
	// already-upgraded socket may dispatch a user action. A timeout rejects the
	// action rather than allowing a stale session through.
	sessionActionRevocationTimeout = 250 * time.Millisecond
	// Successful delivery checks are shared for at most one second per client,
	// bounding Redis traffic independently of broadcast/replay volume. A missed
	// notice can therefore leave at most this bounded authorization window.
	sessionDeliveryRecheckInterval = time.Second
	// defaultSessionRevocationSubscribeTimeout bounds the whole listener start,
	// up to Redis confirming the SUBSCRIBE. Once the Pub/Sub object exists, Stop
	// also owns an explicit close function so an unconfirmed Receive cannot
	// outlive it.
	defaultSessionRevocationSubscribeTimeout = 5 * time.Second
)

var (
	errSessionInactive = errors.New("session is inactive")
	errSessionRevoked  = errors.New("ticket session is revoked")
	// Idle sockets rely on fail-closed Redis Pub/Sub revocation and use
	// a low-frequency jittered safety reconciliation ticker (30-35s) instead of a
	// synchronized 1-second Redis EXISTS poll per socket.
	sessionIdleRecheckBaseInterval = 30 * time.Second
	sessionIdleRecheckJitterMax    = 5 * time.Second
	idleRecheckJitterState         atomic.Uint64
)

func nextIdleSessionRecheckInterval() time.Duration {
	if sessionIdleRecheckJitterMax <= 0 {
		return sessionIdleRecheckBaseInterval
	}
	z := idleRecheckJitterState.Add(0x9e3779b97f4a7c15)
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	z = z ^ (z >> 31)
	const mantissaBits = 53
	const mantissaScale = float64(uint64(1) << mantissaBits)
	fraction := float64(z>>(64-mantissaBits)) / mantissaScale
	return sessionIdleRecheckBaseInterval + time.Duration(fraction*float64(sessionIdleRecheckJitterMax))
}

// authorizeSession requires sessionGate to be held by the caller through the
// authorized action/write. Inbound actions always refresh; outbound traffic
// shares only successful, short-lived verdicts. Lookup errors are never cached.
func (c *Client) authorizeSession(ctx context.Context, now time.Time, allowCached bool) (err error) {
	c.sessionCheckMu.Lock()
	// The caller's timestamp may predate contention on sessionCheckMu. Never
	// authorize against that stale instant; retain only a later supplied clock.
	if current := time.Now(); current.After(now) {
		now = current
	}
	defer func() {
		if err != nil {
			// Invalidate before releasing the shared check lock. A concurrent
			// pump must not revive authority while Disconnect is still pending.
			c.sessionRevoked.Store(true)
			c.sessionCheckedUntil = time.Time{}
		}
		c.sessionCheckMu.Unlock()
	}()
	if ctx.Err() != nil || c.sessionRevoked.Load() || c.SessionJTI == "" || !now.Before(c.SessionExpiresAt) || c.Hub == nil || c.Hub.sessionRevocationCheck == nil {
		return errSessionInactive
	}
	if allowCached && now.Before(c.sessionCheckedUntil) {
		return nil
	}
	checkCtx, cancel := context.WithTimeout(ctx, sessionActionRevocationTimeout)
	defer cancel()
	if err := c.checkDurableSessionRevocation(checkCtx); err != nil {
		return errSessionInactive
	}
	if checkCtx.Err() != nil || c.sessionRevoked.Load() || !time.Now().Before(c.SessionExpiresAt) {
		return errSessionInactive
	}
	// Anchor the bound before the lookup, so slow Redis does not extend it.
	c.sessionCheckedUntil = now.Add(sessionDeliveryRecheckInterval)
	return nil
}

func (c *Client) checkDurableSessionRevocation(ctx context.Context) error {
	err := c.Hub.sessionRevocationCheck(ctx, c.SessionJTI)
	if errors.Is(err, errSessionRevoked) {
		// Reserve before sessionRevoked becomes visible to concurrent pumps.
		c.reserveControlFrameClose(sessionRevocationCloseCode, sessionRevocationCloseReason)
	}
	return err
}

var closeSessionRevocationPubSubFunc = func(pubsub *goredis.PubSub) error {
	return pubsub.Close()
}

// sessionRevocationSubscriber is an isolated client for the long-lived
// listener. The durable action-check client must remain available when a
// listener bootstrap stalls. go-redis can block in connection initialization
// when its read timeout is disabled, so the dialer retains each raw socket for
// lifecycle cancellation before a *PubSub object has been returned.
type sessionRevocationSubscriber struct {
	client *goredis.Client

	mu          sync.Mutex
	connections map[net.Conn]struct{}
	closed      bool
	closeOnce   sync.Once
	closeErr    error
}

// These narrow lifecycle seams keep the listener's failure paths deterministic
// in unit tests while retaining the concrete production implementations.
var closeSessionRevocationSubscriberFunc = func(subscriber *sessionRevocationSubscriber) error {
	return subscriber.close()
}

var registerSessionRevocationBootstrapFunc = func(
	h *Hub,
	lifecycleCtx context.Context,
	cancel context.CancelFunc,
	closeSubscriber func(context.Context),
) (uint64, context.CancelFunc, error) {
	return h.registerSessionRevocationBootstrap(lifecycleCtx, cancel, closeSubscriber)
}

func newSessionRevocationSubscriber(source *goredis.Client) *sessionRevocationSubscriber {
	options := *source.Options()
	// The listener has one responsibility: receive the canonical revocation
	// channel. It must not inherit the action client's cache or maintenance
	// notification manager, which would add unrelated background work and can
	// share push-handler state with the source client.
	options.ClientSideCache = nil
	options.ClientSideCacheConfig = nil
	options.PushNotificationProcessor = nil
	options.MaintNotificationsConfig = &maintnotifications.Config{
		Mode: maintnotifications.ModeDisabled,
	}
	dial := options.Dialer
	if dial == nil {
		dial = goredis.NewDialer(&options)
	}
	subscriber := &sessionRevocationSubscriber{
		connections: make(map[net.Conn]struct{}),
	}
	options.Dialer = func(ctx context.Context, network, address string) (net.Conn, error) {
		connection, err := dial(ctx, network, address)
		if err != nil {
			return nil, err
		}
		tracked := &sessionRevocationConn{Conn: connection, subscriber: subscriber}
		if !subscriber.trackConnection(tracked) {
			return nil, errors.Join(net.ErrClosed, tracked.Close())
		}
		// Preserve direct socket inspection for TCP/Unix without exposing the
		// encrypted socket underneath TLS as an unbuffered transport.
		if socket, ok := connection.(syscall.Conn); ok {
			return &sessionRevocationSocketConn{sessionRevocationConn: tracked, Conn: socket}, nil
		}
		return tracked, nil
	}
	subscriber.client = goredis.NewClient(&options)
	return subscriber
}

// sessionRevocationConn releases the shutdown registry reference when go-redis
// closes a failed/replaced connection. Keep it registered until Close returns so
// concurrent Stop can still interrupt an in-progress close. A close error is
// preserved; removing the reference does not claim that the provider succeeded.
type sessionRevocationConn struct {
	net.Conn
	subscriber *sessionRevocationSubscriber
}

func (c *sessionRevocationConn) Close() error {
	err := c.Conn.Close()
	c.subscriber.mu.Lock()
	delete(c.subscriber.connections, c)
	c.subscriber.mu.Unlock()
	return err
}

// NetConn preserves go-redis's bounded transport inspection path.
func (c *sessionRevocationConn) NetConn() net.Conn {
	return c.Conn
}

type sessionRevocationSocketConn struct {
	*sessionRevocationConn
	syscall.Conn
}

func (s *sessionRevocationSubscriber) trackConnection(connection net.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	s.connections[connection] = struct{}{}
	return true
}

func (s *sessionRevocationSubscriber) close() error {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		connections := make([]net.Conn, 0, len(s.connections))
		for connection := range s.connections {
			connections = append(connections, connection)
		}
		clear(s.connections)
		s.mu.Unlock()

		// Close raw connections before the client pools. A connection still in
		// go-redis initConn has not reached the Pub/Sub pool's active map yet.
		var closeErr error
		for _, connection := range connections {
			closeErr = errors.Join(closeErr, connection.Close())
		}
		s.closeErr = errors.Join(closeErr, s.client.Close())
	})
	return s.closeErr
}

func (h *Hub) validateSessionRevocationStart() error {
	switch {
	case h == nil:
		return fmt.Errorf("cannot start session revocation listener on nil hub")
	case h.revocationRedisClient == nil:
		return fmt.Errorf("revocation Redis is required for session listener")
	case h.stopped.Load():
		return fmt.Errorf("cannot start session revocation listener after hub shutdown")
	default:
		return nil
	}
}

func sessionRevocationStartupTimeout(timeout time.Duration) time.Duration {
	if timeout <= 0 {
		return defaultSessionRevocationSubscribeTimeout
	}
	return timeout
}

func cancelSessionRevocationBootstrap(previousCancel context.CancelFunc) {
	if previousCancel != nil {
		previousCancel()
	}
}

func (h *Hub) registerSessionRevocationBootstrap(
	lifecycleCtx context.Context,
	cancel context.CancelFunc,
	closeSubscriber func(context.Context),
) (uint64, context.CancelFunc, error) {
	h.lifecycleMu.Lock()
	defer h.lifecycleMu.Unlock()
	if h.stopped.Load() {
		return 0, nil, fmt.Errorf("cannot start session revocation listener after hub shutdown")
	}
	h.sessionRevocationGeneration++
	generation := h.sessionRevocationGeneration
	previousCancel := h.sessionRevocationCancel
	// Add while lifecycleMu is held before even attempting the network
	// subscription. Stop sets stopped under the same mutex, so it can cancel and
	// join a listener that is stalled before Redis sends its acknowledgement.
	h.sessionRevocationWG.Add(1)
	h.sessionRevocationCancel = func() { //nolint:contextcheck // context.CancelFunc has a fixed func() signature; cleanup owns its lifecycle context.
		cancel()
		closeSubscriber(lifecycleCtx)
	}
	return generation, previousCancel, nil
}

// sessionRevocationBootstrapErrorLocked requires lifecycleMu.
func (h *Hub) sessionRevocationBootstrapErrorLocked(
	generation uint64,
	startupErr error,
	listenerCtx context.Context,
) error {
	if !h.stopped.Load() &&
		h.sessionRevocationGeneration == generation &&
		startupErr == nil &&
		listenerCtx.Err() == nil {
		return nil
	}
	if h.stopped.Load() {
		return fmt.Errorf("cannot start session revocation listener after hub shutdown")
	}
	if startupErr != nil {
		return fmt.Errorf("subscribe to session revocations: %w", startupErr)
	}
	return fmt.Errorf("session revocation listener startup was cancelled")
}

// installSessionRevocationStop validates the bootstrap and publishes the
// concrete subscription closer in one lifecycleMu critical section. A newer
// Start or Stop may win at any point before it; a superseded startup must not
// replace its successor's shutdown callback.
func (h *Hub) installSessionRevocationStop(
	generation uint64,
	startupErr error,
	listenerCtx context.Context,
	stop context.CancelFunc,
) error {
	h.lifecycleMu.Lock()
	defer h.lifecycleMu.Unlock()
	if err := h.sessionRevocationBootstrapErrorLocked(generation, startupErr, listenerCtx); err != nil {
		return err
	}
	h.sessionRevocationCancel = stop
	return nil
}

// StartSessionRevocationListener consumes canonical session revocation events
// from the dedicated noeviction Redis. It waits for the subscription
// acknowledgement before returning so bootstrap cannot silently start without
// the live-disconnect path. Per-action tombstone checks remain mandatory: Redis
// Pub/Sub is at-most-once and a missed notification must never authorize work.
func (h *Hub) StartSessionRevocationListener(ctx context.Context) error {
	if err := h.validateSessionRevocationStart(); err != nil {
		return err
	}

	listenerCtx, cancel := context.WithCancel(ctx)
	subscriber := newSessionRevocationSubscriber(h.revocationRedisClient)
	closeSubscriber := func(logCtx context.Context) {
		if closeErr := closeSessionRevocationSubscriberFunc(subscriber); closeErr != nil && h.Logger != nil {
			h.Logger.WarnContext(logCtx, "Failed to close session revocation subscriber", "err", closeErr)
		}
	}
	generation, previousCancel, err := registerSessionRevocationBootstrapFunc(h, listenerCtx, cancel, closeSubscriber)
	if err != nil {
		cancel()
		return err
	}
	cancelSessionRevocationBootstrap(previousCancel)

	startupTimeout := sessionRevocationStartupTimeout(h.sessionRevocationSubscribeTimeout)
	// Client.Subscribe can block in go-redis connection initialization before
	// returning a PubSub handle. context.AfterFunc closes the captured raw socket
	// on timeout/cancellation, making the bound enforceable even when the source
	// client deliberately has ReadTimeout disabled for idle Pub/Sub. The abort
	// stays armed until Redis confirms the subscription: the read for that
	// confirmation has no deadline of its own.
	startupCtx, startupCancel := context.WithTimeout(listenerCtx, startupTimeout)
	defer startupCancel()
	stopStartupAbort := context.AfterFunc(startupCtx, func() { //nolint:contextcheck // context.AfterFunc requires a fixed func() callback; startupCtx is the authoritative lifecycle context.
		closeSubscriber(startupCtx)
	})
	defer stopStartupAbort()
	pubsub := subscriber.client.Subscribe(startupCtx, sessionRevocationsChannel)
	startupErr := startupCtx.Err()

	var closeOnce sync.Once
	closePubSub := func(logCtx context.Context) {
		closeOnce.Do(func() {
			if closeErr := closeSessionRevocationPubSubFunc(pubsub); closeErr != nil && h.Logger != nil {
				h.Logger.WarnContext(logCtx, "Failed to close session revocation subscription", "err", closeErr)
			}
		})
	}
	finish := func() {
		cancel()
		closeSubscriber(listenerCtx)
		closePubSub(listenerCtx)
		h.lifecycleMu.Lock()
		if h.sessionRevocationGeneration == generation {
			h.sessionRevocationCancel = nil
		}
		h.lifecycleMu.Unlock()
		h.sessionRevocationWG.Done()
	}

	// Replace the provisional bootstrap stop function with a concrete Pub/Sub
	// close. PubSub.Receive only observes a context deadline captured when it
	// starts; closing the socket is therefore required to wake an already-blocked
	// read.
	stopSubscription := func() { //nolint:contextcheck // context.CancelFunc has a fixed func() signature; cleanup owns its lifecycle context.
		cancel()
		closeSubscriber(listenerCtx)
		closePubSub(listenerCtx)
	}
	if startupFailure := h.installSessionRevocationStop(generation, startupErr, listenerCtx, stopSubscription); startupFailure != nil {
		h.reportSessionRevocationStartLimit(listenerCtx, startupCtx, startupTimeout)
		finish()
		return startupFailure
	}

	_, receiveErr := pubsub.Receive(listenerCtx)
	// false: the limit or a cancellation has already begun to close the
	// subscriber, so even a confirmation that raced it cannot be trusted.
	if !stopStartupAbort() {
		receiveErr = errors.Join(startupCtx.Err(), receiveErr)
	}
	if receiveErr != nil {
		h.reportSessionRevocationStartLimit(listenerCtx, startupCtx, startupTimeout)
		finish()
		return fmt.Errorf("subscribe to session revocations: %w", receiveErr)
	}

	startTrackedGoroutine(func() {
		h.consumeSessionRevocations(listenerCtx, pubsub)
	}, finish)
	return nil
}

// reportSessionRevocationStartLimit tells an operator why the start gave up.
func (h *Hub) reportSessionRevocationStartLimit(ctx, startupCtx context.Context, limit time.Duration) {
	if h.Logger == nil || !errors.Is(startupCtx.Err(), context.DeadlineExceeded) {
		return
	}
	h.Logger.ErrorContext(ctx, "Redis did not confirm the session revocation subscription in time; ws-hub does not start without revocation",
		"event", "session_revocation_subscribe_timeout", "limit", limit.String())
}

func (h *Hub) consumeSessionRevocations(ctx context.Context, pubsub *goredis.PubSub) {
	h.consumeSessionRevocationMessages(ctx, pubsub.Channel())
}

func (h *Hub) consumeSessionRevocationMessages(ctx context.Context, messages <-chan *goredis.Message) {
	for {
		select {
		case <-ctx.Done():
			return
		case message, ok := <-messages:
			if !ok {
				if h.Logger != nil && ctx.Err() == nil {
					h.Logger.ErrorContext(ctx, "Session revocation listener stopped; disconnecting active sessions",
						"event", "session_revocation_listener_stopped")
				}
				if ctx.Err() == nil {
					h.disconnectSessionsAfterSubscriptionLoss()
				}
				return
			}
			if message == nil || !isValidSessionRevocationJTI(message.Payload) {
				if h.Logger != nil {
					h.Logger.WarnContext(ctx, "Ignored malformed session revocation event",
						"event", "session_revocation_event_invalid")
				}
				continue
			}
			h.disconnectSessionContext(ctx, message.Payload, sessionRevocationCloseCode, sessionRevocationCloseReason)
		}
	}
}

func isValidSessionRevocationJTI(jti string) bool {
	// Redis keys and Pub/Sub payloads are byte-addressed. uuid.Validate accepts
	// multiple parseable spellings, but a non-canonical spelling would not match
	// the canonical lower-case producer when a session is revoked.
	parsed, err := uuid.Parse(jti)
	return err == nil && parsed.String() == jti
}

// Snapshot under Hub.mu, then release it before taking any client session gate.
func (h *Hub) disconnectSessionsAfterSubscriptionLoss() {
	h.mu.RLock()
	clients := make([]*Client, 0, len(h.Clients))
	for _, client := range h.Clients {
		clients = append(clients, client)
	}
	h.mu.RUnlock()
	// One stalled socket must not hold up the revocation of the others.
	disconnectClients(clients, websocket.ClosePolicyViolation, "Session verification unavailable")
	for _, client := range clients {
		h.unregisterClient(client.ctx, client)
	}
}
