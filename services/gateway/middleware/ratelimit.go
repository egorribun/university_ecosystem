// Package middleware provides HTTP middleware for the API Gateway.
package middleware

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/go-redis/redis_rate/v10"
	"github.com/redis/go-redis/v9"
)

// fallbackEntry tracks in-memory request counts during Redis outages.
type fallbackEntry struct {
	count       int64
	windowStart int64 // Unix timestamp in seconds
}

const (
	defaultFallbackLimit           = 3
	defaultFallbackWindow          = int64(60)
	defaultFallbackMaxEntries      = 10_000
	defaultFallbackCleanupInterval = 5 * time.Minute
	defaultRedisCBThreshold        = 3
	defaultRedisCBCooldown         = 5 * time.Second
)

// RateLimiter provides Redis-backed rate limiting with an in-memory fallback.
type RateLimiter struct {
	client  *redis.Client
	limiter *redis_rate.Limiter
	rps     int
	burst   int

	// P0-W5-04: In-memory fallback for Redis outages.
	// Conservative limits prevent brute-force even when Redis is unavailable.
	fallbackMu       sync.Mutex
	fallbackCounters map[string]*fallbackEntry
	fallbackLimit    int   // max requests per fallbackWindowSecs
	fallbackWindow   int64 // window length in seconds
	// fallbackMaxEntries caps attacker-controlled IP/user cardinality while
	// Redis is unavailable. New keys fail closed once the cap is reached.
	fallbackMaxEntries int
	cleanupInterval    time.Duration
	cleanupMu          sync.Mutex
	cleanupStarted     bool
	cleanupClosed      bool
	cleanupCancel      context.CancelFunc
	cleanupDone        chan struct{}

	// PERF-028: Atomic circuit breaker skipping Redis during sustained outages
	// so callers fail fast to the bounded in-memory fallback instead of paying
	// a 50ms Redis timeout on every request.
	redisFailureCount atomic.Int32
	redisOpenUntil    atomic.Int64
	redisCBThreshold  int32
	redisCBCooldown   time.Duration
}

var closeRedisClientFunc = func(client *redis.Client) error {
	return client.Close()
}

// NewRateLimiter creates a new rate limiter with Redis backend.
// Fallback defaults: 3 requests / 60 s per client key.
func NewRateLimiter(ctx context.Context, redisURL string, rps, burst int) (*RateLimiter, error) {
	opt, err := redis.ParseURL(redisURL)
	if err != nil {
		return nil, err
	}

	client := redis.NewClient(opt)

	// Test connection
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	if err := client.Ping(pingCtx).Err(); err != nil {
		if closeErr := closeRedisClientFunc(client); closeErr != nil {
			return nil, fmt.Errorf("%w; failed to close Redis client: %v", err, closeErr)
		}
		return nil, err
	}

	limiter := redis_rate.NewLimiter(client)

	rateLimiter := NewFallbackRateLimiter()
	rateLimiter.client = client
	rateLimiter.limiter = limiter
	rateLimiter.rps = rps
	rateLimiter.burst = burst
	return rateLimiter, nil
}

// NewFallbackRateLimiter creates a bounded, per-instance limiter for startup
// degradation when Redis is unavailable. It deliberately uses the same
// conservative policy as the runtime Redis-error fallback.
func NewFallbackRateLimiter() *RateLimiter {
	return &RateLimiter{
		fallbackCounters:   make(map[string]*fallbackEntry),
		fallbackLimit:      defaultFallbackLimit,
		fallbackWindow:     defaultFallbackWindow,
		fallbackMaxEntries: defaultFallbackMaxEntries,
		cleanupInterval:    defaultFallbackCleanupInterval,
	}
}

// GetClient returns the underlying redis client.
func (rl *RateLimiter) GetClient() *redis.Client {
	return rl.client
}

// inMemoryAllow checks the in-memory fallback counter.
// Returns true if the request is allowed, false if the client is over the limit.
// Stale windows are reset on access — no background goroutine required.
func (rl *RateLimiter) inMemoryAllow(key string) bool {
	now := time.Now().Unix()
	rl.fallbackMu.Lock()
	defer rl.fallbackMu.Unlock()
	if rl.fallbackCounters == nil {
		rl.fallbackCounters = make(map[string]*fallbackEntry)
	}
	window := rl.fallbackWindow
	if window <= 0 {
		window = defaultFallbackWindow
	}

	entry, ok := rl.fallbackCounters[key]
	if !ok {
		maxEntries := rl.fallbackMaxEntries
		if maxEntries <= 0 {
			maxEntries = defaultFallbackMaxEntries
		}
		if len(rl.fallbackCounters) >= maxEntries {
			rl.evictFallbackEntriesLocked(key, now, window, maxEntries)
		}
		if len(rl.fallbackCounters) >= maxEntries {
			return false
		}
		rl.fallbackCounters[key] = &fallbackEntry{count: 1, windowStart: now}
		return true
	}
	if (now - entry.windowStart) >= window {
		// Existing expired window — reset without increasing cardinality.
		rl.fallbackCounters[key] = &fallbackEntry{count: 1, windowStart: now}
		return true
	}
	entry.count++
	return entry.count <= int64(rl.fallbackLimit)
}

func (rl *RateLimiter) evictFallbackEntriesLocked(key string, now, window int64, maxEntries int) {
	isUserKey := strings.HasPrefix(key, "user:")
	var oldestIPKey string
	var oldestIPStart int64
	for existingKey, existingEntry := range rl.fallbackCounters {
		if (now - existingEntry.windowStart) >= window {
			delete(rl.fallbackCounters, existingKey)
			continue
		}
		if isUserKey && strings.HasPrefix(existingKey, "ip:") {
			if oldestIPKey == "" || existingEntry.windowStart < oldestIPStart {
				oldestIPKey = existingKey
				oldestIPStart = existingEntry.windowStart
			}
		}
	}
	if len(rl.fallbackCounters) >= maxEntries && oldestIPKey != "" {
		delete(rl.fallbackCounters, oldestIPKey)
	}
}

func (rl *RateLimiter) applyInMemoryFallback(c *gin.Context, key string) bool {
	if rl.inMemoryAllow(key) {
		return true
	}
	c.Header("Retry-After", strconv.FormatInt(rl.fallbackWindow, 10))
	c.AbortWithStatusJSON(http.StatusTooManyRequests, gin.H{
		"error":       "rate_limit_exceeded",
		"retry_after": rl.fallbackWindow,
	})
	return false
}

// startFallbackCleanup launches a background goroutine that periodically
// removes expired entries from fallbackCounters, preventing unbounded map growth
// during sustained Redis outages with rotating client IPs.
// RZ-W18-03 (audit 2026-03-23 Wave 18): without this, the map grows without bound
// because inMemoryAllow() only resets entries on access — entries for clients that
// stop sending requests are never removed.
func (rl *RateLimiter) startFallbackCleanup(ctx context.Context) {
	rl.cleanupMu.Lock()
	defer rl.cleanupMu.Unlock()
	if rl.cleanupStarted || rl.cleanupClosed {
		return
	}
	rl.cleanupStarted = true
	cleanupCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	rl.cleanupCancel = cancel
	rl.cleanupDone = done
	interval := rl.cleanupInterval
	if interval <= 0 {
		interval = defaultFallbackCleanupInterval
	}
	window := rl.fallbackWindow
	if window <= 0 {
		window = defaultFallbackWindow
	}
	go rl.runFallbackCleanup(cleanupCtx, done, interval, window)
}

func (rl *RateLimiter) runFallbackCleanup(ctx context.Context, done chan struct{}, interval time.Duration, window int64) {
	defer close(done)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			rl.fallbackMu.Lock()
			now := time.Now().Unix()
			for key, entry := range rl.fallbackCounters {
				if now-entry.windowStart >= window*2 {
					delete(rl.fallbackCounters, key)
				}
			}
			rl.fallbackMu.Unlock()
		}
	}
}

// Close stops the fallback cleanup worker and releases the Redis client.
// Callers should invoke it during service shutdown; tests use it to make the
// lifecycle contract observable to goleak.
func (rl *RateLimiter) Close() error {
	rl.cleanupMu.Lock()
	rl.cleanupClosed = true
	cancel := rl.cleanupCancel
	done := rl.cleanupDone
	rl.cleanupCancel = nil
	rl.cleanupDone = nil
	rl.cleanupMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
	if rl.client != nil {
		return rl.client.Close()
	}
	return nil
}

// Middleware returns a Gin middleware for rate limiting.
func (rl *RateLimiter) Middleware(ctx context.Context) gin.HandlerFunc {
	// RZ-W18-03: start the fallback map cleanup goroutine.
	rl.startFallbackCleanup(ctx)
	return rl.handleMiddleware
}

func (rl *RateLimiter) handleMiddleware(c *gin.Context) {
	// PERF-23-02 (audit 2026-03-25 Wave 23): Exempt health/readiness probes
	// from rate limiting. During Redis outage the 3 req/60s fallback would
	// block Kubernetes liveness probes → pod restarts → cascading failure.
	if isHealthProbe(c.Request.Method, c.Request.URL.Path) || isPublicStaticRead(c.Request) {
		c.Next()
		return
	}

	// The front-door gate is always IP-keyed and runs before route auth.
	// Keep its existing limit in force while authenticated requests also
	// consume a separate, verified per-user bucket after JWT validation.
	rl.allow(c.Request.Context(), c, rl.getClientIPKey(c))
}

// AuthenticatedMiddleware adds a per-user rate limit after Validate or Optional
// has verified the token and session. Requests without the verified auth context
// continue under the pre-auth IP gate only.
func (rl *RateLimiter) AuthenticatedMiddleware(ctx context.Context) gin.HandlerFunc {
	rl.startFallbackCleanup(ctx)
	return rl.handleAuthenticatedMiddleware
}

func (rl *RateLimiter) handleAuthenticatedMiddleware(c *gin.Context) {
	if isHealthProbe(c.Request.Method, c.Request.URL.Path) {
		c.Next()
		return
	}

	userIDRaw, exists := c.Get("user_id")
	userID, isString := userIDRaw.(string)
	claimsRaw, hasClaims := c.Get("claims")
	claims, claimsOK := claimsRaw.(*Claims)
	if !exists || !isString || userID == "" || !hasClaims || !claimsOK || claims == nil || claims.UserID != userID {
		c.Next()
		return
	}

	rl.allow(c.Request.Context(), c, "user:"+userID)
}

func (rl *RateLimiter) isRedisCircuitOpen(now time.Time) bool {
	openUntil := rl.redisOpenUntil.Load()
	return openUntil > 0 && now.UnixNano() < openUntil
}

func (rl *RateLimiter) recordRedisSuccess() {
	rl.redisFailureCount.Store(0)
	rl.redisOpenUntil.Store(0)
}

func (rl *RateLimiter) recordRedisFailure(now time.Time) {
	threshold := rl.redisCBThreshold
	if threshold <= 0 {
		threshold = defaultRedisCBThreshold
	}
	if rl.redisFailureCount.Add(1) >= threshold {
		cooldown := rl.redisCBCooldown
		if cooldown <= 0 {
			cooldown = defaultRedisCBCooldown
		}
		rl.redisOpenUntil.Store(now.Add(cooldown).UnixNano())
	}
}

func (rl *RateLimiter) allow(reqCtx context.Context, c *gin.Context, key string) {
	if rl.limiter == nil || rl.isRedisCircuitOpen(time.Now()) {
		if rl.applyInMemoryFallback(c, key) {
			c.Next()
		}
		return
	}

	// PERF-06 (audit 2026-03-04): Apply a tight deadline on the Redis call.
	// Without a timeout a slow/overloaded Redis server blocks the Gin goroutine
	// indefinitely, cascading into a connection exhaustion outage.
	rCtx, cancel := context.WithTimeout(reqCtx, 50*time.Millisecond)
	defer cancel()

	// Apply rate limit
	res, err := rl.limiter.Allow(rCtx, key, redis_rate.Limit{
		Rate:   rl.rps,
		Burst:  rl.burst,
		Period: time.Second,
	})
	if err != nil {
		rl.recordRedisFailure(time.Now())
		// P0-W5-04: Redis failure — apply in-memory fallback instead of fail-open.
		// Without this, any Redis outage completely disables rate limiting and
		// enables unlimited brute-force on auth endpoints.
		if rl.applyInMemoryFallback(c, key) {
			c.Next()
		}
		return
	}
	rl.recordRedisSuccess()

	// Set standard IETF draft RateLimit headers (MOD-8)
	c.Header("RateLimit-Limit", strconv.Itoa(rl.rps))
	c.Header("RateLimit-Remaining", strconv.Itoa(res.Remaining))
	// ResetAfter is a time.Duration, we need to add it to current time for Reset header
	resetAt := time.Now().Add(res.ResetAfter)
	c.Header("RateLimit-Reset", strconv.FormatInt(resetAt.Unix(), 10))
	c.Header("RateLimit-Policy", fmt.Sprintf("%d;w=1", rl.rps)) // One-second steady rate; burst capacity is configured separately.

	if res.Allowed == 0 {
		// Round up to whole seconds so a positive sub-second wait never asks
		// the caller to retry immediately. Keep the header and JSON delay equal.
		retryAfterSeconds := int64(math.Ceil(res.RetryAfter.Seconds()))
		c.Header("Retry-After", strconv.FormatInt(retryAfterSeconds, 10))
		c.AbortWithStatusJSON(http.StatusTooManyRequests, gin.H{
			"error":       "rate limit exceeded",
			"retry_after": retryAfterSeconds,
		})
		return
	}

	c.Next()
}

func hasUnsafePathSegments(p string) bool {
	if p == "" || strings.ContainsRune(p, 0) || strings.Contains(p, "\\") || strings.Contains(p, "//") {
		return true
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "." || seg == ".." {
			return true
		}
	}
	return false
}

// isPublicStaticRead reports whether a request is an anonymous GET or HEAD for the
// backend's public static tree. The backend exempts the same reads from its own
// limiter (app/core/ratelimit: _is_static_like_path), and the gateway now relays
// them for AUD-373. Without this exemption a campus NAT sharing one client IP
// would throttle image loads that the backend itself never limits.
func isPublicStaticRead(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	if hasUnsafePathSegments(r.URL.Path) {
		return false
	}
	return strings.HasPrefix(r.URL.Path, "/static/") && r.URL.Path != "/static/"
}

// isHealthProbe returns true only for GET/HEAD requests to the exact
// gateway-served Kubernetes liveness/readiness probe paths.
func isHealthProbe(method, p string) bool {
	if method != http.MethodGet && method != http.MethodHead {
		return false
	}
	if hasUnsafePathSegments(p) {
		return false
	}
	return p == "/health" || p == "/health/ready" || p == "/health/live"
}

// getClientKey returns a unique key for rate limiting based on IP or user.
func (rl *RateLimiter) getClientKey(c *gin.Context) string {
	// TD-W5-04: Safe type assertion — avoid panic if context value has unexpected type.
	if userIDRaw, exists := c.Get("user_id"); exists {
		if userID, ok := userIDRaw.(string); ok && userID != "" {
			return "user:" + userID
		}
	}

	// Fall back to IP address.
	// We rely on Gin's ClientIP() which is safer and respects TrustedProxies.
	// Manual parsing of X-Forwarded-For is insecure as it's easily spoofable.
	return rl.getClientIPKey(c)
}

func (rl *RateLimiter) getClientIPKey(c *gin.Context) string {
	// Gin's ClientIP() respects the configured TrustedProxies chain; do not
	// parse X-Forwarded-For directly because clients can spoof that header.
	return "ip:" + c.ClientIP()
}
