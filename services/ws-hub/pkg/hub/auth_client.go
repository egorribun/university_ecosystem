package hub

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	lru "github.com/hashicorp/golang-lru/v2"
	"github.com/redis/go-redis/v9"
	"github.com/sony/gobreaker/v2"
	"github.com/university-ecosystem/services/pkg/spiffe"
)

// authClientMaxConnsPerHost reads AUTH_CLIENT_MAX_CONNS_PER_HOST from the environment.
// Defaults to 20 (dev/test); production should set 50 via docker-compose or K8s env.
func authClientMaxConnsPerHost() int {
	if v, err := strconv.Atoi(os.Getenv("AUTH_CLIENT_MAX_CONNS_PER_HOST")); err == nil && v > 0 {
		return v
	}
	return 20
}

// RoomAuthClient verifies that a given user is permitted to join a WebSocket room.
// ctx propagation — callers pass request/shutdown
// context so that in-flight backend checks are cancelled on disconnect or shutdown.
type RoomAuthClient interface {
	CanJoinRoom(ctx context.Context, userID, roomID string) bool
	Invalidate(userID, roomID string)
}

// RoomJoinStatusClient is implemented by authorization clients that can tell a
// backend that could not answer from a healthy denial. A join that fails because
// the backend was unavailable is not a denial: the member stays eligible, so the
// hub asks the client to reconnect and join again instead of dropping the join
// without a word.
type RoomJoinStatusClient interface {
	CheckRoomJoin(ctx context.Context, userID, roomID string) (allowed, unavailable bool)
}

// RoomAuthorizationRefresher performs a cache-bypassing authorization check
// after confirming that stale shared cache entries were removed. It is used
// for durable membership-revocation events, where an unknown result must be
// retried instead of being treated as a denial or permission.
type RoomAuthorizationRefresher interface {
	RefreshRoomAuthorization(ctx context.Context, userID, roomID string) (bool, error)
}

// RoomAuthCacheInvalidator is implemented by authorization clients that can
// report failures while removing local (L1) and shared (L2) cache entries so
// durable invalidation events are retried instead of acknowledged prematurely.
type RoomAuthCacheInvalidator interface {
	InvalidateRoomAuthorization(ctx context.Context, userID, roomID string) error
}

// authCacheTTL is the single source of truth for both L1 (in-process LRU)
// and L2 (Redis) cache lifetimes. Keeping them
// equal prevents an L1 miss from repopulating from Redis with data staler than
// the L1 TTL.
const (
	authCacheTTL         = 1 * time.Minute
	authRedisCallTimeout = 500 * time.Millisecond
	authCacheCapacity    = 100_000
	// maxRoomJoinLookups bounds how often one join repeats a lookup whose answer
	// an invalidation took back.
	maxRoomJoinLookups = 3
	// roomBarrierWaitLimit bounds how long a join waits for a running
	// invalidation. The wait holds up the client's read pump.
	roomBarrierWaitLimit = 2 * time.Second
)

type cacheEntry struct {
	allowed    bool
	expiresAt  time.Time
	generation uint64
}

// RoomAuthCacheResetter is implemented by authorization clients that hold local
// (L1) and shared (L2) cache state. A reset drops every generation the replica
// can read, so no pre-reset decision can satisfy a join after the reset.
type RoomAuthCacheResetter interface {
	ResetAuthorizationCache(ctx context.Context) error
}

// call represents an in-flight request to the backend.
type call struct {
	done        chan struct{}
	res         bool
	unavailable bool // the backend could not answer; res is then false but not a denial
	generation  uint64
	retired     bool // guarded by genMu; targeted invalidation retires publication
}

// InternalAPIAuthClient implements RoomAuthClient using backend HTTP calls.
type InternalAPIAuthClient struct {
	baseURL           string
	internalAuthToken string
	httpClient        *http.Client

	cache *lru.Cache[string, cacheEntry]
	redis *redis.Client

	// genMu orders cache reads, writes, and L1 secondary index updates against
	// generation resets. Never hold genMu across Redis network I/O.
	genMu            sync.RWMutex
	generation       uint64
	resetsInFlight   int
	invalidations    map[string]int                 // active scoped barriers only; guarded by genMu
	keysByUser       map[string]map[string]struct{} // L1 keys per user for O(rooms) wildcard invalidation
	indexedCacheKeys int
	// invalidationEpoch is bumped (under genMu) whenever a targeted
	// invalidation starts. A lock-free L2 read compares it before and after the
	// Redis round trip, so a barrier that opened and closed entirely while the
	// GET was in flight still discards the possibly revoked answer.
	invalidationEpoch uint64
	// barrierLifted is closed when a targeted invalidation ends. It exists only
	// while a join waits for one; guarded by genMu.
	barrierLifted chan struct{}

	callMu sync.Mutex
	calls  map[string]*call

	// retryDelays and retryWait pace repeat lookups after a backend failure. They
	// are fixed at construction; tests replace them on their own client.
	retryDelays []time.Duration
	retryWait   func(ctx context.Context, delay time.Duration) error
	// barrierWait blocks a join until a running invalidation ends; fixed at
	// construction like retryWait.
	barrierWait func(ctx context.Context, lifted <-chan struct{}) bool

	// Circuit breaker prevents goroutine
	// accumulation when the backend is consistently unavailable.  Each
	// timed-out HTTP call occupies a goroutine for up to 3 s (httpClient
	// timeout); at 10k clients reconnecting simultaneously this saturates
	// the thread pool.  gobreaker trips after 10 consecutive failures and
	// stays open for 10 s before probing with up to 5 half-open requests.
	cb *gobreaker.CircuitBreaker[bool]
}

// authHTTPDoFunc is a narrow seam around net/http for deterministic transport
// error testing. Production delegates directly to the configured client.
var authHTTPDoFunc = func(client *http.Client, req *http.Request) (*http.Response, error) {
	return client.Do(req)
}

// defaultAuthBackendRetryDelays paces the extra attempts at a backend lookup that
// failed for a reason other than a denial (timeout, connection error, or any
// status but 200, 403 and 404). One slow answer under load must not leave a
// member who is allowed out of a room.
var defaultAuthBackendRetryDelays = []time.Duration{100 * time.Millisecond, 300 * time.Millisecond}

// jitteredAuthRetryDelay keeps the back-off step but picks a random moment in its
// upper half, so lookups that failed together do not come back together.
func jitteredAuthRetryDelay(delay time.Duration) time.Duration {
	var random [8]byte
	rand.Read(random[:]) // documented never to return an error
	fraction := float64(binary.BigEndian.Uint64(random[:])>>11) / float64(uint64(1)<<53)
	return delay - time.Duration(float64(delay/2)*fraction)
}

// waitForAuthRetry waits out a retry delay and stops early with the context's error.
func waitForAuthRetry(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(jitteredAuthRetryDelay(delay))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

var authClientTLSConfigFunc = func(client *spiffe.Client, backendSpiffeID string) (*tls.Config, error) {
	return client.ClientTLSConfig(backendSpiffeID)
}

var newAuthLRUFunc = func(size int, onEvict func(string, cacheEntry)) (*lru.Cache[string, cacheEntry], error) {
	return lru.NewWithEvict(size, onEvict)
}

// waitForRoomBarrier waits for a running invalidation to end. It reports false
// when the context ends first.
func waitForRoomBarrier(ctx context.Context, lifted <-chan struct{}) bool {
	select {
	case <-lifted:
		return true
	case <-ctx.Done():
		return false
	}
}

// NewInternalAPIAuthClientWithToken creates a client that authenticates the
// internal participant callback with X-Internal-Token. A cache construction
// failure is returned to the caller (AGENTS.md section 2.1) rather than panicking.
func NewInternalAPIAuthClientWithToken(baseURL, internalAuthToken string, redisClient *redis.Client) (*InternalAPIAuthClient, error) {
	return newInternalAPIAuthClient(baseURL, internalAuthToken, redisClient)
}

func newInternalAPIAuthClient(baseURL, internalAuthToken string, redisClient *redis.Client) (*InternalAPIAuthClient, error) {

	// Circuit breaker configuration.
	// ReadyToTrip: open after 10 consecutive HTTP failures (not cache hits).
	// Timeout: stay open for 10 s before allowing a probe (half-open).
	// MaxRequests: allow 5 probes in half-open state before deciding.
	cb := gobreaker.NewCircuitBreaker[bool](gobreaker.Settings{
		Name:        "backend-auth",
		MaxRequests: 5,
		Interval:    30 * time.Second,
		Timeout:     10 * time.Second,
		ReadyToTrip: func(counts gobreaker.Counts) bool {
			return counts.ConsecutiveFailures > 10
		},
		IsExcluded: func(err error) bool {
			return errors.Is(err, context.Canceled)
		},
	})

	client := &InternalAPIAuthClient{
		baseURL:           baseURL,
		internalAuthToken: internalAuthToken,
		redis:             redisClient,
		// Explicit transport configuration.
		// Go's default transport has MaxIdleConnsPerHost=0 (unlimited), which
		// can accumulate idle sockets to the backend under reconnect storms.
		// DisableCompression=true eliminates CPU overhead for internal traffic.
		//
		// MaxConnsPerHost is configurable
		// via AUTH_CLIENT_MAX_CONNS_PER_HOST env var (default 20, prod 50).
		// Under burst reconnects (e.g., 10 000 clients reconnecting after deploy)
		// a fixed 20-conn cap creates a queue at this chokepoint — raise it for
		// production where the backend can handle the load.
		httpClient: &http.Client{
			Timeout: 3 * time.Second,
			Transport: &http.Transport{
				MaxIdleConns:          100,
				MaxIdleConnsPerHost:   authClientMaxConnsPerHost() / 2,
				MaxConnsPerHost:       authClientMaxConnsPerHost(),
				IdleConnTimeout:       90 * time.Second,
				TLSHandshakeTimeout:   5 * time.Second,
				ResponseHeaderTimeout: 3 * time.Second,
				DisableCompression:    true, // internal API — no benefit from gzip
			},
		},
		keysByUser: make(map[string]map[string]struct{}),
		calls:      make(map[string]*call),
		cb:         cb,

		retryDelays: defaultAuthBackendRetryDelays,
		retryWait:   waitForAuthRetry,
		barrierWait: waitForRoomBarrier,
	}
	cache, err := newAuthLRUFunc(authCacheCapacity, client.unindexEvictedKey)
	if err != nil {
		return nil, fmt.Errorf("failed to initialize LRU cache: %w", err)
	}
	client.cache = cache
	return client, nil
}

// WithSPIFFE configures the client's HTTP transport to use SPIFFE mTLS when communicating with the backend.
// the backend hop carries the internal token and identity, and an http
// base URL would silently discard the TLS config, so the base URL must be https.
// Refusals are returned rather than panicking so that main() can report them
// through the startup error path (AGENTS.md 2.1). On error the transport is untouched.
func (c *InternalAPIAuthClient) WithSPIFFE(spiffeClient *spiffe.Client, backendSpiffeID string) error {
	if spiffeClient == nil || backendSpiffeID == "" {
		return nil
	}
	if !isHTTPSBaseURL(c.baseURL) {
		return fmt.Errorf("auth client base URL %q must use https when SPIFFE mTLS is configured", c.baseURL)
	}
	tlsCfg, err := authClientTLSConfigFunc(spiffeClient, backendSpiffeID)
	if err != nil {
		return fmt.Errorf("failed to create SPIFFE client TLS config for auth client: %w", err)
	}
	if tr, ok := c.httpClient.Transport.(*http.Transport); ok {
		tr.TLSClientConfig = tlsCfg
	}
	return nil
}

// isHTTPSBaseURL reports whether raw is an absolute https URL with a host.
func isHTTPSBaseURL(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return parsed.Scheme == "https" && parsed.Host != ""
}

// StartEviction is no longer needed since lru.Cache manages its own memory bound.
// We keep it as a no-op to satisfy existing interfaces if any.
func (c *InternalAPIAuthClient) StartEviction(ctx context.Context) {
	_ = ctx
	// The lru.Cache will naturally bound its size to 100k items.
	// Expired entries are ignored on read and eventually evicted when space is needed.
}

const roomAuthCacheInvalidateTimeout = 1500 * time.Millisecond

// Invalidate removes a (user, room) entry from the local cache.
//
// When roomID is empty, performs a
// wildcard invalidation — evicts all cached entries for this user.  This is
// required for global permission revocations (admin demotion, account
// suspension) where the backend cannot enumerate every room the user is in.
// The LRU cache Keys() method returns up to 100 000 keys (cache capacity),
// but the linear scan is bounded and fast (string prefix match, no alloc).
func (c *InternalAPIAuthClient) Invalidate(userID, roomID string) {
	if !isValidUUID(userID) || (roomID != "" && !isValidUUID(roomID)) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), roomAuthCacheInvalidateTimeout)
	defer cancel()
	// This compatibility interface has no error result. Durable revocation
	// uses RefreshRoomAuthorization, which propagates invalidation failures.
	_ = c.invalidateRoomAuthorizationCache(ctx, userID, roomID) //nolint:errcheck // best-effort compatibility path; RefreshRoomAuthorization reports failures
}

// InvalidateRoomAuthorization removes local and shared authorization cache
// entries for (userID, roomID), or all rooms for userID when roomID is empty,
// returning any shared-store failure so durable consumers can retry.
func (c *InternalAPIAuthClient) InvalidateRoomAuthorization(ctx context.Context, userID, roomID string) error {
	if !isValidUUID(userID) || (roomID != "" && !isValidUUID(roomID)) {
		return nil
	}
	invalidateCtx, cancel := context.WithTimeout(ctx, roomAuthCacheInvalidateTimeout)
	defer cancel()
	return c.invalidateRoomAuthorizationCache(invalidateCtx, userID, roomID)
}

func (c *InternalAPIAuthClient) addLocalCacheLocked(userID, key string, entry cacheEntry) {
	userKeys := c.keysByUser[userID]
	if userKeys == nil {
		userKeys = make(map[string]struct{})
		c.keysByUser[userID] = userKeys
	}
	if _, existed := userKeys[key]; !existed {
		userKeys[key] = struct{}{}
		c.indexedCacheKeys++
	}
	c.cache.Add(key, entry)
}

func (c *InternalAPIAuthClient) removeLocalCacheLocked(userID, key string) {
	c.unindexLocked(userID, key)
	c.cache.Remove(key)
}

// unindexLocked drops key from the per-user index if the index still holds it.
func (c *InternalAPIAuthClient) unindexLocked(userID, key string) {
	userKeys := c.keysByUser[userID]
	if _, indexed := userKeys[key]; !indexed {
		return
	}
	delete(userKeys, key)
	c.indexedCacheKeys--
	if len(userKeys) == 0 {
		delete(c.keysByUser, userID)
	}
}

// unindexEvictedKey is the cache's eviction callback. The library calls it in the
// goroutine that changed the cache, which holds genMu exclusively, when a full
// cache drops its oldest entry and also for Remove and Purge. Those two leave the
// index first, so nothing is counted twice.
func (c *InternalAPIAuthClient) unindexEvictedKey(key string, _ cacheEntry) {
	userID, _, _ := strings.Cut(key, ":")
	c.unindexLocked(userID, key)
}

func (c *InternalAPIAuthClient) purgeLocalCacheLocked() {
	clear(c.keysByUser)
	c.indexedCacheKeys = 0
	c.cache.Purge()
}

// retireLocalRoomAuthorization orders targeted invalidation against cache
// reads/publication. The caller must hold genMu exclusively.
func (c *InternalAPIAuthClient) retireLocalRoomAuthorization(userID, roomID string) {
	key := userID + ":" + roomID
	if roomID != "" {
		c.callMu.Lock()
		if active := c.calls[key]; active != nil {
			active.retired = true
		}
		c.callMu.Unlock()
		c.removeLocalCacheLocked(userID, key)
		return
	}
	prefix := userID + ":"
	c.callMu.Lock()
	for candidate, active := range c.calls {
		if strings.HasPrefix(candidate, prefix) {
			active.retired = true
		}
	}
	c.callMu.Unlock()
	userKeys := c.keysByUser[userID]
	indexComplete := c.cache.Len() == c.indexedCacheKeys
	// Leave the index before removing, so the eviction callback finds nothing.
	delete(c.keysByUser, userID)
	c.indexedCacheKeys -= len(userKeys)
	if indexComplete {
		for candidate := range userKeys {
			c.cache.Remove(candidate)
		}
		return
	}
	for _, candidate := range c.cache.Keys() {
		if strings.HasPrefix(candidate, prefix) {
			c.cache.Remove(candidate)
		}
	}
}

// invalidationActive requires genMu and covers global resets, a room, and its user wildcard.
func (c *InternalAPIAuthClient) invalidationActive(userID, key string) bool {
	return c.resetsInFlight > 0 || c.invalidations[key] > 0 || c.invalidations[userID+":"] > 0
}

func (c *InternalAPIAuthClient) deleteSharedAuthKeysByPattern(ctx context.Context, pattern string, batchSize int64) error {
	iter := c.redis.Scan(ctx, 0, pattern, batchSize).Iterator()
	batch := make([]string, 0, batchSize)
	for key := range iter.Vals(ctx) {
		batch = append(batch, key)
		if int64(len(batch)) >= batchSize {
			if err := c.redis.Del(ctx, batch...).Err(); err != nil {
				return fmt.Errorf("delete shared authorization cache entry: %w", err)
			}
			batch = batch[:0]
		}
	}
	if err := iter.Err(); err != nil {
		return fmt.Errorf("scan shared authorization cache: %w", err)
	}
	if len(batch) > 0 {
		if err := c.redis.Del(ctx, batch...).Err(); err != nil {
			return fmt.Errorf("delete shared authorization cache entry: %w", err)
		}
	}
	return nil
}

// Hold a scoped admission barrier across Redis I/O, not the generation mutex.
// Refcounts keep overlapping room/user invalidations closed until all finish.
func (c *InternalAPIAuthClient) invalidateRoomAuthorizationCache(ctx context.Context, userID, roomID string) error {
	key := userID + ":" + roomID
	c.genMu.Lock()
	if c.invalidations == nil {
		c.invalidations = make(map[string]int)
	}
	c.invalidations[key]++
	c.invalidationEpoch++
	c.retireLocalRoomAuthorization(userID, roomID)
	c.genMu.Unlock()
	defer func() {
		c.genMu.Lock()
		defer c.genMu.Unlock()
		c.retireLocalRoomAuthorization(userID, roomID)
		c.invalidations[key]--
		if c.invalidations[key] == 0 {
			delete(c.invalidations, key)
		}
		if c.barrierLifted != nil {
			close(c.barrierLifted)
			c.barrierLifted = nil
		}
	}()
	if c.redis == nil {
		return nil
	}
	if roomID != "" {
		return c.redis.Del(ctx, "auth:perms:"+userID+":"+roomID).Err()
	}
	return c.deleteSharedAuthKeysByPattern(ctx, "auth:perms:"+userID+":*", 100)
}

// isValidUUID accepts only canonical lowercase hyphenated UUID strings.
// Rejects empty strings, non-UUID garbage, and non-canonical aliases
// (uppercase, 32-hex, braced, or urn:uuid:) that would alias L1/L2 cache keys.
func isValidUUID(s string) bool {
	parsed, err := uuid.Parse(s)
	return err == nil && parsed.String() == s
}

// doRequest performs the actual HTTP check against the backend.
// accepts ctx so that the request is
// cancelled when the calling goroutine's context is done (e.g. shutdown).
//
// wrapped by circuit breaker in CanJoinRoom.
//
// Only 200, 403 and 404 answer the question, so only they return a nil error and
// may be cached. Every other outcome (network or DNS error, a limiter's 429, a
// refused internal token, a 5xx) is a lookup that failed: it is retried, counts
// toward the circuit breaker and is never cached as "not a participant".
func (c *InternalAPIAuthClient) doRequest(ctx context.Context, userID, roomID string) (bool, error) {
	// wrap the caller's context with a per-call 1.5s deadline.
	// The client-level Transport timeout (3s) bounds total TCP dial + TLS + response,
	// but under concurrent load 10 goroutines × 3s each = 30 goroutine-seconds of
	// amplified latency.  A 1.5s per-call deadline aligns with P99 SLOs and creates
	// back-pressure so slow backend responses shed load instead of accumulating.
	callCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()

	params := url.Values{}
	params.Set("user_id", userID)
	params.Set("room_id", roomID)
	// the backend mounts the internal chat router under API_V1_PREFIX
	// ("/api/v1") in app/api/internal/__init__.py, so the route is
	// /api/v1/chat/check-participant — NOT /api/internal/... .
	fullURL := fmt.Sprintf("%s/api/v1/chat/check-participant?%s", c.baseURL, params.Encode())

	req, err := http.NewRequestWithContext(callCtx, http.MethodGet, fullURL, nil)
	if err != nil {
		return false, err
	}
	if c.internalAuthToken != "" {
		req.Header.Set("X-Internal-Token", c.internalAuthToken)
	}
	resp, err := authHTTPDoFunc(c.httpClient, req)
	if err != nil {
		// Network/DNS/timeout error — backend may be unavailable.
		return false, err
	}
	if resp == nil || resp.Body == nil {
		return false, fmt.Errorf("nil response from auth backend")
	}
	defer resp.Body.Close() //nolint:errcheck

	// CRITICAL FIX for socket exhaustion.
	// We must read the body to EOF to allow standard library net/http
	// to reuse the TCP connection (keep-alive). Otherwise, the connection
	// is closed and enters TIME_WAIT, quickly exhausting ephemeral ports.
	if _, err := io.Copy(io.Discard, resp.Body); err != nil {
		// Log but don't fail; connection might just be closed
		_ = err
	}

	switch resp.StatusCode {
	case http.StatusOK:
		return true, nil
	case http.StatusForbidden, http.StatusNotFound:
		// A healthy denial: do not trip the breaker.
		return false, nil
	case http.StatusUnauthorized:
		AuthFailuresTotal.WithLabelValues("backend_token_rejected").Inc()
		slog.ErrorContext(ctx, "Auth backend rejected the internal token; no room join can succeed until INTERNAL_AUTH_TOKEN matches on both services")
	}
	return false, fmt.Errorf("auth backend returned HTTP %d", resp.StatusCode)
}

// doRequestWithBreakerResult distinguishes backend failures from healthy denials.
func (c *InternalAPIAuthClient) doRequestWithBreakerResult(
	ctx context.Context,
	userID, roomID string,
) (bool, error) {
	result, err := c.cb.Execute(func() (bool, error) {
		// propagate reqErr so that failed lookups trip the breaker, while
		// denials (403, 404) are returned as success to gobreaker — they measure
		// authorization, not availability.
		allowed, reqErr := c.doRequest(ctx, userID, roomID)
		if reqErr != nil {
			return false, reqErr
		}
		return allowed, nil
	})
	if err != nil {
		return false, err
	}
	return result, nil
}

// RefreshRoomAuthorization removes the local and Redis permission entries,
// then asks the backend directly. Unlike CanJoinRoom, this never trusts L1/L2
// data. Redis deletion errors and backend failures are returned so a durable
// revocation event can be retried rather than incorrectly acknowledged.
func (c *InternalAPIAuthClient) RefreshRoomAuthorization(
	ctx context.Context,
	userID, roomID string,
) (bool, error) {
	if !isValidUUID(userID) || !isValidUUID(roomID) {
		return false, fmt.Errorf("invalid user or room id for authorization refresh")
	}

	if err := c.invalidateRoomAuthorizationCache(ctx, userID, roomID); err != nil {
		return false, fmt.Errorf("delete stale Redis room authorization: %w", err)
	}
	return c.doRequestWithBreakerResult(ctx, userID, roomID)
}

// ResetAuthorizationCache drops every L1 entry, bumps the generation so that
// in-flight backend answers from earlier generations are discarded, and removes
// the shared L2 permission entries without holding genMu across Redis I/O.
// Any failure is returned, and the caller keeps admission closed until a reset
// succeeds.
func (c *InternalAPIAuthClient) ResetAuthorizationCache(ctx context.Context) error {
	c.genMu.Lock()
	c.generation++
	c.resetsInFlight++
	c.purgeLocalCacheLocked()
	c.genMu.Unlock()
	defer func() {
		c.genMu.Lock()
		c.generation++
		c.purgeLocalCacheLocked()
		c.resetsInFlight--
		c.genMu.Unlock()
	}()
	if c.redis == nil {
		return nil
	}
	return c.deleteSharedAuthKeysByPattern(ctx, "auth:perms:*", 500)
}

// authorizationCacheGeneration snapshots the generation used by a room join.
func (c *InternalAPIAuthClient) authorizationCacheGeneration() uint64 {
	c.genMu.RLock()
	defer c.genMu.RUnlock()
	return c.generation
}

// withAuthorizationCacheGeneration keeps a reset from interleaving between the
// final generation check and committing membership based on that generation.
func (c *InternalAPIAuthClient) withAuthorizationCacheGeneration(generation uint64, commit func()) bool {
	c.genMu.RLock()
	defer c.genMu.RUnlock()
	if c.generation != generation {
		return false
	}
	commit()
	return true
}

// CanJoinRoom checks local cache, uses single-flight to prevent thundering herd,
// and calls the Python backend on cache miss.
//
// Both IDs are validated as UUIDs before cache lookup and HTTP request
// to prevent URL parameter injection via crafted WebSocket messages.
// ctx propagated to doRequest.
// It makes one lookup: a bool cannot ask the caller to try again, so an answer
// that an invalidation took back reads as false here.
func (c *InternalAPIAuthClient) CanJoinRoom(ctx context.Context, userID, roomID string) bool {
	allowed, _, _ := c.lookupRoomJoin(ctx, userID, roomID)
	return allowed
}

// CheckRoomJoin is the lookup of a join on an open socket. unavailable means a
// false answer is not a refusal: the backend could not be reached, or
// invalidations kept taking the answer back. A lookup that a targeted
// invalidation took back is repeated once that invalidation is over, so a member
// joins on the same connection. Neither case produces a cached decision.
func (c *InternalAPIAuthClient) CheckRoomJoin(ctx context.Context, userID, roomID string) (allowed, unavailable bool) {
	for lookups := 1; ; lookups++ {
		allowed, unavailable, retired := c.lookupRoomJoin(ctx, userID, roomID)
		if !retired {
			return allowed, unavailable
		}
		if lookups == maxRoomJoinLookups || !c.awaitRoomInvalidations(ctx, userID, userID+":"+roomID) {
			return false, true
		}
	}
}

// awaitRoomInvalidations waits until no targeted invalidation covers the key and
// reports whether the lookup is worth repeating. A running reset is not waited
// for: it has closed admission, and the client has to reconnect anyway.
func (c *InternalAPIAuthClient) awaitRoomInvalidations(ctx context.Context, userID, key string) bool {
	// One limit for the whole wait, however many invalidations end during it.
	waitCtx, cancel := context.WithTimeout(ctx, roomBarrierWaitLimit)
	defer cancel()
	for {
		c.genMu.Lock()
		if c.resetsInFlight > 0 {
			c.genMu.Unlock()
			return false
		}
		if !c.invalidationActive(userID, key) {
			c.genMu.Unlock()
			return ctx.Err() == nil
		}
		if c.barrierLifted == nil {
			c.barrierLifted = make(chan struct{})
		}
		lifted := c.barrierLifted
		c.genMu.Unlock()
		if !c.barrierWait(waitCtx, lifted) {
			return false
		}
	}
}

// lookupRoomJoin asks the caches and then the backend once. retired means a reset
// or an invalidation took the answer back: it is neither an allow nor a refusal.
func (c *InternalAPIAuthClient) lookupRoomJoin(ctx context.Context, userID, roomID string) (allowed, unavailable, retired bool) {
	// Reject malformed IDs before they pollute the cache or reach the backend URL.
	if !isValidUUID(userID) || !isValidUUID(roomID) {
		return false, false, false
	}

	key := userID + ":" + roomID
	generation, allowed, cached := c.cachedRoomAuthorization(ctx, userID, key)
	if cached {
		return allowed, false, false
	}
	return c.requestRoomAuthorization(ctx, userID, roomID, key, generation)
}

func (c *InternalAPIAuthClient) cachedRoomAuthorization(ctx context.Context, userID, key string) (uint64, bool, bool) {
	// 1. Fast path (L1) under the shared generation lock.
	c.genMu.RLock()
	generation := c.generation
	epoch := c.invalidationEpoch
	if c.invalidationActive(userID, key) {
		// Nothing to serve: the slow path reports the lookup as retired.
		c.genMu.RUnlock()
		return generation, false, false
	}
	entry, ok := c.cache.Get(key)
	if ok && entry.generation == generation && time.Now().Before(entry.expiresAt) {
		c.genMu.RUnlock()
		return generation, entry.allowed, true
	}
	c.genMu.RUnlock()

	if c.redis == nil {
		return generation, false, false
	}

	// 2. Shared path (L2) runs OUTSIDE genMu with a bounded timeout so resets
	// and invalidations never stall on Redis network latency.
	redisCtx, cancel := context.WithTimeout(ctx, authRedisCallTimeout)
	allowed, expiresAt, ok := c.cachedRedisRoomAuthorization(redisCtx, "auth:perms:"+key)
	cancel()
	if !ok {
		return generation, false, false
	}

	c.genMu.Lock()
	defer c.genMu.Unlock()
	// The epoch catches a targeted invalidation that both started and finished
	// during the GET: it leaves no active barrier and does not bump generation.
	if c.generation != generation || c.invalidationEpoch != epoch || c.invalidationActive(userID, key) {
		return c.generation, false, false
	}
	c.addLocalCacheLocked(userID, key, cacheEntry{
		allowed:    allowed,
		expiresAt:  expiresAt,
		generation: generation,
	})
	return generation, allowed, true
}

// cachedRedisRoomAuthorization reads a decision and its remaining lease in one
// MULTI/EXEC transaction, so a concurrent writer cannot pair an old value with a
// new TTL. Anchor expiry before the round trip: network/queue time must shorten,
// never extend, the shared lease. Invalid/unbounded leases are cache misses.
func (c *InternalAPIAuthClient) cachedRedisRoomAuthorization(
	ctx context.Context, key string,
) (bool, time.Time, bool) {
	started := time.Now()
	var value *redis.StringCmd
	var remaining *redis.DurationCmd
	_, err := c.redis.TxPipelined(ctx, func(pipe redis.Pipeliner) error {
		value = pipe.Get(ctx, key)
		remaining = pipe.PTTL(ctx, key)
		return nil
	})
	if err != nil || ctx.Err() != nil || remaining.Val() <= 0 {
		return false, time.Time{}, false
	}
	expiresAt := started.Add(min(remaining.Val(), authCacheTTL))
	if !time.Now().Before(expiresAt) {
		return false, time.Time{}, false
	}
	return value.Val() == "1", expiresAt, true
}

func (c *InternalAPIAuthClient) requestRoomAuthorization(
	ctx context.Context,
	userID, roomID, key string,
	generation uint64,
) (allowed, unavailable, retired bool) {
	// 3. Slow path: single-flight request
	// Keep the generation stable through map insertion: an older lookup cannot
	// replace a flight that was created after a reset.
	c.genMu.RLock()
	if c.generation != generation || c.invalidationActive(userID, key) {
		c.genMu.RUnlock()
		return false, false, true
	}
	c.callMu.Lock()
	if activeCall := c.calls[key]; activeCall != nil && activeCall.generation == generation && !activeCall.retired {
		c.callMu.Unlock()
		c.genMu.RUnlock()
		return c.awaitRoomAuthorization(ctx, userID, key, activeCall)
	}
	newCall := &call{done: make(chan struct{}), generation: generation}
	c.calls[key] = newCall
	c.callMu.Unlock()
	c.genMu.RUnlock()
	// Always release waiters, including on panic. A retired flight must not
	// remove a newer flight for the same key when it eventually finishes.
	defer func() {
		c.callMu.Lock()
		if c.calls[key] == newCall {
			delete(c.calls, key)
		}
		c.callMu.Unlock()
		close(newCall.done)
	}()

	// Backend failures deny this request, but are not cacheable decisions.
	allowed, authErr := c.requestBackendWithRetry(ctx, userID, roomID)
	if authErr != nil && errors.Is(ctx.Err(), context.Canceled) {
		c.genMu.Lock()
		newCall.retired = true
		c.genMu.Unlock()
		return false, false, false
	}
	newCall.unavailable = authErr != nil
	allowed, retired = c.publishRoomAuthorization(ctx, userID, key, newCall, allowed, authErr)
	return allowed, newCall.unavailable, retired
}

// requestBackendWithRetry repeats a lookup that failed because the backend could
// not answer in time. A healthy denial is not an error and is never retried, and
// neither is an open circuit breaker: that backend is already known to be down.
func (c *InternalAPIAuthClient) requestBackendWithRetry(ctx context.Context, userID, roomID string) (bool, error) {
	allowed, err := c.doRequestWithBreakerResult(ctx, userID, roomID)
	for _, delay := range c.retryDelays {
		if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, gobreaker.ErrOpenState) || errors.Is(err, gobreaker.ErrTooManyRequests) {
			break
		}
		if waitErr := c.retryWait(ctx, delay); waitErr != nil {
			break
		}
		allowed, err = c.doRequestWithBreakerResult(ctx, userID, roomID)
	}
	return allowed, err
}

// awaitRoomAuthorization joins an in-flight lookup. Its answer is accepted only
// while the waiter's context, the generation and the flight are all still current.
func (c *InternalAPIAuthClient) awaitRoomAuthorization(
	ctx context.Context,
	userID, key string,
	activeCall *call,
) (allowed, unavailable, retired bool) {
	select {
	case <-activeCall.done:
	case <-ctx.Done():
		return false, false, false
	}
	c.genMu.RLock()
	defer c.genMu.RUnlock()
	if ctx.Err() != nil {
		return false, false, false
	}
	if !c.roomFlightCurrent(userID, key, activeCall) {
		return false, false, true
	}
	return activeCall.res, activeCall.unavailable, false
}

// roomFlightCurrent requires genMu: neither a reset nor a targeted
// invalidation may have retired the flight's answer.
func (c *InternalAPIAuthClient) roomFlightCurrent(userID, key string, flight *call) bool {
	return flight.generation == c.generation && !flight.retired && !c.invalidationActive(userID, key)
}

// publishRoomAuthorization records the flight's answer for its waiters and
// caches only a successful, still-current decision in L1 and L2 without holding
// genMu across Redis network I/O.
func (c *InternalAPIAuthClient) publishRoomAuthorization(
	ctx context.Context,
	userID, key string,
	newCall *call,
	allowed bool,
	authErr error,
) (published, retired bool) {
	shouldWriteRedis := false
	c.genMu.Lock()
	if !c.roomFlightCurrent(userID, key, newCall) {
		// A reset or targeted invalidation retires the answer for this caller as well as its waiters.
		allowed = false
		retired = true
	} else if authErr == nil {
		c.addLocalCacheLocked(userID, key, cacheEntry{
			allowed:    allowed,
			expiresAt:  time.Now().Add(authCacheTTL),
			generation: newCall.generation,
		})
		shouldWriteRedis = c.redis != nil
	}
	newCall.res = allowed
	c.genMu.Unlock()

	if shouldWriteRedis {
		redisKey := "auth:perms:" + key
		val := "0"
		if allowed {
			val = "1"
		}
		redisCtx, cancel := context.WithTimeout(ctx, authRedisCallTimeout)
		setErr := c.redis.Set(redisCtx, redisKey, val, authCacheTTL).Err()
		cancel()
		c.genMu.RLock()
		stale := !c.roomFlightCurrent(userID, key, newCall)
		c.genMu.RUnlock()
		// A client-side SET error (for example a timeout) leaves the outcome
		// unknown: Redis may still apply the write after a concurrent
		// invalidation's DEL. Remove the entry then as well, so no revoked
		// decision can survive in L2; the cost is only a shared cache miss.
		if setErr != nil || stale {
			delCtx, delCancel := context.WithTimeout(context.WithoutCancel(ctx), authRedisCallTimeout)
			c.redis.Del(delCtx, redisKey)
			delCancel()
		}
	}
	return allowed, retired
}
