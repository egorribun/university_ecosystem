package hub

// Presence: who is connected right now (docs/adr/ADR-067).
//
// Every hub process keeps one entry per person connected to it in the cache
// Redis that it shares with the backend; the entry expires unless the keepalive
// pings renew it. The hub reports changes to the backend, which reads the record,
// decides who may see the person and sends a signed event back to all replicas.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/nats-io/nats.go"
	goredis "github.com/redis/go-redis/v9"
)

// The key names, the report path and the subject are shared with the backend
// (app/services/presence_service.py, contracts/redis-keys.md).
const (
	presenceUserKeyPrefix = "presence:user:"
	presenceIndexKey      = "presence:online"
	presenceReportPath    = "/api/v1/chat/presence-changes"
	presenceSubject       = "ws_hub.presence"

	// presenceLifetimePings is how many keepalive pings an entry may miss.
	presenceLifetimePings = 3
	// presenceIndexLifetimes is how long, in entry lifetimes, the index outlives
	// its last write. A running hub renews it; it is long enough for a reaper
	// to report the people of a hub that ended.
	presenceIndexLifetimes = 10
	// presenceBatchSize bounds one Redis pipeline and one report.
	presenceBatchSize = 200
	// presenceMaxAudience matches the backend's audience limit.
	presenceMaxAudience     = 500
	presenceCoalesce        = 200 * time.Millisecond
	presenceRedisTimeout    = 2 * time.Second
	presenceReportTimeout   = 3 * time.Second
	presenceShutdownTimeout = 3 * time.Second
	// presenceReorderWindow is how far behind a delivered event another one of
	// the same person counts as overtaken. A wider gap means that the clock of
	// the record moved back, and the event is delivered.
	presenceReorderWindow = time.Minute
	presenceStampCapacity = 100_000
)

// PresenceChange is one person whose connections to this hub changed.
type PresenceChange struct {
	UserID     string   `json:"user_id"`
	SessionIDs []string `json:"session_ids"`
	// Connected means that this hub's entry is new, so live screens may not
	// know yet that the person is online.
	Connected bool `json:"connected"`
}

type presenceReporter interface {
	ReportPresence(ctx context.Context, changes []PresenceChange) error
}

type presenceTracker struct {
	rdb       *goredis.Client
	instance  string
	reporter  presenceReporter
	logger    *slog.Logger
	connected func(userIDs []string) []bool
	lifetime  time.Duration
	reapEvery time.Duration

	mu      sync.Mutex
	pending map[string]map[string]struct{} // user ID to session IDs
	wake    chan struct{}

	lifeMu       sync.Mutex
	quit         chan struct{}
	done         chan struct{}
	workerCancel context.CancelFunc
	closed       bool

	// Owned by the writer: the worker, then close once the worker has ended.
	redisDown  bool
	reportDown bool
}

// newPresenceTracker returns nil without a Redis client; every method of a nil
// tracker does nothing.
func newPresenceTracker(rdb *goredis.Client, authClient RoomAuthClient, logger *slog.Logger, connected func([]string) []bool) *presenceTracker {
	if rdb == nil {
		return nil
	}
	if logger == nil {
		logger = slog.Default()
	}
	var reporter presenceReporter
	if candidate, ok := authClient.(presenceReporter); ok {
		reporter = candidate
	}
	return &presenceTracker{
		rdb:       rdb,
		instance:  uuid.NewString(),
		reporter:  reporter,
		logger:    logger,
		connected: connected,
		lifetime:  presenceLifetimePings * writePumpPingInterval,
		reapEvery: writePumpPingInterval,
		pending:   make(map[string]map[string]struct{}),
		wake:      make(chan struct{}, 1),
	}
}

// mark notes that the connections of one person changed, or that one of them
// was pinged. It never blocks: register and unregister call it under Hub.mu.
func (p *presenceTracker) mark(userID, sessionID string) {
	if p == nil || userID == "" {
		return
	}
	sessions := map[string]struct{}{}
	if sessionID != "" {
		sessions[sessionID] = struct{}{}
	}
	p.keep(map[string]map[string]struct{}{userID: sessions})
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

// keep adds changes to those that still have to be written.
func (p *presenceTracker) keep(changes map[string]map[string]struct{}) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for userID, sessions := range changes {
		if p.pending[userID] == nil {
			p.pending[userID] = sessions
			continue
		}
		maps.Copy(p.pending[userID], sessions)
	}
}

func (p *presenceTracker) take() map[string]map[string]struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	batch := make(map[string]map[string]struct{}, min(len(p.pending), presenceBatchSize))
	for userID, sessions := range p.pending {
		if len(batch) == presenceBatchSize {
			break
		}
		batch[userID] = sessions
		delete(p.pending, userID)
	}
	return batch
}

// start runs the worker. It outlives the cancellation of ctx: close ends it,
// after the connections are gone.
func (p *presenceTracker) start(ctx context.Context) {
	if p == nil {
		return
	}
	p.lifeMu.Lock()
	defer p.lifeMu.Unlock()
	if p.closed || p.quit != nil {
		return
	}
	quit, done := make(chan struct{}), make(chan struct{})
	workerCtx, workerCancel := context.WithCancel(context.WithoutCancel(ctx))
	p.quit, p.done, p.workerCancel = quit, done, workerCancel
	startTrackedGoroutine(func() {
		defer workerCancel()
		p.run(workerCtx, quit)
	}, func() { close(done) })
}

// close stops the worker and writes what the closing connections left behind,
// so that a hub that stops in order leaves nobody online.
func (p *presenceTracker) close(ctx context.Context) {
	if p == nil {
		return
	}
	p.lifeMu.Lock()
	defer p.lifeMu.Unlock()
	if p.closed {
		return
	}
	p.closed = true
	if p.quit == nil {
		return
	}
	close(p.quit)
	p.workerCancel()
	p.workerCancel = nil
	<-p.done
	flushCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), presenceShutdownTimeout)
	defer cancel()
	p.flush(flushCtx)
}

func (p *presenceTracker) run(ctx context.Context, quit <-chan struct{}) {
	ticker := time.NewTicker(p.reapEvery)
	defer ticker.Stop()
	// due collects a burst of changes into one write without delaying the ticker.
	var due <-chan time.Time
	for {
		select {
		case <-quit:
			return
		case <-p.wake:
			if due == nil {
				due = time.After(presenceCoalesce)
			}
		case <-due:
			due = nil
			p.flush(ctx)
		case <-ticker.C:
			p.flush(ctx)
			p.reap(ctx)
		}
	}
}

// flush writes every pending change, one batch at a time. It stops at the first
// Redis failure and keeps that batch for the next ping.
func (p *presenceTracker) flush(ctx context.Context) {
	for ctx.Err() == nil {
		batch := p.take()
		if len(batch) == 0 {
			return
		}
		changes, err := p.write(ctx, batch)
		p.noteRedis(ctx, err)
		if err != nil {
			p.keep(batch)
			return
		}
		p.report(ctx, changes)
	}
}

// write brings the entries of one batch of people in line with their
// connections to this hub and returns what the backend has to be told.
func (p *presenceTracker) write(ctx context.Context, batch map[string]map[string]struct{}) ([]PresenceChange, error) {
	userIDs := slices.Sorted(maps.Keys(batch))
	connected := p.connected(userIDs)
	opCtx, cancel := context.WithTimeout(ctx, presenceRedisTimeout)
	defer cancel()

	now := time.Now()
	after := "(" + strconv.FormatInt(now.UnixMilli(), 10)
	expires := float64(now.Add(p.lifetime).UnixMilli())
	added := make([]*goredis.IntCmd, len(userIDs))
	others := make([]*goredis.IntCmd, len(userIDs))
	if _, err := p.rdb.Pipelined(opCtx, func(pipe goredis.Pipeliner) error {
		for i, userID := range userIDs {
			key := presenceUserKeyPrefix + userID
			if connected[i] {
				added[i] = pipe.ZAdd(opCtx, key, goredis.Z{Score: expires, Member: p.instance})
				pipe.PExpire(opCtx, key, p.lifetime)
				pipe.ZAddGT(opCtx, presenceIndexKey, goredis.Z{Score: expires, Member: userID})
				pipe.PExpire(opCtx, presenceIndexKey, presenceIndexLifetimes*p.lifetime)
				continue
			}
			pipe.ZRem(opCtx, key, p.instance)
			others[i] = pipe.ZCount(opCtx, key, after, "+inf")
		}
		return nil
	}); err != nil {
		return nil, err
	}

	var offline []any
	changes := make([]PresenceChange, 0, len(userIDs))
	for i, userID := range userIDs {
		if others[i] != nil && others[i].Val() == 0 {
			offline = append(offline, userID)
		}
		change := PresenceChange{
			UserID:     userID,
			SessionIDs: append([]string{}, slices.Sorted(maps.Keys(batch[userID]))...),
			Connected:  added[i] != nil && added[i].Val() > 0,
		}
		if change.Connected || len(change.SessionIDs) > 0 {
			changes = append(changes, change)
		}
	}
	if len(offline) > 0 {
		if err := p.rdb.ZRem(opCtx, presenceIndexKey, offline...).Err(); err != nil {
			return nil, err
		}
	}
	return changes, nil
}

// reap reports people whose entries all expired: their hub ended without
// removing them. Every replica looks; only the one that removes the index
// member reports.
func (p *presenceTracker) reap(ctx context.Context) {
	for ctx.Err() == nil {
		changes, err := p.claimExpired(ctx)
		p.noteRedis(ctx, err)
		p.report(ctx, changes)
		if len(changes) < presenceBatchSize {
			return
		}
	}
}

func (p *presenceTracker) claimExpired(ctx context.Context) ([]PresenceChange, error) {
	opCtx, cancel := context.WithTimeout(ctx, presenceRedisTimeout)
	defer cancel()

	now := strconv.FormatInt(time.Now().UnixMilli(), 10)
	userIDs, err := p.rdb.ZRangeArgs(opCtx, goredis.ZRangeArgs{Key: presenceIndexKey, Start: "-inf", Stop: now, ByScore: true, Count: presenceBatchSize}).Result()
	if err != nil || len(userIDs) == 0 {
		return nil, err
	}
	live := make([]*goredis.IntCmd, len(userIDs))
	if _, err := p.rdb.Pipelined(opCtx, func(pipe goredis.Pipeliner) error {
		for i, userID := range userIDs {
			live[i] = pipe.ZCount(opCtx, presenceUserKeyPrefix+userID, "("+now, "+inf")
		}
		return nil
	}); err != nil {
		return nil, err
	}
	removed := make([]*goredis.IntCmd, len(userIDs))
	if _, err := p.rdb.Pipelined(opCtx, func(pipe goredis.Pipeliner) error {
		for i, userID := range userIDs {
			if live[i].Val() == 0 {
				removed[i] = pipe.ZRem(opCtx, presenceIndexKey, userID)
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	changes := make([]PresenceChange, 0, len(userIDs))
	for i, userID := range userIDs {
		if removed[i] != nil && removed[i].Val() == 1 {
			changes = append(changes, PresenceChange{UserID: userID, SessionIDs: []string{}})
		}
	}
	return changes, nil
}

// noteRedis logs the start and the end of an outage, not every attempt.
func (p *presenceTracker) noteRedis(ctx context.Context, err error) {
	switch {
	case err != nil && !p.redisDown:
		p.logger.WarnContext(ctx, "Presence record unavailable", "err", err)
	case err == nil && p.redisDown:
		p.logger.InfoContext(ctx, "Presence record available again")
	}
	p.redisDown = err != nil
}

// report tells the backend. A failed report is not repeated: the record stays
// right, so the next read of the REST fields corrects a screen.
func (p *presenceTracker) report(ctx context.Context, changes []PresenceChange) {
	if p.reporter == nil || len(changes) == 0 {
		return
	}
	reportCtx, cancel := context.WithTimeout(ctx, presenceReportTimeout)
	defer cancel()
	err := p.reporter.ReportPresence(reportCtx, changes)
	switch {
	case err != nil && !p.reportDown:
		p.logger.WarnContext(ctx, "Presence report to the backend failed", "err", err)
	case err == nil && p.reportDown:
		p.logger.InfoContext(ctx, "Presence reports reach the backend again")
	}
	p.reportDown = err != nil
}

// ReportPresence sends the changes to the backend's internal API.
func (c *InternalAPIAuthClient) ReportPresence(ctx context.Context, changes []PresenceChange) error {
	body, err := hubJSONMarshalFunc(map[string][]PresenceChange{"changes": changes})
	if err != nil {
		return fmt.Errorf("encode presence report: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+presenceReportPath, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.internalAuthToken != "" {
		req.Header.Set("X-Internal-Token", c.internalAuthToken)
	}
	resp, err := authHTTPDoFunc(c.httpClient, req)
	if err != nil {
		return err
	}
	if resp == nil || resp.Body == nil {
		return errors.New("nil response from presence backend")
	}
	// Read to the end so that the connection is reused.
	_, drainErr := io.Copy(io.Discard, resp.Body)
	closeErr := resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("presence backend returned HTTP %d", resp.StatusCode)
	}
	return errors.Join(drainErr, closeErr)
}

// connectedUsers tells for each person whether this hub holds a connection.
func (h *Hub) connectedUsers(userIDs []string) []bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	connected := make([]bool, len(userIDs))
	for i, userID := range userIDs {
		connected[i] = len(h.clientsByUserID[userID]) > 0
	}
	return connected
}

// presencePayload is the backend's event. The signature covers the data as
// compact JSON with sorted keys, so the field order here must stay sorted.
type presencePayload struct {
	Data struct {
		Active   bool     `json:"active"`
		Audience []string `json:"audience"`
		LastSeen string   `json:"last_seen"`
		UserID   string   `json:"user_id"`
	} `json:"data"`
	Signature string `json:"signature"`
}

// presenceFrame is what the site receives.
type presenceFrame struct {
	Type     string `json:"type"`
	UserID   string `json:"user_id"`
	Active   bool   `json:"active"`
	LastSeen string `json:"last_seen"`
}

// subscribePresence listens on its own subject so that a burst of presence
// cannot delay or push out an access revocation on ws_hub.control. Failure is
// not fatal: chat works, the screens miss live presence.
func (h *Hub) subscribePresence(appCtx context.Context) {
	sub, err := coreNATSSubscribeFunc(h.Nats, presenceSubject, h.handlePresence(appCtx))
	if err != nil {
		h.Logger.WarnContext(appCtx, "NATS presence subscription failed — live presence is unavailable", "err", err)
		return
	}
	h.subsMu.Lock()
	h.subs = append(h.subs, sub)
	h.subsMu.Unlock()
}

func (h *Hub) handlePresence(appCtx context.Context) nats.MsgHandler {
	return func(msg *nats.Msg) {
		h.runNATSCallbackWithPanicRecovery(appCtx, msg, "presence", func() {
			h.deliverPresence(appCtx, msg.Data)
		})
	}
}

// deliverPresence sends one signed event to the connections of its audience.
// Each write pump checks the session again, so a revoked session gets nothing.
func (h *Hub) deliverPresence(ctx context.Context, wire []byte) {
	var payload presencePayload
	if err := hubJSONUnmarshalFunc(wire, &payload); err != nil {
		h.Logger.WarnContext(ctx, "Malformed NATS presence message dropped", "size", len(wire), "err", err)
		return
	}
	if !h.signedByBackend(ctx, payload.Data, payload.Signature) {
		return
	}
	data := payload.Data
	if !isCanonicalAudienceUUID(data.UserID) || len(data.Audience) > presenceMaxAudience {
		h.Logger.WarnContext(ctx, "Invalid NATS presence message dropped", "audience_size", len(data.Audience))
		return
	}
	if h.presenceOvertaken(data.UserID, data.LastSeen) {
		return
	}
	frame, err := hubJSONMarshalFunc(presenceFrame{Type: "presence", UserID: data.UserID, Active: data.Active, LastSeen: data.LastSeen})
	if err != nil {
		h.Logger.ErrorContext(ctx, "Failed to marshal presence frame", "err", err)
		return
	}
	for _, client := range h.clientsOfUsers(data.Audience) {
		// Presence may wait for the next read; chat on a slow socket may not.
		if len(client.Send) >= cap(client.Send)/2 {
			continue
		}
		enqueueDirectBroadcast(client.Send, frame)
	}
}

// presenceOvertaken reports that an event of this person built from a later read
// of the record was already delivered. The backend stamps every event with the
// time of that read, so a late "offline" cannot replace a newer "online". Only
// the one presence subscription calls it, one message at a time.
func (h *Hub) presenceOvertaken(userID, readAt string) bool {
	stamp, err := time.Parse(time.RFC3339Nano, readAt)
	if err != nil {
		return false
	}
	if newest, ok := h.presenceStamps[userID]; ok {
		if behind := newest.Sub(stamp); behind > 0 && behind < presenceReorderWindow {
			return true
		}
	}
	// Forgetting everything when full only means that a late event could pass.
	if h.presenceStamps == nil || len(h.presenceStamps) >= presenceStampCapacity {
		h.presenceStamps = make(map[string]time.Time)
	}
	h.presenceStamps[userID] = stamp
	return false
}

func (h *Hub) clientsOfUsers(userIDs []string) []*Client {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var clients []*Client
	for _, userID := range userIDs {
		for client := range h.clientsByUserID[userID] {
			clients = append(clients, client)
		}
	}
	return clients
}
