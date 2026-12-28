package hub

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/university-ecosystem/ws-hub/pkg/config"
)

// The record and the report are a contract with the Python backend
// (contracts/redis-keys.md), so the names are spelled out here.
const (
	presenceTestUserKey  = "presence:user:"
	presenceTestIndexKey = "presence:online"
	presenceTestPath     = "/api/v1/chat/presence-changes"
	presenceTestSubject  = "ws_hub.presence"
	presenceWait         = 3 * time.Second
	presenceTick         = 5 * time.Millisecond
)

// Made up for each run: nothing here is a credential.
var (
	presenceTestToken  = uuid.NewString()
	presenceTestSecret = uuid.NewString()
)

type presenceReport struct {
	UserID     string   `json:"user_id"`
	SessionIDs []string `json:"session_ids"`
	Connected  bool     `json:"connected"`
}

type presenceBackend struct {
	server  *httptest.Server
	mu      sync.Mutex
	reports []presenceReport
	status  int
}

func newPresenceBackend(t *testing.T) *presenceBackend {
	t.Helper()
	backend := &presenceBackend{status: http.StatusNoContent}
	backend.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != presenceTestPath || r.Header.Get("X-Internal-Token") != presenceTestToken {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var body struct {
			Changes []presenceReport `json:"changes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		backend.mu.Lock()
		defer backend.mu.Unlock()
		backend.reports = append(backend.reports, body.Changes...)
		w.WriteHeader(backend.status)
	}))
	t.Cleanup(backend.server.Close)
	return backend
}

func (b *presenceBackend) answerWith(status int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.status = status
}

func (b *presenceBackend) reported() []presenceReport {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]presenceReport(nil), b.reports...)
}

func (b *presenceBackend) awaitReport(t *testing.T, want presenceReport) {
	t.Helper()
	require.EventuallyWithT(t, func(c *assert.CollectT) {
		assert.Contains(c, b.reported(), want)
	}, presenceWait, presenceTick)
}

type syncedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (s *syncedBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.Write(p)
}

func (s *syncedBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.String()
}

// redisRounds watches what a hub asks its Redis, so that a test can wait for
// rounds of the worker and not for the clock.
type redisRounds struct {
	// looks counts the searches for entries of dead hubs: one per tick.
	looks atomic.Int64
	// writes counts the writes of a connected person's entry, refused or not.
	writes atomic.Int64
	// renewed counts the writes that replaced an earlier entry, and lapsed
	// those among them that came only after that entry had expired.
	renewed atomic.Int64
	lapsed  atomic.Int64

	mu      sync.Mutex
	expires map[string]float64
}

func (*redisRounds) DialHook(next goredis.DialHook) goredis.DialHook { return next }

func (r *redisRounds) ProcessHook(next goredis.ProcessHook) goredis.ProcessHook {
	return func(ctx context.Context, cmd goredis.Cmder) error {
		if cmd.Name() == "zrange" && slices.Contains(cmd.Args(), any("byscore")) {
			defer r.looks.Add(1)
		}
		return next(ctx, cmd)
	}
}

func (r *redisRounds) ProcessPipelineHook(next goredis.ProcessPipelineHook) goredis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []goredis.Cmder) error {
		err := next(ctx, cmds)
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, cmd := range cmds {
			args := cmd.Args()
			if cmd.Name() != "zadd" {
				continue
			}
			key, isKey := args[1].(string)
			if !isKey || !strings.HasPrefix(key, presenceTestUserKey) {
				continue
			}
			r.writes.Add(1)
			score, isScore := args[2].(float64)
			if err != nil || !isScore {
				continue
			}
			if last, seen := r.expires[key]; seen {
				if float64(time.Now().UnixMilli()) >= last {
					r.lapsed.Add(1)
				}
				r.renewed.Add(1)
			}
			r.expires[key] = score
		}
		return err
	}
}

// await blocks until the counter has grown by more.
func await(t *testing.T, counter *atomic.Int64, more int64) {
	t.Helper()
	want := counter.Load() + more
	require.Eventually(t, func() bool { return counter.Load() >= want }, presenceWait, presenceTick)
}

type presenceReplica struct {
	hub     *Hub
	rdb     *goredis.Client
	rounds  *redisRounds
	backend *presenceBackend
	logs    *syncedBuffer
	// revoked makes the hub treat every session as signed out.
	revoked atomic.Bool
}

func newPresenceReplica(t *testing.T, redisAddr string) *presenceReplica {
	t.Helper()
	replica := &presenceReplica{backend: newPresenceBackend(t), logs: &syncedBuffer{}}
	replica.rdb = goredis.NewClient(&goredis.Options{Addr: redisAddr, MaxRetries: -1})
	t.Cleanup(func() {
		if err := replica.rdb.Close(); err != nil {
			t.Log(err) // some tests close it first
		}
	})
	replica.rounds = &redisRounds{expires: map[string]float64{}}
	replica.rdb.AddHook(replica.rounds)
	auth, err := NewInternalAPIAuthClientWithToken(replica.backend.server.URL, presenceTestToken, replica.rdb)
	require.NoError(t, err)
	t.Cleanup(auth.httpClient.CloseIdleConnections)
	logger := slog.New(slog.NewTextHandler(replica.logs, nil))
	cfg := &config.Config{
		MaxClients:            100,
		MaxConnectionsPerUser: 5,
		BroadcastBufferSize:   10,
		BroadcastWorkers:      1,
		InternalSecret:        presenceTestSecret,
	}
	replica.hub = trackTestHub(mustNewFixtureHub(nil, logger, auth, cfg, replica.rdb))
	replica.hub.sessionRevocationCheck = func(context.Context, string) error {
		if replica.revoked.Load() {
			return errors.New("session revoked")
		}
		return nil
	}
	replica.hub.subscribeCacheInvalidations = func(nats.MsgHandler, ...nats.SubOpt) (*nats.Subscription, error) {
		return nil, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		replica.hub.Run(ctx)
	}()
	t.Cleanup(func() {
		replica.hub.Stop()
		cancel()
		<-done
	})
	return replica
}

// connect registers a socket-less connection of one person.
func (r *presenceReplica) connect(t *testing.T, userID string) *Client {
	t.Helper()
	client, _ := newRevocationTestClient(r.hub, uuid.NewString(), userID, uuid.NewString())
	t.Cleanup(client.cancel)
	r.hub.Register <- client
	return client
}

// connectSocket registers a connection with a real socket and its write pump,
// so that its keepalive pings run.
func (r *presenceReplica) connectSocket(t *testing.T, userID string) *Client {
	t.Helper()
	server, _ := newConnPair(t)
	client := newClientOn(r.hub, server, uuid.NewString(), userID)
	r.hub.Register <- client
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		client.WritePump()
	}()
	t.Cleanup(func() {
		client.cancel()
		<-stopped
	})
	return client
}

func (r *presenceReplica) awaitClients(t *testing.T, want int) {
	t.Helper()
	require.Eventually(t, func() bool {
		r.hub.mu.RLock()
		defer r.hub.mu.RUnlock()
		return len(r.hub.Clients) == want
	}, presenceWait, presenceTick)
}

// liveEntries counts entries that have not expired: what the backend reads.
func liveEntries(t *testing.T, rdb *goredis.Client, userID string) int64 {
	t.Helper()
	now := strconv.FormatInt(time.Now().UnixMilli(), 10)
	count, err := rdb.ZCount(context.Background(), presenceTestUserKey+userID, "("+now, "+inf").Result()
	require.NoError(t, err)
	return count
}

func awaitEntries(t *testing.T, rdb *goredis.Client, userID string, want int64) {
	t.Helper()
	require.Eventually(t, func() bool { return liveEntries(t, rdb, userID) == want }, presenceWait, presenceTick,
		"live presence entries of the person")
}

func indexed(t *testing.T, rdb *goredis.Client) []string {
	t.Helper()
	members, err := rdb.ZRange(context.Background(), presenceTestIndexKey, 0, -1).Result()
	require.NoError(t, err)
	return members
}

func shortPingInterval(t *testing.T, interval time.Duration) {
	t.Helper()
	original := writePumpPingInterval
	writePumpPingInterval = interval
	t.Cleanup(func() { writePumpPingInterval = original })
}

func TestPresenceFollowsEveryConnectionOfAUser(t *testing.T) {
	replica := newPresenceReplica(t, miniredis.RunT(t).Addr())
	userID := uuid.NewString()

	phone := replica.connect(t, userID)
	awaitEntries(t, replica.rdb, userID, 1)
	replica.backend.awaitReport(t, presenceReport{UserID: userID, SessionIDs: []string{phone.SessionJTI}, Connected: true})
	assert.Equal(t, []string{userID}, indexed(t, replica.rdb))
	ttl, err := replica.rdb.PTTL(context.Background(), presenceTestUserKey+userID).Result()
	require.NoError(t, err)
	assert.Positive(t, ttl, "a record must not outlive its hub")
	assert.LessOrEqual(t, ttl, 3*writePumpPingInterval)

	laptop := replica.connect(t, userID)
	replica.backend.awaitReport(t, presenceReport{UserID: userID, SessionIDs: []string{laptop.SessionJTI}, Connected: false})
	awaitEntries(t, replica.rdb, userID, 1)

	replica.hub.Unregister <- phone
	replica.backend.awaitReport(t, presenceReport{UserID: userID, SessionIDs: []string{phone.SessionJTI}, Connected: false})
	assert.Equal(t, int64(1), liveEntries(t, replica.rdb, userID), "one device is still connected")

	replica.hub.Unregister <- laptop
	awaitEntries(t, replica.rdb, userID, 0)
	require.Eventually(t, func() bool { return len(indexed(t, replica.rdb)) == 0 }, presenceWait, presenceTick)
	replica.backend.awaitReport(t, presenceReport{UserID: userID, SessionIDs: []string{laptop.SessionJTI}, Connected: false})
}

func TestPresenceCountsEveryReplica(t *testing.T) {
	store := miniredis.RunT(t)
	first := newPresenceReplica(t, store.Addr())
	second := newPresenceReplica(t, store.Addr())
	userID := uuid.NewString()

	onFirst := first.connect(t, userID)
	onSecond := second.connect(t, userID)
	awaitEntries(t, first.rdb, userID, 2)

	first.hub.Unregister <- onFirst
	awaitEntries(t, first.rdb, userID, 1)
	assert.Equal(t, []string{userID}, indexed(t, first.rdb))

	second.hub.Unregister <- onSecond
	awaitEntries(t, first.rdb, userID, 0)
	require.Eventually(t, func() bool { return len(indexed(t, first.rdb)) == 0 }, presenceWait, presenceTick)
}

func TestPresenceIsRenewedByThePingLoop(t *testing.T) {
	shortPingInterval(t, 100*time.Millisecond)
	replica := newPresenceReplica(t, miniredis.RunT(t).Addr())
	userID := uuid.NewString()

	replica.connectSocket(t, userID)
	awaitEntries(t, replica.rdb, userID, 1)

	// Three pings are the lifetime of an entry: follow it for many more.
	await(t, &replica.rounds.renewed, 10)
	await(t, &replica.rounds.looks, 1) // the report of that renewal is over
	assert.Zero(t, replica.rounds.lapsed.Load(), "every renewal came before the entry expired")
	assert.Equal(t, int64(1), liveEntries(t, replica.rdb, userID))
	assert.Len(t, replica.backend.reported(), 1, "a renewal is not a change")
}

func TestPresenceOfADeadHubExpiresAndIsReportedOnce(t *testing.T) {
	shortPingInterval(t, 100*time.Millisecond)
	store := miniredis.RunT(t)
	dying := newPresenceReplica(t, store.Addr())
	userID := uuid.NewString()
	dying.connect(t, userID)
	awaitEntries(t, dying.rdb, userID, 1)
	// The process can no longer write: to the others it is the same as dead.
	require.NoError(t, dying.rdb.Close())

	first := newPresenceReplica(t, store.Addr())
	second := newPresenceReplica(t, store.Addr())
	gone := func() []presenceReport {
		var found []presenceReport
		for _, report := range append(first.backend.reported(), second.backend.reported()...) {
			if report.UserID == userID {
				found = append(found, report)
			}
		}
		return found
	}
	require.Eventually(t, func() bool { return len(gone()) > 0 }, presenceWait, presenceTick)
	assert.Zero(t, liveEntries(t, first.rdb, userID))
	assert.Empty(t, indexed(t, first.rdb))
	for _, survivor := range []*presenceReplica{first, second} {
		await(t, &survivor.rounds.looks, 5)
	}
	assert.Equal(t, []presenceReport{{UserID: userID, SessionIDs: []string{}, Connected: false}}, gone())
}

func TestPresenceRecoversWhenRedisComesBack(t *testing.T) {
	shortPingInterval(t, 50*time.Millisecond)
	store := miniredis.RunT(t)
	replica := newPresenceReplica(t, store.Addr())
	userID := uuid.NewString()

	store.SetError("ERR scripted outage")
	client := replica.connectSocket(t, userID)
	await(t, &replica.rounds.writes, 1)
	await(t, &replica.rounds.looks, 20)
	assert.GreaterOrEqual(t, replica.rounds.writes.Load(), int64(20), "the write is tried again on every tick")
	assert.Empty(t, replica.backend.reported(), "nothing is reported while the record cannot be written")
	assert.NoError(t, client.ctx.Err(), "the connection does not depend on the record")
	assert.Equal(t, 1, strings.Count(replica.logs.String(), "Presence record unavailable"), "one line per outage")
	assert.NotContains(t, replica.logs.String(), userID)
	assert.NotContains(t, replica.logs.String(), client.SessionJTI)

	store.SetError("")
	awaitEntries(t, replica.rdb, userID, 1)
	replica.backend.awaitReport(t, presenceReport{UserID: userID, SessionIDs: []string{client.SessionJTI}, Connected: true})
	require.Eventually(t, func() bool {
		return strings.Contains(replica.logs.String(), "Presence record available again")
	}, presenceWait, presenceTick)
}

func TestPresenceReportFailureIsLoggedOnce(t *testing.T) {
	replica := newPresenceReplica(t, miniredis.RunT(t).Addr())
	replica.backend.answerWith(http.StatusBadGateway)

	for range 3 {
		userID := uuid.NewString()
		client := replica.connect(t, userID)
		replica.backend.awaitReport(t, presenceReport{UserID: userID, SessionIDs: []string{client.SessionJTI}, Connected: true})
	}
	require.Eventually(t, func() bool {
		return strings.Contains(replica.logs.String(), "Presence report to the backend failed")
	}, presenceWait, presenceTick)
	assert.Equal(t, 1, strings.Count(replica.logs.String(), "Presence report to the backend failed"))

	replica.backend.answerWith(http.StatusNoContent)
	replica.connect(t, uuid.NewString())
	require.Eventually(t, func() bool {
		return strings.Contains(replica.logs.String(), "Presence reports reach the backend again")
	}, presenceWait, presenceTick)
}

func TestPresenceStopLeavesNobodyOnline(t *testing.T) {
	store := miniredis.RunT(t)
	replica := newPresenceReplica(t, store.Addr())
	userID := uuid.NewString()
	client := replica.connect(t, userID)
	awaitEntries(t, replica.rdb, userID, 1)

	replica.hub.Stop()

	assert.Zero(t, liveEntries(t, replica.rdb, userID))
	assert.Empty(t, indexed(t, replica.rdb))
	assert.Contains(t, replica.backend.reported(),
		presenceReport{UserID: userID, SessionIDs: []string{client.SessionJTI}, Connected: false})
}

type signedPresence struct {
	Active   bool     `json:"active"`
	Audience []string `json:"audience"`
	LastSeen string   `json:"last_seen"`
	UserID   string   `json:"user_id"`
}

// presenceMessage signs like the backend: HMAC-SHA256 over the compact JSON of
// the data with sorted keys.
func presenceMessage(t *testing.T, data signedPresence, secret string) *nats.Msg {
	t.Helper()
	signedBytes, err := json.Marshal(data)
	require.NoError(t, err)
	mac := hmac.New(sha256.New, []byte(secret))
	_, err = mac.Write(signedBytes)
	require.NoError(t, err)
	wire, err := json.Marshal(map[string]any{"data": data, "signature": hex.EncodeToString(mac.Sum(nil))})
	require.NoError(t, err)
	return &nats.Msg{Subject: presenceTestSubject, Data: wire}
}

func presenceHandler(t *testing.T, h *Hub) nats.MsgHandler {
	t.Helper()
	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)
	original := coreNATSSubscribeFunc
	t.Cleanup(func() { coreNATSSubscribeFunc = original })
	var handler nats.MsgHandler
	coreNATSSubscribeFunc = func(conn *nats.Conn, subject string, received nats.MsgHandler) (*nats.Subscription, error) {
		if subject == presenceTestSubject {
			handler = received
		}
		return conn.Subscribe(subject, received)
	}
	h.Nats = nc
	require.NoError(t, h.SubscribeToNATS(context.Background()))
	require.NotNil(t, handler, "the hub listens for presence")
	return handler
}

func queued(client *Client) []string {
	var frames []string
	for {
		select {
		case frame := <-client.Send:
			frames = append(frames, string(frame))
		default:
			return frames
		}
	}
}

func TestPresenceFramesReachOnlyTheAudience(t *testing.T) {
	replica := newPresenceReplica(t, miniredis.RunT(t).Addr())
	handler := presenceHandler(t, replica.hub)
	subject, viewer, stranger := uuid.NewString(), uuid.NewString(), uuid.NewString()
	first := replica.connect(t, viewer)
	second := replica.connect(t, viewer)
	other := replica.connect(t, stranger)
	replica.awaitClients(t, 3)
	data := signedPresence{
		Active:   true,
		Audience: []string{viewer, uuid.NewString()},
		LastSeen: "2026-12-27T18:00:00+00:00",
		UserID:   subject,
	}

	handler(presenceMessage(t, data, presenceTestSecret))

	want := `{"type":"presence","user_id":"` + subject + `","active":true,"last_seen":"2026-12-27T18:00:00+00:00"}`
	for _, client := range []*Client{first, second} {
		frames := queued(client)
		require.Len(t, frames, 1)
		assert.JSONEq(t, want, frames[0])
	}
	assert.Empty(t, queued(other), "no chat in common, no presence")

	data.Active = false
	handler(presenceMessage(t, data, presenceTestSecret))
	require.Len(t, queued(first), 1)
	require.Len(t, queued(second), 1)
}

func TestPresenceIsNotSentToARevokedSession(t *testing.T) {
	replica := newPresenceReplica(t, miniredis.RunT(t).Addr())
	handler := presenceHandler(t, replica.hub)
	viewer := uuid.NewString()
	server, browser := newConnPair(t)
	client := newClientOn(replica.hub, server, uuid.NewString(), viewer)
	replica.hub.Register <- client
	replica.awaitClients(t, 1)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		client.WritePump()
	}()
	t.Cleanup(func() {
		client.cancel()
		<-stopped
	})
	replica.revoked.Store(true)

	handler(presenceMessage(t, signedPresence{Active: true, Audience: []string{viewer}, UserID: uuid.NewString()}, presenceTestSecret))

	require.NoError(t, browser.SetReadDeadline(time.Now().Add(presenceWait)))
	_, frame, err := browser.ReadMessage()
	var closed *websocket.CloseError
	require.ErrorAs(t, err, &closed, "the socket got %q", frame)
	require.NotNil(t, closed)
	assert.Equal(t, websocket.ClosePolicyViolation, closed.Code)
}

func TestPresenceMessagesThatAreNotTheBackendsAreDropped(t *testing.T) {
	replica := newPresenceReplica(t, miniredis.RunT(t).Addr())
	handler := presenceHandler(t, replica.hub)
	viewer := uuid.NewString()
	client := replica.connect(t, viewer)
	replica.awaitClients(t, 1)
	data := signedPresence{Active: true, Audience: []string{viewer}, LastSeen: "2026-12-27T18:00:00+00:00", UserID: uuid.NewString()}

	handler(presenceMessage(t, data, uuid.NewString()))
	handler(&nats.Msg{Subject: presenceTestSubject, Data: []byte("{")})
	tampered := presenceMessage(t, data, presenceTestSecret)
	tampered.Data = bytes.Replace(tampered.Data, []byte(`"active":true`), []byte(`"active":false`), 1)
	handler(tampered)
	notAUser := data
	notAUser.UserID = "not-a-uuid"
	handler(presenceMessage(t, notAUser, presenceTestSecret))
	tooMany := data
	tooMany.Audience = make([]string, 501)
	for i := range tooMany.Audience {
		tooMany.Audience[i] = viewer
	}
	handler(presenceMessage(t, tooMany, presenceTestSecret))
	replica.hub.internalSecret = ""
	handler(presenceMessage(t, data, presenceTestSecret))

	assert.Empty(t, queued(client))
}

func TestPresenceFramesLeaveRoomForChatOnASlowSocket(t *testing.T) {
	replica := newPresenceReplica(t, miniredis.RunT(t).Addr())
	handler := presenceHandler(t, replica.hub)
	viewer := uuid.NewString()
	client := replica.connect(t, viewer) // queue of 4
	replica.awaitClients(t, 1)
	data := signedPresence{Active: true, Audience: []string{viewer}, LastSeen: "2026-12-27T18:00:00+00:00", UserID: uuid.NewString()}

	for range 10 {
		handler(presenceMessage(t, data, presenceTestSecret))
	}

	assert.Len(t, queued(client), 2, "presence may use half of the queue, not all of it")
}

// ADR-007: the index carries an expiry that a running hub renews, so that hubs
// that ended do not leave it behind for ever.
func TestPresenceIndexExpiresUnlessARunningHubRenewsIt(t *testing.T) {
	store := miniredis.RunT(t)
	replica := newPresenceReplica(t, store.Addr())
	userID := uuid.NewString()
	full := 10 * 3 * writePumpPingInterval
	renewed := func() bool { return store.TTL(presenceIndexKey) == full }

	replica.connect(t, userID)
	require.Eventually(t, renewed, presenceWait, presenceTick)

	store.FastForward(time.Minute)
	assert.Less(t, store.TTL(presenceIndexKey), full)
	replica.connect(t, userID)
	require.Eventually(t, renewed, presenceWait, presenceTick)
}

// Two backend replicas answer two reports side by side. Every event carries the
// time of the record read it was built from; one built from an older read must
// not replace what a newer read already told.
func TestPresenceOfAnOlderReadNeverReplacesANewerOne(t *testing.T) {
	replica := newPresenceReplica(t, miniredis.RunT(t).Addr())
	handler := presenceHandler(t, replica.hub)
	viewer, subject, someoneElse := uuid.NewString(), uuid.NewString(), uuid.NewString()
	client := replica.connect(t, viewer)
	replica.awaitClients(t, 1)
	send := func(userID string, active bool, readAt string) []string {
		handler(presenceMessage(t, signedPresence{Active: active, Audience: []string{viewer}, LastSeen: readAt, UserID: userID}, presenceTestSecret))
		return queued(client)
	}

	require.Len(t, send(subject, true, "2026-12-27T18:00:05.000001+00:00"), 1)
	assert.Empty(t, send(subject, false, "2026-12-27T18:00:05+00:00"), "a late offline must not win")
	assert.Len(t, send(someoneElse, false, "2026-12-27T18:00:00+00:00"), 1, "each person has their own order")
	assert.Len(t, send(subject, false, "2026-12-27T18:00:06+00:00"), 1)
	assert.Len(t, send(subject, true, "2026-12-27T17:00:00+00:00"), 1, "the clock of the record moved back")
	assert.Len(t, send(subject, true, ""), 1, "a value that is no time is passed on as before")
}
