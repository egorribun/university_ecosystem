package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	"golang.org/x/time/rate"
)

// ClientIdentity carries optional tenant context for a connected session.
type ClientIdentity struct {
	TenantID string
}

// Client represents a connected user session.
type Client struct {
	ID     string
	UserID string
	// SessionJTI is immutable ticket identity retained for the connection's
	// full lifetime. It lets a canonical session-revocation event target one
	// browser session without disconnecting the user's other devices.
	SessionJTI string
	// SessionExpiresAt is the immutable cutoff from the authenticated OTT.
	SessionExpiresAt time.Time
	Identity         *ClientIdentity
	Conn             Session
	Rooms            map[string]bool
	Send             chan []byte
	Hub              *Hub
	mu               sync.Mutex
	// sessionGate serializes a revocation with an in-flight authorized action.
	// It is never acquired while Hub.mu is held: disconnectSessionContext
	// snapshots clients first, releases Hub.mu, and only then calls
	// fenceClientsForDisconnect.
	sessionGate sync.RWMutex
	// evictionScheduled ensures asynchronous eviction runs at most once per client.
	evictionScheduled     atomic.Bool
	sessionRevoked        atomic.Bool
	sessionCheckMu        sync.Mutex
	sessionCheckedUntil   time.Time
	writeMu               sync.Mutex
	transportCloseStateMu sync.Mutex
	transportCloseStarted bool
	// A deferred plain close must fulfill this request so read cleanup can close
	// a client even if shutdown already removed it from the Hub snapshot.
	controlCloseRequested bool
	controlCloseCode      int
	controlCloseReason    string
	transportCloseOnce    sync.Once
	replayMu              sync.Mutex
	replays               map[string]*roomReplayState
	replayJoinLimiter     *rate.Limiter
	closeOnce             sync.Once
	// registrationWG bridges Run-loop admission and synchronous shutdown fallback.
	// registrationStarted is one-shot; registrationAdmitted tracks gauge ownership.
	registrationWG       sync.WaitGroup
	registrationStarted  atomic.Bool
	registrationAdmitted atomic.Bool
	// hubIndexed records whether this client is present in Hub's secondary
	// clientsByUserID and clientsByJTI maps (guarded exclusively by Hub.mu).
	hubIndexed    bool
	indexedUserID string
	indexedJTI    string
	// ctx / cancel are tied to this connection's lifetime.
	ctx    context.Context
	cancel context.CancelFunc
}

type chEntry struct {
	closed bool
}

type roomReplayState struct {
	ctx                      context.Context
	cancel                   context.CancelFunc
	buffered                 map[uint64][]byte
	bufferedBytes            int
	cancellationMu           sync.Mutex
	workerCancel             context.CancelFunc
	workerCancellationSerial uint64
}

// cancelReplay cancels the prepared replay state and any worker context derived from its caller.
func (state *roomReplayState) cancelReplay() {
	if state.cancel != nil {
		state.cancel()
	}
	state.cancellationMu.Lock()
	workerCancel := state.workerCancel
	state.workerCancel = nil
	state.workerCancellationSerial++
	state.cancellationMu.Unlock()
	if workerCancel != nil {
		workerCancel()
	}
}

// registerWorkerCancellation links replacement cancellation to the caller-derived worker context.
// The mutex closes cancellation between the state check and callback registration.
func (state *roomReplayState) registerWorkerCancellation(cancel context.CancelFunc) func() {
	state.cancellationMu.Lock()
	if state.ctx.Err() != nil {
		state.cancellationMu.Unlock()
		cancel()
		return func() {}
	}
	state.workerCancellationSerial++
	serial := state.workerCancellationSerial
	state.workerCancel = cancel
	state.cancellationMu.Unlock()
	return func() {
		state.cancellationMu.Lock()
		if state.workerCancellationSerial == serial {
			state.workerCancel = nil
		}
		state.cancellationMu.Unlock()
	}
}

type roomEnqueueResult uint8

const (
	roomEnqueueDelivered roomEnqueueResult = iota
	roomEnqueueBuffered
	roomEnqueueBackpressured
	roomEnqueueReplayFatal
)

// writePumpPingInterval is a variable so the heartbeat branch can be exercised
// deterministically without making a test wait for the production 30-second
// interval. Production keeps the 30-second heartbeat contract.
var writePumpPingInterval = 30 * time.Second

var errConnectionClosed = errors.New("connection is closed")

var (
	chMutexes                = make(map[chan []byte]*chEntry)
	chMu                     sync.RWMutex
	safeSendAfterLockHook    = func(chan []byte, *chEntry) {}
	beforeAdmissionWaitHook  = func(*Client) {}
	unsubscribePullFunc      = func(sub *nats.Subscription) error { return sub.Unsubscribe() }
	ackOfflineMessageFunc    = func(msg *nats.Msg) error { return msg.Ack() }
	nakOfflineMessageFunc    = func(msg *nats.Msg, delay time.Duration) error { return msg.NakWithDelay(delay) }
	termOfflineMessageFunc   = func(msg *nats.Msg) error { return msg.Term() }
	newReplayJoinLimiterFunc = func() *rate.Limiter {
		return rate.NewLimiter(rate.Every(time.Second), 2)
	}
	fetchPullMessagesFunc = func(sub *nats.Subscription, batch int, opts ...nats.PullOpt) ([]*nats.Msg, error) {
		return sub.Fetch(batch, opts...)
	}
)

const (
	offlineReplayBatchSize  = 100
	offlineReplayFetchWait  = time.Second
	offlineReplayRetryDelay = 5 * time.Second
	offlineReplaySendTries  = 4
	offlineReplaySendDelay  = 25 * time.Millisecond
	replayLiveBufferLimit   = 256
	replayLiveBufferBytes   = 4 * 1024 * 1024
)

// safeSend writes data to ch in a concurrency-safe manner without panicking if closed.
func safeSend(ch chan []byte, data []byte) (sent bool) {
	if ch == nil {
		return false
	}

	chMu.RLock()
	entry, ok := chMutexes[ch]
	if ok {
		defer func() {
			panicValue := recover()
			chMu.RUnlock()
			if panicValue != nil {
				sent = false
				chMu.Lock()
				if chMutexes[ch] == entry {
					delete(chMutexes, ch)
				}
				chMu.Unlock()
			}
		}()
		if entry.closed {
			return false
		}
		select {
		case ch <- data:
			return true
		default:
			return false
		}
	}
	chMu.RUnlock()

	// Register the channel under the exclusive lock only on its first send.
	// Re-check after acquiring it because another sender may have won the race.
	chMu.Lock()
	entry, ok = chMutexes[ch]
	if !ok {
		entry = &chEntry{}
		chMutexes[ch] = entry
	}
	defer func() {
		if recover() != nil {
			sent = false
			delete(chMutexes, ch)
		}
		chMu.Unlock()
	}()
	safeSendAfterLockHook(ch, entry)
	if entry.closed {
		return false
	}

	select {
	case ch <- data:
		return true
	default:
		return false
	}
}

// safeClose closes a channel in a data-race-free manner and cleans up channel map entry.
func safeClose(ch chan []byte) {
	if ch == nil {
		return
	}
	chMu.Lock()
	defer chMu.Unlock()

	entry, ok := chMutexes[ch]
	if ok && entry.closed {
		return
	}
	if ok {
		entry.closed = true
	}

	func() {
		defer func() {
			_ = recover() //nolint:errcheck // recover() returns interface{}; blank discard is the canonical pattern.
		}()
		close(ch)
	}()
	delete(chMutexes, ch)
}

func isNormalCloseError(err error) bool {
	if err == nil {
		return true
	}
	if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
		return true
	}
	if websocket.IsCloseError(err,
		websocket.CloseNormalClosure,
		websocket.CloseGoingAway,
		websocket.CloseNoStatusReceived,
		websocket.CloseAbnormalClosure) {
		return true
	}
	return false
}

func (c *Client) cleanupReadPump() {
	c.cancelConnection()
	c.cancelAllRoomReplays()
	if c.Hub != nil {
		c.Hub.msgLimiters.Delete(c.ID)
		c.Hub.unregisterClient(c.ctx, c)
	}
	c.closeTransport("Failed to close session connection")
}

func (c *Client) log() *slog.Logger {
	if c == nil {
		return nil
	}
	return c.Hub.log()
}

func (c *Client) setupConnection() {
	if c.Conn == nil {
		return
	}
	c.Conn.SetReadLimit(64 * 1024)
	if err := c.Conn.SetReadDeadline(time.Now().Add(60 * time.Second)); err != nil {
		if logger := c.log(); logger != nil {
			logger.ErrorContext(c.ctx, "Failed to set read deadline", "err", err)
		}
	}
	c.Conn.SetPongHandler(func(string) error {
		if err := c.Conn.SetReadDeadline(time.Now().Add(60 * time.Second)); err != nil {
			if logger := c.log(); logger != nil {
				logger.ErrorContext(c.ctx, "Failed to update read deadline in pong handler", "err", err)
			}
		}
		return nil
	})
}

func (c *Client) processNextMessage(ctx context.Context) bool {
	_, data, err := c.Conn.ReadMessage()
	if err != nil {
		if logger := c.log(); logger != nil {
			if isNormalCloseError(err) {
				logger.DebugContext(ctx, "Session closed normally", "client_id", c.ID)
			} else {
				logger.WarnContext(ctx, "Session read error",
					"client_id", c.ID,
					"error_type", fmt.Sprintf("%T", err))
			}
		}
		return false
	}
	if c.rejectOversizedMessage(data) {
		return true
	}
	if c.rejectRateLimitedMessage() {
		return !c.connectionCancelled(ctx)
	}

	var msg Message
	if err := json.Unmarshal(data, &msg); err != nil {
		return true
	}

	// Validate message type at parse boundary
	if !isAllowedMessageType(msg.Type) {
		UnknownMsgTypeTotal.Inc()
		return true
	}
	mergeTopLevelJoinReplay(&msg, data)
	stripClientReplayMetadata(&msg)

	msg.From = c.UserID
	if err := c.authorizeAndHandleIncomingMessage(ctx, msg, data); err != nil {
		if c.connectionCancelled(ctx) {
			return false
		}
		if c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.WarnContext(ctx, "Rejected WebSocket action after session revocation check",
				"client_id", c.ID,
				"event", "session_action_revocation_rejected")
		}
		// The revocation check is fail-closed. A Pub/Sub gap, an unavailable
		// security Redis, or a missing retained ticket identity must not allow
		// an already-connected transport to dispatch another action.
		c.RevokeSession(websocket.ClosePolicyViolation, "Session revoked")
		return false
	}
	return !c.connectionCancelled(ctx)
}

// connectionCancelled reports whether the pump or the client is shutting down.
func (c *Client) connectionCancelled(ctx context.Context) bool {
	return ctx.Err() != nil || (c.ctx != nil && c.ctx.Err() != nil)
}

func (c *Client) authorizeAndHandleIncomingMessage(ctx context.Context, msg Message, data []byte) error {
	c.sessionGate.RLock()
	defer c.sessionGate.RUnlock()

	if (ctx != nil && ctx.Err() != nil) || (c.ctx != nil && c.ctx.Err() != nil) {
		return errConnectionClosed
	}

	if err := c.authorizeSession(ctx, time.Now(), false); err != nil {
		return err
	}
	c.handleIncomingMessage(ctx, msg, data)
	return nil
}

// RevokeSession prevents further action dispatch before closing the transport.
// The gate makes revocation linearizable with authorizeAndHandleIncomingMessage.
func (c *Client) RevokeSession(closeCode int, reason string) {
	c.sessionGate.Lock()
	c.sessionRevoked.Store(true)
	c.sessionGate.Unlock()
	c.Disconnect(closeCode, reason)
}

// ReadPump pumps messages from the session connection to the hub.
func (c *Client) ReadPump(ctx context.Context) {
	defer c.cleanupReadPump()
	c.setupConnection()

	for c.Conn != nil {
		if !c.processNextMessage(ctx) {
			break
		}
	}
}

func stripClientReplayMetadata(msg *Message) {
	if msg != nil {
		msg.MessageReplayMetadata = nil
	}
}

func (c *Client) handleIncomingMessage(ctx context.Context, msg Message, data []byte) {
	switch msg.Type {
	case "join":
		c.handleJoin(ctx, msg)
	case "leave":
		c.handleLeave(msg)
	case "heartbeat_ping":
		c.handleHeartbeatPing(data)
	default:
		// Log unknown message types for protocol drift detection.
		UnknownMsgTypeTotal.Inc()
		if logger := c.log(); logger != nil {
			logger.WarnContext(ctx, "Unknown message type",
				"client_id", c.ID, "type", msg.Type)
		}
	}
}

func (c *Client) handleHeartbeatPing(data []byte) {
	var request struct {
		Nonce string `json:"nonce"`
	}
	if err := json.Unmarshal(data, &request); err != nil || !isValidHeartbeatNonce(request.Nonce) {
		_ = safeSend(c.Send, []byte(`{"type":"error","code":"invalid_heartbeat_nonce","detail":"heartbeat nonce must be 32 lowercase hexadecimal characters"}`))
		return
	}

	// The validator restricts this value to 32 ASCII lowercase hex bytes, so
	// it cannot contain JSON quotes, escapes, or control characters. Directly
	// composing this fixed frame is safe and keeps the pong size bounded.
	const pongPrefix = `{"type":"heartbeat_pong","nonce":"`
	const pongSuffix = `"}`
	frame := make([]byte, 0, len(pongPrefix)+len(request.Nonce)+len(pongSuffix))
	frame = append(frame, pongPrefix...)
	frame = append(frame, request.Nonce...)
	frame = append(frame, pongSuffix...)
	// The limits are checked after the upgrade and the browser takes a pong for
	// admission: answer once the Run loop has decided. A refused connection has
	// its Send channel closed by then.
	beforeAdmissionWaitHook(c)
	c.registrationWG.Wait()
	_ = safeSend(c.Send, frame)
}

func isValidHeartbeatNonce(nonce string) bool {
	if len(nonce) != 32 {
		return false
	}
	for index := 0; index < len(nonce); index++ {
		character := nonce[index]
		if (character < '0' || character > '9') && (character < 'a' || character > 'f') {
			return false
		}
	}
	return true
}

type joinPayload struct {
	ResumeToken    string          `json:"resume_token,omitempty"`
	LastSeq        uint64          `json:"last_seq,omitempty"`
	LastMsgID      string          `json:"last_msg_id,omitempty"`
	AdmissionNonce json.RawMessage `json:"admission_nonce,omitempty"`
}

func mergeTopLevelJoinReplay(msg *Message, data []byte) {
	if msg == nil || msg.Type != "join" {
		return
	}
	var topLevel joinPayload
	if err := json.Unmarshal(data, &topLevel); err != nil ||
		(topLevel.ResumeToken == "" && topLevel.LastSeq == 0 && topLevel.LastMsgID == "") {
		return
	}

	var payload joinPayload
	if len(msg.Payload) > 0 {
		if err := json.Unmarshal(msg.Payload, &payload); err != nil {
			return
		}
	}
	// The merge canonicalizes JSON, so reject an ambiguous opt-in before it can
	// lose duplicate or unknown keys. Existing replay parsing is unchanged.
	if len(payload.AdmissionNonce) > 0 && admissionNonce(msg.Payload) == "" {
		payload.AdmissionNonce = nil
	}
	if payload.LastSeq == 0 {
		payload.LastSeq = topLevel.LastSeq
	}
	if payload.LastMsgID == "" {
		payload.LastMsgID = topLevel.LastMsgID
	}
	if payload.ResumeToken == "" {
		payload.ResumeToken = topLevel.ResumeToken
	}
	if merged, err := json.Marshal(payload); err == nil {
		msg.Payload = merged
	}
}

type roomJoinDecision struct {
	resumeToken       string
	legacyCursor      bool
	replayEnabled     bool
	replayLimited     bool
	replayUnavailable bool
	reconnectOnReject bool
	replaySeq         uint64
	replayCtx         context.Context
	replayState       *roomReplayState
	tokenErr          error
}

func (c *Client) handleJoin(ctx context.Context, msg Message) {
	if msg.Room == "" || c.Hub == nil {
		return
	}
	decision := &roomJoinDecision{}
	authorized, retryConnection := c.authorizeRoomJoinWithStatus(ctx, msg.Room, func() bool {
		return c.prepareAuthorizedRoomJoin(ctx, msg, decision)
	})
	if !authorized {
		if retryConnection && c.roomJoinContextActive(ctx) {
			// A still-open socket would never resend this join on recovery. Let
			// ReadPump perform unregister after the retryable close is delivered.
			if logger := c.log(); logger != nil {
				logger.WarnContext(ctx, "Room join could not be decided; closing the socket so the client rejoins")
			}
			c.closeTransportWithControlFrame(websocket.CloseTryAgainLater, "room admission temporarily unavailable")
			c.cancelConnection()
			return
		}
		c.rejectUnauthorizedRoomJoin(ctx, msg.Room)
		return
	}
	c.finishAuthorizedRoomJoin(ctx, msg, decision)
	if !decision.reconnectOnReject && !decision.replayUnavailable &&
		!decision.replayLimited && decision.tokenErr == nil &&
		(!decision.legacyCursor || decision.resumeToken != "") &&
		(!decision.replayEnabled || decision.replayState != nil) {
		c.sendAdmissionAck(ctx, msg.Room, admissionNonce(msg.Payload))
	}
}

// admissionNonce is an opt-in parser only: unknown or malformed fields do not
// change the existing join path. A replay join may carry the established fields.
func admissionNonce(payload json.RawMessage) string {
	decoder := json.NewDecoder(bytes.NewReader(payload))
	open, err := decoder.Token()
	if err != nil || open != json.Delim('{') {
		return ""
	}
	seen := make(map[string]bool, 4)
	var nonce string
	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return ""
		}
		key, ok := keyToken.(string)
		if !ok || seen[key] {
			return ""
		}
		seen[key] = true
		if !decodeAdmissionValue(decoder, key, &nonce) {
			return ""
		}
	}
	closeObject, err := decoder.Token()
	if err != nil || closeObject != json.Delim('}') {
		return ""
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF || !isValidHeartbeatNonce(nonce) {
		return ""
	}
	var parsed joinPayload
	if json.Unmarshal(payload, &parsed) != nil {
		return ""
	}
	return nonce
}

func decodeAdmissionValue(decoder *json.Decoder, key string, nonce *string) bool {
	switch key {
	case "admission_nonce":
		return decoder.Decode(nonce) == nil
	case "resume_token", "last_seq", "last_msg_id":
		var ignored json.RawMessage
		return decoder.Decode(&ignored) == nil
	default:
		return false
	}
}

// ACK is requester-only, room-scoped and sent only after the existing membership
// and revocation checks. It does not assert that replay catch-up has finished.
func (c *Client) sendAdmissionAck(ctx context.Context, room, nonce string) {
	if !isValidHeartbeatNonce(nonce) || c.Hub == nil || !isValidUUID(room) {
		return
	}
	lock := c.Hub.roomMembershipLock(c.UserID, room)
	lock.Lock()
	defer lock.Unlock()
	entry := lock.entry
	if entry.revocations > 0 || entry.mutationPending || entry.drainFailedClosed.Load() ||
		c.Hub.AdmissionClosed() || !c.roomJoinContextActive(ctx) || !c.Hub.isRoomMember(room, c) {
		return
	}
	frame, err := json.Marshal(struct {
		Type  string `json:"type"`
		Room  string `json:"room"`
		Nonce string `json:"nonce"`
	}{Type: "room_admitted", Room: room, Nonce: nonce})
	if err == nil {
		_ = safeSend(c.Send, frame)
	}
}

func (c *Client) prepareAuthorizedRoomJoin(
	ctx context.Context,
	msg Message,
	decision *roomJoinDecision,
) bool {
	parseRoomJoinPayload(msg.Payload, decision)
	if decision.resumeToken == "" {
		c.cancelRoomReplay(msg.Room)
		return true
	}
	decision.replayEnabled = true
	decision.replaySeq, decision.tokenErr = c.Hub.verifyResumeToken(
		decision.resumeToken,
		c.UserID,
		msg.Room,
	)
	if !c.Hub.chatReplayAvailable.Load() {
		if decision.tokenErr == nil {
			decision.replayUnavailable = true
			decision.reconnectOnReject = c.cancelJoinedReplayForRetry(msg.Room)
			c.cancelRoomReplay(msg.Room)
			return false
		}
		c.cancelRoomReplay(msg.Room)
	}
	if decision.tokenErr != nil {
		return true
	}
	if !c.allowReplayJoin(msg.Room) {
		decision.replayLimited = true
		decision.reconnectOnReject = c.cancelJoinedReplayForRetry(msg.Room)
		if decision.reconnectOnReject {
			c.cancelRoomReplay(msg.Room)
		}
		return false
	}
	decision.replayCtx, decision.replayState = c.prepareRoomReplayLocked(ctx, msg.Room)
	return false
}

func parseRoomJoinPayload(payload []byte, decision *roomJoinDecision) {
	if len(payload) == 0 {
		return
	}
	var request joinPayload
	if err := json.Unmarshal(payload, &request); err != nil {
		return
	}
	decision.resumeToken = request.ResumeToken
	decision.legacyCursor = request.LastSeq > 0 || request.LastMsgID != ""
}

// Keep the join contract's room argument out of the diagnostic.
func (c *Client) rejectUnauthorizedRoomJoin(ctx context.Context, _ string) {
	AuthFailuresTotal.WithLabelValues("room_join_denied").Inc() // wire existing metric
	if c.Hub.Logger != nil {
		c.Hub.Logger.WarnContext(ctx, "Unauthorized room join rejected")
	}
}

func (c *Client) finishAuthorizedRoomJoin(
	ctx context.Context,
	msg Message,
	decision *roomJoinDecision,
) {
	if decision.reconnectOnReject {
		// Cancellation happened while the room admission lock was held, so
		// later queued frames cannot advance the rejected cursor. Close only
		// after releasing that lock; closeTransport waits for the writer.
		c.closeTransport("Failed to close session after replay rejection")
		return
	}
	if decision.replayUnavailable {
		c.sendReplayJoinError(msg.Room, replayUnavailableCode, replayUnavailableDetail)
		return
	}
	if decision.replayEnabled {
		if decision.tokenErr != nil {
			c.sendReplayJoinError(msg.Room, "invalid_resume_token", "resume token is invalid or expired")
			return
		}
		if decision.replayLimited {
			c.sendReplayJoinError(msg.Room, replayRateLimitedCode, replayRateLimitedDetail)
			return
		}
		if decision.replayState != nil {
			c.runRoomReplay(ctx, msg.Room, decision.replaySeq, "", decision.replayState)
		}
		return
	}
	if decision.legacyCursor && decision.resumeToken == "" {
		c.sendReplayJoinError(msg.Room, "resume_token_required", "unsigned replay cursors are not accepted")
	}
}

// cancelJoinedReplayForRetry prevents later queued frames from advancing past
// a rejected cursor. ReadPump owns unregistering after the caller closes the
// transport outside the room lock.
func (c *Client) cancelJoinedReplayForRetry(room string) bool {
	if !c.isInRoom(room) {
		return false
	}
	c.reserveControlFrameClose(websocket.CloseTryAgainLater, "room replay retry required")
	c.cancelConnection()
	return true
}

type roomAuthorizationGeneration interface {
	authorizationCacheGeneration() uint64
	withAuthorizationCacheGeneration(uint64, func()) bool
}

type roomJoinAdmission struct {
	tracked    bool
	reconnects uint64
	cache      roomAuthorizationGeneration
	generation uint64
}

// roomJoinAdmissionSnapshot applies the admission barrier to existing transports.
func (c *Client) roomJoinAdmissionSnapshot() (roomJoinAdmission, bool) {
	admission := roomJoinAdmission{tracked: c.Hub.authCacheTracked.Load()}
	if admission.tracked {
		admission.reconnects = c.Hub.natsReconnects()
	}
	if !c.roomJoinAdmissionCurrent(admission) {
		return admission, false
	}
	if cache, ok := c.Hub.authClient.(roomAuthorizationGeneration); ok {
		admission.cache = cache
		admission.generation = cache.authorizationCacheGeneration()
	}
	return admission, c.roomJoinAdmissionCurrent(admission)
}

func (c *Client) roomJoinAdmissionCurrent(admission roomJoinAdmission) bool {
	if c.Hub.authCacheTracked.Load() != admission.tracked || c.Hub.AdmissionClosed() {
		return false
	}
	return !admission.tracked || c.Hub.natsReconnects() == admission.reconnects
}

// authorizeRoomJoin runs backend authorization outside the keyed mutex. A
// revocation epoch check prevents a stale backend response from committing a
// membership after an invalidation; invalidated joins retry only after the
// current revocation barrier has completed. commitMembership is invoked only
// after the authorization result is current and may decline membership for a
// replay that will join after catch-up.
func (c *Client) authorizeRoomJoin(ctx context.Context, room string, commitMembership func() bool) bool {
	authorized, _ := c.authorizeRoomJoinWithStatus(ctx, room, commitMembership)
	return authorized
}

func (c *Client) authorizeRoomJoinWithStatus(
	ctx context.Context,
	room string,
	commitMembership func() bool,
) (authorized, retryConnection bool) {
	for {
		if !c.roomJoinContextActive(ctx) {
			return false, false
		}
		admission, admitted := c.roomJoinAdmissionSnapshot()
		if !admitted {
			return false, true
		}
		lock, epoch, pending, ready, retry := c.roomJoinSnapshot(ctx, room)
		if retry {
			continue
		}
		if !ready || lock == nil {
			return false, false
		}
		allowed, refreshed, backendDown := c.Hub.authorizeRoomJoinStatus(ctx, c.UserID, room, pending)
		finished, retry, unavailable := c.finishRoomJoinAuthorization(
			ctx,
			room,
			lock,
			epoch,
			admission,
			allowed,
			refreshed,
			commitMembership,
		)
		if retry {
			continue
		}
		// A refusal because the backend could not answer is not a denial: report
		// it as unavailable so the join is retried over a fresh connection.
		return finished, unavailable || backendDown
	}
}

func (c *Client) roomJoinContextActive(ctx context.Context) bool {
	return ctx.Err() == nil && (c.ctx == nil || c.ctx.Err() == nil) && !c.sessionRevoked.Load()
}

func (c *Client) roomJoinSnapshot(
	ctx context.Context,
	room string,
) (*roomMembershipLock, *roomMembershipEpoch, bool, bool, bool) {
	lock := c.Hub.roomMembershipLock(c.UserID, room)
	lock.Lock()
	entry := lock.entry
	if entry.revocations > 0 || entry.mutationPending || entry.drainFailedClosed.Load() {
		changed := entry.changedLocked()
		lock.Unlock()
		return nil, nil, false, false, c.waitForRoomMembershipChange(ctx, changed)
	}
	epoch := entry.revocationEpoch
	pending := c.Hub.isRoomRevocationPending(c.UserID, room)
	lock.unlockRetained()
	return lock, epoch, pending, true, false
}

func (c *Client) waitForRoomMembershipChange(ctx context.Context, changed <-chan struct{}) bool {
	var clientDone <-chan struct{}
	if c.ctx != nil {
		clientDone = c.ctx.Done()
	}
	select {
	case <-changed:
		return true
	case <-ctx.Done():
		return false
	case <-clientDone:
		return false
	}
}

func (c *Client) finishRoomJoinAuthorization(
	ctx context.Context,
	room string,
	lock *roomMembershipLock,
	epoch *roomMembershipEpoch,
	admission roomJoinAdmission,
	allowed bool,
	refreshed bool,
	commitMembership func() bool,
) (finished bool, retry bool, unavailable bool) {
	lock.Lock()
	entry := lock.entry
	if entry.revocationEpoch != epoch || entry.revocations > 0 || entry.mutationPending || entry.drainFailedClosed.Load() {
		lock.Unlock()
		return false, true, false
	}
	unavailable = true
	commit := func() {
		// Holding Hub.mu through the final admission check and membership
		// publication prevents a blocked join from using an earlier check.
		c.Hub.mu.Lock()
		defer c.Hub.mu.Unlock()
		if !c.roomJoinAdmissionCurrent(admission) {
			return
		}
		unavailable = false
		if refreshed {
			c.Hub.clearRoomRevocationPending(c.UserID, room)
		}
		if !allowed || !c.roomJoinContextActive(ctx) {
			return
		}
		if commitMembership() {
			c.joinRoomLocked(room)
		}
		finished = true
	}
	if admission.cache != nil {
		admission.cache.withAuthorizationCacheGeneration(admission.generation, commit)
	} else {
		commit()
	}
	lock.Unlock()
	return finished, false, unavailable
}
func (c *Client) sendReplayJoinError(room, code, detail string) {
	frame, err := json.Marshal(map[string]string{
		"type": "error", "room": room, "code": code, "detail": detail,
	})
	if err != nil || !safeSend(c.Send, frame) {
		// The client cannot retry a rejected replay it never hears about. Close
		// the transport so its existing reconnect path retains the signed cursor.
		// ReadPump owns the subsequent unregister; waiting on the Hub here could
		// deadlock while the caller holds the session action gate.
		c.reserveControlFrameClose(websocket.CloseTryAgainLater, "room replay unavailable")
		c.cancelConnection()
		c.closeTransport("Failed to close session after replay rejection")
	}
}

func (c *Client) allowReplayJoin(_ string) bool {
	c.replayMu.Lock()
	if c.replayJoinLimiter == nil {
		c.replayJoinLimiter = newReplayJoinLimiterFunc()
	}
	allowed := c.replayJoinLimiter.Allow()
	c.replayMu.Unlock()
	if allowed {
		return true
	}
	ReplayJoinRateLimitedTotal.Inc()
	return false
}

// prepareRoomReplay installs the replay barrier and membership without starting
// network work. Join authorization calls it while the keyed epoch is current,
// then launches runRoomReplay only after releasing the membership mutex.
func (c *Client) prepareRoomReplay(ctx context.Context, room string) (context.Context, *roomReplayState) {
	c.Hub.mu.Lock()
	defer c.Hub.mu.Unlock()
	return c.prepareRoomReplayLocked(ctx, room)
}

// prepareRoomReplayLocked installs replay and membership while Hub.mu is held.
func (c *Client) prepareRoomReplayLocked(ctx context.Context, room string) (context.Context, *roomReplayState) {
	replayCtx, cancelReplay := context.WithCancel(ctx)
	state := &roomReplayState{
		ctx:      replayCtx,
		cancel:   cancelReplay,
		buffered: make(map[uint64][]byte),
	}
	c.replayMu.Lock()
	if c.replays == nil {
		c.replays = make(map[string]*roomReplayState)
	}
	if previous := c.replays[room]; previous != nil {
		previous.cancelReplay()
	}
	c.replays[room] = state
	c.replayMu.Unlock()

	// Membership is established only after the replay barrier exists. Live
	// messages are then buffered by enqueueRoomBroadcast until replay drains.
	c.joinRoomLocked(room)
	return replayCtx, state
}

func (c *Client) runRoomReplay(
	ctx context.Context,
	room string,
	lastSeq uint64,
	lastMsgID string,
	state *roomReplayState,
) {
	if ctx.Err() != nil || state.ctx.Err() != nil {
		c.removeRoomReplay(room, state)
		return
	}
	replayCtx, cancelReplay := context.WithCancel(ctx)
	stopStateCancellation := state.registerWorkerCancellation(cancelReplay)
	if state.ctx.Err() != nil {
		cancelReplay()
	}
	if !c.Hub.startReplayWorker(func() {
		defer cancelReplay()
		defer stopStateCancellation()
		maxSequence, completed := c.replayOfflineMessagesContext(
			replayCtx,
			room,
			lastSeq,
			lastMsgID,
		)
		if !completed {
			wasActive := replayCtx.Err() == nil
			if c.removeRoomReplay(room, state) && wasActive {
				c.failReplayConnection()
			}
			return
		}
		if !c.flushRoomReplay(room, state, maxSequence) && replayCtx.Err() == nil {
			c.failReplayConnection()
		}
	}) {
		stopStateCancellation()
		cancelReplay()
		// Admission is refused only after Stop seals the hub, so this replay can
		// never run. The membership committed for the join would keep delivering
		// live frames past the skipped range, so a state that still owns the room
		// closes with the shutdown retry contract. A superseded state is answered
		// by its successor instead.
		if c.removeRoomReplay(room, state) {
			c.closeTransportWithControlFrame(websocket.CloseTryAgainLater, "hub is shutting down")
			c.cancelConnection()
		}
	}
}

func (c *Client) replayOfflineMessagesContext(
	replayCtx context.Context,
	room string,
	lastSeq uint64,
	lastMsgID string,
) (uint64, bool) {
	sub, subscribed := c.subscribeOfflineReplay(replayCtx, room, lastSeq, lastMsgID)
	if !subscribed {
		return lastSeq, false
	}
	defer func() {
		if err := unsubscribePullFunc(sub); err != nil && c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.DebugContext(replayCtx, "Failed to unsubscribe NATS pull sub", "err", err)
		}
	}()
	if replayCtx.Err() != nil {
		return lastSeq, false
	}

	foundLastMsgID := (lastMsgID == "" || lastSeq > 0)
	maxSequence := lastSeq
	for {
		select {
		case <-replayCtx.Done():
			return maxSequence, false
		default:
		}

		fetchCtx, cancelFetch := context.WithTimeout(replayCtx, offlineReplayFetchWait)
		msgs, fetchErr := fetchPullMessagesFunc(
			sub,
			offlineReplayBatchSize,
			nats.Context(fetchCtx),
		)
		cancelFetch()
		if fetchErr != nil {
			if !isExpectedOfflineReplayFetchError(fetchErr) {
				c.Hub.Logger.DebugContext(replayCtx, "Pull fetch for offline replay returned error",
					"room", room, "err", fetchErr)
			}
			return maxSequence, offlineReplayFetchCompleted(fetchErr)
		}
		if len(msgs) == 0 {
			return maxSequence, true
		}
		if !c.deliverOfflineMessageBatch(
			replayCtx,
			room,
			msgs,
			lastMsgID,
			&foundLastMsgID,
			&maxSequence,
		) {
			return maxSequence, false
		}
	}
}

func (c *Client) subscribeOfflineReplay(
	ctx context.Context,
	room string,
	lastSeq uint64,
	lastMsgID string,
) (*nats.Subscription, bool) {
	if ctx.Err() != nil {
		return nil, false
	}
	if c.Hub == nil || c.Hub.js == nil {
		return nil, false
	}
	sub, err := c.Hub.js.PullSubscribe(
		"chat."+room,
		"",
		offlineReplaySubscriptionOptions(c.Hub.streamChat, lastSeq, lastMsgID)...,
	)
	if err != nil {
		c.Hub.Logger.DebugContext(ctx, "Failed to create pull subscription for offline replay",
			"room", room, "err", err)
		return nil, false
	}
	return sub, true
}

func offlineReplaySubscriptionOptions(streamName string, lastSeq uint64, lastMsgID string) []nats.SubOpt {
	if streamName == "" {
		streamName = "CHAT_EVENTS"
	}
	opts := []nats.SubOpt{nats.BindStream(streamName)}
	if lastSeq > 0 {
		return append(opts, nats.StartSequence(lastSeq+1))
	}
	if lastMsgID == "" {
		return opts
	}
	parsedSeq, err := strconv.ParseUint(lastMsgID, 10, 64)
	if err == nil && parsedSeq > 0 {
		return append(opts, nats.StartSequence(parsedSeq+1))
	}
	return append(opts, nats.DeliverAll())
}

func isExpectedOfflineReplayFetchError(err error) bool {
	return errors.Is(err, nats.ErrTimeout) || errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, context.Canceled)
}

func offlineReplayFetchCompleted(err error) bool {
	return errors.Is(err, nats.ErrTimeout) || errors.Is(err, context.DeadlineExceeded)
}

func (c *Client) deliverOfflineMessageBatch(
	replayCtx context.Context,
	room string,
	msgs []*nats.Msg,
	lastMsgID string,
	foundLastMsgID *bool,
	maxSequence *uint64,
) bool {
	for _, m := range msgs {
		if replayCtx.Err() != nil {
			return false
		}
		if !c.deliverOfflineMessage(replayCtx, room, m, lastMsgID, foundLastMsgID, maxSequence) {
			return false
		}
	}
	return true
}

func (c *Client) deliverOfflineMessage(
	ctx context.Context,
	room string,
	msg *nats.Msg,
	lastMsgID string,
	foundLastMsgID *bool,
	maxSequence *uint64,
) bool {
	if c.skipOfflineMessageBeforeCursor(ctx, msg, lastMsgID, foundLastMsgID) {
		return true
	}
	raw, decodeErr := decodeOfflineReplayMessage(msg)
	sequence, stream, metadataErr := offlineReplayMetadata(msg)
	if decodeErr != nil || raw == nil || sequence == 0 {
		return c.handleInvalidOfflineMessage(ctx, room, msg, stream, sequence, metadataErr, decodeErr, maxSequence)
	}
	if !validateReplayChatBinding(msg.Subject, room, raw) {
		return c.terminateOfflineMessage(ctx, msg, nil, nil)
	}
	audienceUserIDs, audiencePresent, audienceErr := decodeChatAudience(msg.Data)
	if audienceErr != nil {
		return c.handleInvalidOfflineMessage(ctx, room, msg, stream, sequence, metadataErr, audienceErr, maxSequence)
	}
	if !audiencePresent {
		refreshRequired := missingAudienceReplayCheckpointNeedsRefresh(raw)
		return c.deliverOfflineAudienceCheckpoint(
			ctx, room, msg, stream, sequence, maxSequence, refreshRequired,
		)
	}
	delete(raw, "audience")
	if _, allowed := audienceUserIDs[c.UserID]; !allowed {
		return c.deliverOfflineAudienceCheckpoint(
			ctx, room, msg, stream, sequence, maxSequence, false,
		)
	}
	return c.deliverValidOfflineMessage(ctx, room, msg, raw, stream, sequence, maxSequence)
}

func (c *Client) skipOfflineMessageBeforeCursor(
	ctx context.Context,
	msg *nats.Msg,
	lastMsgID string,
	foundLastMsgID *bool,
) bool {
	if *foundLastMsgID {
		return false
	}
	if natsMessageID(msg) == lastMsgID {
		*foundLastMsgID = true
	}
	if err := ackOfflineMessageFunc(msg); err != nil && c.Hub != nil && c.Hub.Logger != nil {
		c.Hub.Logger.DebugContext(ctx, "Failed to ack skipped NATS replay message", "err", err)
	}
	return true
}

func natsMessageID(msg *nats.Msg) string {
	if msg == nil || msg.Header == nil {
		return ""
	}
	return msg.Header.Get("Nats-Msg-Id")
}

func decodeOfflineReplayMessage(msg *nats.Msg) (map[string]any, error) {
	var raw map[string]any
	err := json.Unmarshal(msg.Data, &raw)
	return raw, err
}

func offlineReplayMetadata(msg *nats.Msg) (uint64, string, error) {
	metadata, err := msg.Metadata()
	if err != nil {
		return 0, "", err
	}
	return metadata.Sequence.Stream, metadata.Stream, nil
}

func (c *Client) handleInvalidOfflineMessage(
	ctx context.Context,
	room string,
	msg *nats.Msg,
	stream string,
	sequence uint64,
	metadataErr error,
	decodeErr error,
	maxSequence *uint64,
) bool {
	checkpoint, err := c.invalidOfflineMessageCheckpoint(
		room, msg.Subject, stream, sequence, false,
	)
	if err != nil {
		return false
	}
	if !c.terminateOfflineMessage(ctx, msg, metadataErr, decodeErr) {
		return false
	}
	if len(checkpoint) == 0 {
		return true
	}
	if !c.sendReplayWithRetry(ctx, checkpoint) {
		c.nakOfflineReplay(ctx, msg)
		return false
	}
	*maxSequence = max(*maxSequence, sequence)
	return true
}

func (c *Client) deliverOfflineAudienceCheckpoint(
	ctx context.Context,
	room string,
	msg *nats.Msg,
	stream string,
	sequence uint64,
	maxSequence *uint64,
	refreshRequired bool,
) bool {
	checkpoint, err := c.invalidOfflineMessageCheckpoint(
		room, msg.Subject, stream, sequence, refreshRequired,
	)
	if err != nil {
		return false
	}
	if len(checkpoint) == 0 {
		return c.terminateOfflineMessage(ctx, msg, nil, nil)
	}
	if !c.sendReplayWithRetry(ctx, checkpoint) {
		c.nakOfflineReplay(ctx, msg)
		return false
	}
	*maxSequence = max(*maxSequence, sequence)
	if err := ackOfflineMessageFunc(msg); err != nil && c.Hub != nil && c.Hub.Logger != nil {
		c.Hub.Logger.DebugContext(ctx, "Failed to ack audience-filtered NATS replay message", "err", err)
	}
	return true
}

func missingAudienceReplayCheckpointNeedsRefresh(raw map[string]any) bool {
	envelopeType, _ := raw["type"].(string)
	payload, _ := raw["payload"].(map[string]any)
	payloadType, _ := payload["type"].(string)
	return shouldRefreshMissingAudienceCheckpoint(envelopeType, payloadType)
}

func (c *Client) invalidOfflineMessageCheckpoint(
	room, subject, stream string,
	sequence uint64,
	refreshRequired bool,
) ([]byte, error) {
	if sequence == 0 || room == "" {
		return nil, nil
	}
	if !chatSubjectMatchesRoom(subject, room) {
		return nil, nil
	}
	resumeToken, err := c.Hub.issueResumeToken(c.UserID, room, stream, sequence)
	if err != nil {
		return nil, err
	}
	checkpointPayload := map[string]any{
		"type":    "replay_checkpoint",
		"chat_id": room,
	}
	if refreshRequired {
		checkpointPayload["refresh_required"] = true
	}
	return hubJSONMarshalFunc(map[string]any{
		"type":         "replay_checkpoint",
		"room":         room,
		"seq":          sequence,
		"resume_token": resumeToken,
		"replayed":     true,
		"payload":      checkpointPayload,
	})
}

func (c *Client) terminateOfflineMessage(ctx context.Context, msg *nats.Msg, metadataErr, decodeErr error) bool {
	if err := termOfflineMessageFunc(msg); err != nil {
		if c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.DebugContext(ctx, "Failed to terminate invalid NATS replay message",
				"err", err, "metadata_err", metadataErr, "decode_err", decodeErr)
		}
		c.nakOfflineReplay(ctx, msg)
		return false
	}
	return true
}

func (c *Client) deliverValidOfflineMessage(
	ctx context.Context,
	room string,
	msg *nats.Msg,
	raw map[string]any,
	stream string,
	sequence uint64,
	maxSequence *uint64,
) bool {
	resumeToken, err := c.Hub.issueResumeToken(c.UserID, room, stream, sequence)
	if err != nil {
		return false
	}
	raw["seq"] = sequence
	raw["replayed"] = true
	raw["resume_token"] = resumeToken
	data, err := hubJSONMarshalFunc(raw)
	if err != nil {
		return c.terminateOfflineMessage(ctx, msg, nil, err)
	}
	if len(data) > maxBroadcastBytes {
		return c.deliverOfflineAudienceCheckpoint(
			ctx, room, msg, stream, sequence, maxSequence, true,
		)
	}
	if !c.sendReplayWithRetry(ctx, data) {
		c.nakOfflineReplay(ctx, msg)
		return false
	}
	*maxSequence = max(*maxSequence, sequence)
	JetStreamReplayedTotal.Inc()
	if err := ackOfflineMessageFunc(msg); err != nil && c.Hub != nil && c.Hub.Logger != nil {
		c.Hub.Logger.DebugContext(ctx, "Failed to ack queued NATS replay message", "err", err)
	}
	return true
}

func (c *Client) sendReplayWithRetry(ctx context.Context, data []byte) bool {
	for attempt := 0; attempt < offlineReplaySendTries; attempt++ {
		if ctx.Err() != nil {
			return false
		}
		if safeSend(c.Send, data) {
			return true
		}
		if attempt+1 < offlineReplaySendTries {
			delay := offlineReplaySendDelay << attempt
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return false
			case <-timer.C:
			}
		}
	}
	return false
}

const (
	roomAccessRevokedCode   = "room_access_revoked"
	roomAccessRevokedDetail = "Access to this chat was revoked"
	replayUnavailableCode   = "replay_unavailable"
	replayUnavailableDetail = "chat history replay is temporarily unavailable"
	replayRateLimitedCode   = "replay_join_rate_limited"
	replayRateLimitedDetail = "replay join rate limit exceeded"
)

func isRoomAccessRevokedNotice(data []byte, room string) bool {
	expected, err := json.Marshal(map[string]string{
		"type":   "error",
		"room":   room,
		"code":   roomAccessRevokedCode,
		"detail": roomAccessRevokedDetail,
	})
	return err == nil && bytes.Equal(data, expected)
}

func isReplayJoinRejection(data []byte, room string) bool {
	for _, rejection := range []struct{ code, detail string }{
		{replayUnavailableCode, replayUnavailableDetail},
		{replayRateLimitedCode, replayRateLimitedDetail},
	} {
		expected, err := json.Marshal(map[string]string{
			"type": "error", "room": room, "code": rejection.code, "detail": rejection.detail,
		})
		if err == nil && bytes.Equal(data, expected) {
			return true
		}
	}
	return false
}

// parseLeadingTypeAndRoom extracts "type" and "room" without json.Unmarshal for
// canonical hub-marshaled JSON objects on the hot WritePump path.
func parseLeadingTypeAndRoom(data []byte) (msgType, room string, fastOK bool) {
	const typePrefix = `{"type":"`
	if data == nil || !bytes.HasPrefix(data, []byte(typePrefix)) {
		return "", "", false
	}
	rest := data[len(typePrefix):]
	typeEnd := bytes.IndexByte(rest, '"')
	if typeEnd < 0 || bytes.IndexByte(rest[:typeEnd], '\\') >= 0 {
		return "", "", false
	}
	msgType = string(rest[:typeEnd])
	afterType := rest[typeEnd+1:]
	const roomPrefix = `,"room":"`
	if bytes.HasPrefix(afterType, []byte(roomPrefix)) {
		roomRest := afterType[len(roomPrefix):]
		roomEnd := bytes.IndexByte(roomRest, '"')
		if roomEnd >= 0 && bytes.IndexByte(roomRest[:roomEnd], '\\') < 0 {
			return msgType, string(roomRest[:roomEnd]), true
		}
		return "", "", false
	}
	if !bytes.Contains(afterType, []byte(`"room"`)) {
		return msgType, "", true
	}
	return "", "", false
}

func queuedFrameRoom(data []byte) (string, bool) {
	msgType, room, ok := parseLeadingTypeAndRoom(data)
	if !ok {
		var frame struct {
			Type string `json:"type"`
			Room string `json:"room"`
		}
		if err := json.Unmarshal(data, &frame); err != nil {
			return "", false
		}
		msgType, room = frame.Type, frame.Room
	}
	if room == "" {
		return "", false
	}
	if msgType == "error" && (isRoomAccessRevokedNotice(data, room) || isReplayJoinRejection(data, room)) {
		return "", false
	}
	return room, true
}

func (c *Client) shouldDeliverRoomFrame(room string, scoped bool) bool {
	if !scoped {
		return true
	}
	return c.isInRoom(room)
}

func (c *Client) nakOfflineReplay(ctx context.Context, msg *nats.Msg) {
	if err := nakOfflineMessageFunc(msg, offlineReplayRetryDelay); err != nil && c.Hub != nil && c.Hub.Logger != nil {
		c.Hub.Logger.DebugContext(ctx, "Failed to NAK backpressured NATS replay message", "err", err)
	}
}

func (c *Client) enqueueRoomBroadcast(msg *Message, data []byte) roomEnqueueResult {
	if c.ctx != nil && c.ctx.Err() != nil {
		return roomEnqueueReplayFatal
	}
	if msg == nil || msg.Room == "" {
		return enqueueDirectBroadcast(c.Send, data)
	}
	personalized, err := c.personalizeRoomBroadcast(msg, data)
	if err != nil {
		return roomEnqueueReplayFatal
	}
	return c.enqueueReplayBuffer(msg.Room, msg.replaySequence(), personalized)
}

func enqueueDirectBroadcast(send chan []byte, data []byte) roomEnqueueResult {
	if safeSend(send, data) {
		return roomEnqueueDelivered
	}
	return roomEnqueueBackpressured
}

func (c *Client) personalizeRoomBroadcast(msg *Message, data []byte) ([]byte, error) {
	if msg.replaySequence() == 0 {
		return data, nil
	}
	resumeToken, err := c.Hub.issueResumeToken(c.UserID, msg.Room, msg.replayStream(), msg.replaySequence())
	if err != nil {
		return nil, err
	}
	personalized, err := spliceResumeToken(data, resumeToken)
	if err != nil {
		return nil, err
	}
	if len(personalized) > maxBroadcastBytes {
		checkpoint := *msg
		if reason := replaceOversizedChatPayload(&checkpoint); reason != "" {
			return nil, fmt.Errorf("replace oversized room broadcast: %s", reason)
		}
		return spliceResumeToken(checkpoint.marshaledData, resumeToken)
	}
	return personalized, nil
}

// spliceResumeToken inserts the base64url resume_token field into a pre-marshaled
// JSON object without a map[string]any unmarshal/marshal round-trip.
func spliceResumeToken(data []byte, resumeToken string) ([]byte, error) {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return nil, fmt.Errorf("broadcast frame is null")
	}
	if len(trimmed) < 2 || trimmed[0] != '{' || trimmed[len(trimmed)-1] != '}' {
		return nil, fmt.Errorf("broadcast frame is not a JSON object")
	}
	if !bytes.Contains(trimmed, []byte(`"resume_token"`)) {
		body := bytes.TrimSpace(trimmed[1 : len(trimmed)-1])
		out := make([]byte, 0, len(trimmed)+len(`,"resume_token":""`)+len(resumeToken))
		out = append(out, '{')
		if len(body) > 0 {
			out = append(out, body...)
			out = append(out, ',')
		}
		out = append(out, `"resume_token":"`...)
		out = append(out, resumeToken...)
		out = append(out, `"}`...)
		return out, nil
	}
	var frame map[string]any
	if err := json.Unmarshal(trimmed, &frame); err != nil {
		return nil, err
	}
	frame["resume_token"] = resumeToken
	return hubJSONMarshalFunc(frame)
}

func (c *Client) enqueueReplayBuffer(room string, sequence uint64, data []byte) roomEnqueueResult {
	c.replayMu.Lock()
	state := c.replays[room]
	if state == nil {
		c.replayMu.Unlock()
		return enqueueDirectBroadcast(c.Send, data)
	}
	if sequence == 0 {
		state.cancelReplay()
		delete(c.replays, room)
		c.replayMu.Unlock()
		return roomEnqueueReplayFatal
	}
	existing, exists := state.buffered[sequence]
	projectedBytes := state.bufferedBytes + len(data)
	if exists {
		projectedBytes -= len(existing)
	}
	if (!exists && len(state.buffered) >= replayLiveBufferLimit) ||
		projectedBytes > replayLiveBufferBytes {
		state.cancelReplay()
		delete(c.replays, room)
		c.replayMu.Unlock()
		return roomEnqueueReplayFatal
	}
	state.buffered[sequence] = append([]byte(nil), data...)
	state.bufferedBytes = projectedBytes
	c.replayMu.Unlock()
	return roomEnqueueBuffered
}

func (c *Client) flushRoomReplay(room string, state *roomReplayState, maxSequence uint64) bool {
	for {
		c.replayMu.Lock()
		if c.replays[room] != state {
			c.replayMu.Unlock()
			return false
		}
		sequences := make([]uint64, 0, len(state.buffered))
		for sequence, data := range state.buffered {
			if sequence > maxSequence {
				sequences = append(sequences, sequence)
				continue
			}
			delete(state.buffered, sequence)
			state.bufferedBytes -= len(data)
		}
		if len(sequences) == 0 {
			delete(c.replays, room)
			state.cancelReplay()
			c.replayMu.Unlock()
			return true
		}
		sort.Slice(sequences, func(i, j int) bool { return sequences[i] < sequences[j] })
		batch := make([][]byte, 0, len(sequences))
		for _, sequence := range sequences {
			data := state.buffered[sequence]
			batch = append(batch, data)
			delete(state.buffered, sequence)
			state.bufferedBytes -= len(data)
		}
		c.replayMu.Unlock()

		for index, data := range batch {
			if !c.sendReplayWithRetry(state.ctx, data) {
				c.detachRoomReplay(room, state)
				return false
			}
			maxSequence = sequences[index]
			MessagesDeliveredTotal.Inc()
		}
	}
}

func (c *Client) detachRoomReplay(room string, state *roomReplayState) bool {
	c.replayMu.Lock()
	defer c.replayMu.Unlock()
	if c.replays[room] != state {
		return false
	}
	delete(c.replays, room)
	return true
}

func (c *Client) removeRoomReplay(room string, state *roomReplayState) bool {
	c.replayMu.Lock()
	defer c.replayMu.Unlock()
	if c.replays[room] != state {
		return false
	}
	delete(c.replays, room)
	state.cancelReplay()
	return true
}

func (c *Client) cancelRoomReplay(room string) {
	c.replayMu.Lock()
	if state := c.replays[room]; state != nil {
		delete(c.replays, room)
		state.cancelReplay()
	}
	c.replayMu.Unlock()
}

func (c *Client) cancelAllRoomReplays() {
	c.replayMu.Lock()
	for room, state := range c.replays {
		delete(c.replays, room)
		state.cancelReplay()
	}
	c.replayMu.Unlock()
}

func (c *Client) failReplayConnection() {
	c.reserveControlFrameClose(websocket.CloseTryAgainLater, "room replay interrupted")
	c.cancelConnection()
	c.closeTransport("Failed to close replay session")
	if c.Hub == nil {
		return
	}
	c.Hub.unregisterClient(c.ctx, c)
}

func (c *Client) handleLeave(msg Message) {
	if msg.Room == "" || c.Hub == nil {
		return
	}
	c.LeaveRoom(msg.Room)
}

// allowedMessageTypes is the client-to-hub command catalog. Chat mutations,
// read receipts, and typing are backend-owned; clients may only join or leave
// rooms and send a validated local heartbeat ping. This prevents an untrusted
// payload from impersonating a server event.
var allowedMessageTypes = map[string]bool{
	"join":           true,
	"leave":          true,
	"heartbeat_ping": true,
}

func isAllowedMessageType(t string) bool {
	return allowedMessageTypes[t]
}

func (c *Client) rejectOversizedMessage(data []byte) bool {
	const maxIncomingBytes = 60 * 1024 // match maxBroadcastBytes in hub.go
	if len(data) <= maxIncomingBytes {
		return false
	}
	if logger := c.log(); logger != nil {
		logger.WarnContext(c.ctx, "Incoming message exceeds size limit, notifying client",
			"client_id", c.ID, "size_bytes", len(data), "limit_bytes", maxIncomingBytes)
	}
	IncomingDropsTotal.Inc()
	if notice, err := json.Marshal(map[string]string{
		"type":   "error",
		"code":   "message_too_large",
		"detail": "message exceeds 60 KB limit",
	}); err == nil {
		_ = safeSend(c.Send, notice)
	}
	return true
}

// allowIncomingMessage consumes one token from the per-client bucket. Every
// inbound frame costs a session-revocation check against Redis, so an
// unthrottled client could turn a cheap join/leave flood into backend load.
func (c *Client) allowIncomingMessage() bool {
	if c.Hub == nil || c.Hub.clientMsgRateLimit <= 0 || c.Hub.clientMsgRateBurst <= 0 {
		return true
	}
	limiter, _ := c.Hub.msgLimiters.LoadOrStore(c.ID,
		rate.NewLimiter(rate.Limit(c.Hub.clientMsgRateLimit), c.Hub.clientMsgRateBurst))
	return limiter.(*rate.Limiter).Allow()
}

// rejectRateLimitedMessage drops a frame that exceeds the per-client rate and
// tells the client (frontend schema: {"type":"rate_limit_exceeded"}).
func (c *Client) rejectRateLimitedMessage() bool {
	if c.allowIncomingMessage() {
		return false
	}
	IncomingDropsTotal.Inc()
	if !safeSend(c.Send, []byte(`{"type":"rate_limit_exceeded"}`)) {
		// A dropped command cannot be retried if its rejection is also lost.
		c.reserveControlFrameClose(websocket.CloseTryAgainLater, "rate limit exceeded")
		c.cancelConnection()
		c.closeTransport("Failed to close session after rate-limit rejection")
	}
	return true
}

func (c *Client) isInRoom(room string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.Rooms[room]
}

// WritePump pumps messages from the hub to the session connection.
func (c *Client) WritePump() {
	ticker := time.NewTicker(writePumpPingInterval)
	sessionTicker := time.NewTicker(nextIdleSessionRecheckInterval())
	defer func() {
		ticker.Stop()
		sessionTicker.Stop()
		if c.Hub != nil {
			c.Hub.msgLimiters.Delete(c.ID) // clean limiter on WritePump exit too
		}
		c.closeTransport("Failed to close session connection in WritePump")
	}()
	// The jittered reconciliation tick is a revocation backstop, not the
	// expiry bound: arm a one-shot timer so an idle socket closes at the
	// immutable session cutoff rather than up to one tick past it.
	var sessionExpiry <-chan time.Time
	if !c.SessionExpiresAt.IsZero() {
		expiryTimer := time.NewTimer(time.Until(c.SessionExpiresAt))
		defer expiryTimer.Stop()
		sessionExpiry = expiryTimer.C
	}

	for {
		select {
		case msg, ok := <-c.Send:
			if err := c.writeQueuedMessage(msg, ok); err != nil {
				if errors.Is(err, errSessionInactive) {
					c.RevokeSession(websocket.ClosePolicyViolation, "Session revoked")
				}
				return
			}
		case <-c.ctx.Done():
			return
		case <-sessionExpiry:
			c.RevokeSession(websocket.ClosePolicyViolation, "Session revoked")
			return
		case <-sessionTicker.C:
			if !c.recheckIdleSession() {
				return
			}
		case <-ticker.C:
			if !c.writePing() {
				return
			}
		}
	}
}

// recheckIdleSession verifies that an idle client's session remains active.
func (c *Client) recheckIdleSession() bool {
	if c.ctx != nil && c.ctx.Err() != nil {
		return false
	}
	// Idle and pong-only clients must not depend on receiving a Pub/Sub
	// notice. This also bounds lifetime when no private frames are queued.
	c.sessionGate.RLock()
	err := c.authorizeSession(c.ctx, time.Now(), true)
	c.sessionGate.RUnlock()
	if err != nil {
		if c.ctx != nil && c.ctx.Err() != nil {
			return false
		}
		c.RevokeSession(websocket.ClosePolicyViolation, "Session revoked")
		return false
	}
	return true
}

// writePing sends a keepalive ping under writeMu; false means the write failed.
func (c *Client) writePing() bool {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.Conn != nil {
		if err := c.Conn.SetWriteDeadline(time.Now().Add(10 * time.Second)); err != nil && c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.ErrorContext(c.ctx, "Failed to set write deadline for ping", "err", err)
		}
		if err := c.Conn.WriteMessage(websocket.PingMessage, nil); err != nil {
			return false
		}
	}
	if c.Hub != nil {
		c.Hub.presence.mark(c.UserID, "")
	}
	return true
}

// writeQueuedMessage is the shared delivery boundary for live broadcasts,
// replay, and user notifications. It waits for room admission only after
// the write and session locks have been released.
func (c *Client) writeQueuedMessage(msg []byte, ok bool) error {
	var room string
	var roomScoped bool
	if ok {
		room, roomScoped = queuedFrameRoom(msg)
	}

	for {
		wait, err := c.tryWriteQueuedMessage(msg, ok, room, roomScoped)
		if err != nil {
			return err
		}
		if wait == nil {
			return nil
		}
		if !c.waitForQueuedMessagePermit(wait) {
			return errConnectionClosed
		}
	}
}

// tryWriteQueuedMessage owns each lock only for authorization and the socket
// write. Its defer order preserves the required unwind sequence: write mutex,
// room permit, then session gate. A returned wait channel is therefore safe
// to wait on without retaining either write lock.
func (c *Client) tryWriteQueuedMessage(
	msg []byte,
	ok bool,
	room string,
	roomScoped bool,
) (<-chan struct{}, error) {
	c.sessionGate.RLock()
	defer c.sessionGate.RUnlock()

	var permit *roomWritePermit
	defer func() {
		if permit != nil {
			permit.release()
		}
	}()

	if ok {
		if c.ctx != nil && c.ctx.Err() != nil {
			return nil, errConnectionClosed
		}
		if err := c.authorizeSession(c.ctx, time.Now(), true); err != nil {
			if c.ctx != nil && c.ctx.Err() != nil {
				return nil, errConnectionClosed
			}
			return nil, errSessionInactive
		}
	}

	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if !ok || !roomScoped || c.Hub == nil {
		return nil, c.writeQueuedFrame(msg, ok, room, roomScoped)
	}

	lock := c.Hub.roomMembershipLock(c.UserID, room)
	var wait <-chan struct{}
	permit, wait = lock.tryWritePermit()
	if wait != nil {
		return wait, nil
	}
	// Replay rejection cancels the session under this room admission lock.
	// Authorization before waiting for the permit cannot observe that change.
	if c.ctx != nil && c.ctx.Err() != nil {
		return nil, errConnectionClosed
	}
	return nil, c.writeQueuedFrame(msg, ok, room, roomScoped)
}

func (c *Client) waitForQueuedMessagePermit(wait <-chan struct{}) bool {
	var clientDone <-chan struct{}
	if c.ctx != nil {
		clientDone = c.ctx.Done()
	}
	select {
	case <-wait:
		return true
	case <-clientDone:
		return false
	}
}

func (c *Client) writeQueuedFrame(msg []byte, ok bool, room string, roomScoped bool) error {
	if c.Conn != nil {
		if err := c.Conn.SetWriteDeadline(time.Now().Add(10 * time.Second)); err != nil && c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.ErrorContext(c.ctx, "Failed to set write deadline", "err", err)
		}
	}
	if !ok {
		return c.writeQueuedClose()
	}
	if !c.shouldDeliverRoomFrame(room, roomScoped) || c.Conn == nil {
		return nil
	}
	return c.Conn.WriteMessage(websocket.TextMessage, msg)
}

func (c *Client) hasReservedControlClose() bool {
	c.transportCloseStateMu.Lock()
	reserved := c.controlCloseRequested
	c.transportCloseStateMu.Unlock()
	return reserved
}

// writeQueuedClose is called under writeMu after the outbound queue closes.
func (c *Client) writeQueuedClose() error {
	if c.hasReservedControlClose() {
		return io.EOF
	}
	if c.Conn != nil {
		if err := c.Conn.WriteMessage(websocket.CloseMessage, []byte{}); err != nil && c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.ErrorContext(c.ctx, "Failed to write close message", "err", err)
		}
	}
	return io.EOF
}

// JoinRoom adds the client to the specified room. It stays exported because
// the pinned benchmark overlay in scripts/quality/capture_isolated_benchmarks.py calls it.
func (c *Client) JoinRoom(room string) {
	if room == "" {
		return
	}

	c.Hub.mu.Lock()
	defer c.Hub.mu.Unlock()
	c.joinRoomLocked(room)
}

// joinRoomLocked adds membership while Hub.mu is held.
func (c *Client) joinRoomLocked(room string) {
	if room == "" {
		return
	}
	c.mu.Lock()
	c.Rooms[room] = true
	c.mu.Unlock()

	if c.Hub.Rooms[room] == nil {
		c.Hub.Rooms[room] = make(map[*Client]bool)
	}
	c.Hub.Rooms[room][c] = true

	if logger := c.log(); logger != nil {
		logger.DebugContext(c.ctx, "Client joined room", "client", c.ID, "room", room)
	}
}

// LeaveRoom removes the client from the specified room.
func (c *Client) LeaveRoom(room string) {
	if room == "" {
		return
	}
	// Serialize membership removal with WritePump's final room authorization
	// check. A frame already queued before revocation is then either written
	// before the membership change or discarded after it, never after it.
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	c.leaveRoomLocked(room)
}

func (c *Client) leaveRoomLocked(room string) {
	c.cancelRoomReplay(room)

	c.Hub.mu.Lock()
	defer c.Hub.mu.Unlock()

	c.mu.Lock()
	delete(c.Rooms, room)
	c.mu.Unlock()

	if clients, ok := c.Hub.Rooms[room]; ok {
		delete(clients, c)
		if len(clients) == 0 {
			delete(c.Hub.Rooms, room)
		}
	}
}

// Disconnect sends a WebSocket close control frame with the specified close code and reason,
// then enqueues the client into Hub.Unregister for clean channel/room teardown.
func (c *Client) Disconnect(closeCode int, reason string) {
	// Write the requested close frame before canceling any transport work.
	// Otherwise a writer or replay cleanup can consume transportCloseOnce with
	// a plain close and hide the requested policy/shutdown code.
	c.closeTransportWithControlFrame(closeCode, reason)
	c.cancelConnection()
	c.cancelAllRoomReplays()

	if c.Hub != nil {
		c.Hub.unregisterClient(c.ctx, c)
	}
}

func (c *Client) cancelConnection() {
	if c.cancel != nil {
		c.cancel()
	}
}

func (c *Client) reserveControlFrameClose(closeCode int, reason string) {
	c.transportCloseStateMu.Lock()
	if !c.transportCloseStarted && !c.controlCloseRequested {
		c.controlCloseRequested = true
		c.controlCloseCode = closeCode
		c.controlCloseReason = reason
	}
	c.transportCloseStateMu.Unlock()
}

func (c *Client) closeTransportWithControlFrame(closeCode int, reason string) {
	c.closeTransportWithControlFrameLog(closeCode, reason, "Failed to close session connection")
}

func (c *Client) closeTransportWithControlFrameLog(closeCode int, reason, logMessage string) {
	c.transportCloseStateMu.Lock()
	if !c.controlCloseRequested {
		c.controlCloseRequested = true
		c.controlCloseCode = closeCode
		c.controlCloseReason = reason
	}
	c.transportCloseStarted = true
	closeCode = c.controlCloseCode
	reason = c.controlCloseReason
	c.transportCloseStateMu.Unlock()
	c.transportCloseOnce.Do(func() {
		c.writeMu.Lock()
		defer c.writeMu.Unlock()
		if c.Conn == nil {
			return
		}
		closeMsg := websocket.FormatCloseMessage(closeCode, reason)
		if err := c.Conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil && c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.DebugContext(c.ctx, "Failed to set write deadline on disconnect", "error_type", fmt.Sprintf("%T", err))
		}
		if err := c.Conn.WriteMessage(websocket.CloseMessage, closeMsg); err != nil && c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.WarnContext(c.ctx, "Failed to write close control frame to client",
				"error_type", fmt.Sprintf("%T", err))
		}
		if err := c.Conn.Close(); err != nil && c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.ErrorContext(c.ctx, logMessage, "error_type", fmt.Sprintf("%T", err))
		}
	})
}

func (c *Client) closeTransport(logMessage string) {
	c.transportCloseStateMu.Lock()
	if c.controlCloseRequested {
		closeCode := c.controlCloseCode
		reason := c.controlCloseReason
		c.transportCloseStateMu.Unlock()
		c.closeTransportWithControlFrameLog(closeCode, reason, logMessage)
		return
	}
	c.transportCloseStarted = true
	c.transportCloseStateMu.Unlock()
	c.transportCloseOnce.Do(func() {
		c.writeMu.Lock()
		defer c.writeMu.Unlock()
		if c.Conn == nil {
			return
		}
		if err := c.Conn.Close(); err != nil && c.Hub != nil && c.Hub.Logger != nil {
			c.Hub.Logger.ErrorContext(c.ctx, logMessage, "error_type", fmt.Sprintf("%T", err))
		}
	})
}
