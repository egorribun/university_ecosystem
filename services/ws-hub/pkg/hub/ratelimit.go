package hub

// ratelimit.go — per-IP token-bucket rate limiter for WebSocket upgrades.
//
// Why token-bucket and not a simple counter?
// A counter-per-window allows an attacker to burst window_size requests at the
// _boundary_ of each window (classic boundary-burst attack).  Token-bucket
// refills continuously, so the effective burst is bounded to the bucket
// capacity regardless of timing.  This is the same algorithm used by
// iptables/nftables LIMIT and nginx limit_req.
//
// Zero external dependencies — uses only sync.Map and time.

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// wsUpgradeBucket tracks token state for one IP address..
type wsUpgradeBucket struct {
	mu       sync.Mutex
	tokens   float64
	lastRefr time.Time
	retired  bool // guarded by mu; stale map readers must retry
}

// allowCurrent consumes a token when one is available; capacity is the max
// burst and ratePerSec the refill rate. It serializes admission with
// retirement: a caller holding a stale sync.Map pointer retries against the
// current bucket instead of consuming an orphaned budget.
func (b *wsUpgradeBucket) allowCurrent(capacity, ratePerSec float64) (bool, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.retired {
		return false, true
	}

	now := time.Now()
	// Refill tokens proportional to elapsed time.
	elapsed := now.Sub(b.lastRefr).Seconds()
	b.lastRefr = now
	b.tokens = min(capacity, b.tokens+elapsed*ratePerSec)

	if b.tokens < 1 {
		return false, false
	}
	b.tokens--
	return true, false
}

const (
	defaultMaxWSUpgradeBuckets = 65536
	// wsUpgradeEvictionSample bounds the work a new IP does when the bucket
	// table is full: the least recently refilled of at most this many buckets
	// is evicted (approximate LRU), so admission stays O(1) under IP spraying.
	wsUpgradeEvictionSample = 16
)

// WSUpgradeRateLimiter holds per-IP buckets and runs periodic GC.
type WSUpgradeRateLimiter struct {
	buckets     sync.Map      // map[string]*wsUpgradeBucket
	insertMu    sync.Mutex    // serializes new-entry insertion and capacity eviction; taken before any bucket mu
	bucketCount atomic.Int64  // buckets stored and not yet deleted
	maxBuckets  int           // maximum distinct IP buckets (defaults to defaultMaxWSUpgradeBuckets)
	capacity    float64       // max burst (initial tokens)
	ratePerSec  float64       // steady-state refill rate
	idleTimeout time.Duration // GC: remove buckets idle longer than this
	stopGC      chan struct{}
	stopOnce    sync.Once
	gcDone      chan struct{}
	gcInterval  time.Duration
}

// NewWSUpgradeRateLimiter creates a limiter.
// capacity:   max burst (e.g. 10 → allow 10 upgrades in a burst)
// windowSec:  replenishment window (e.g. 60 → full refill in 60 s, i.e. 1/6 tok/s).
func NewWSUpgradeRateLimiter(capacity int, windowSec int) *WSUpgradeRateLimiter {
	l := &WSUpgradeRateLimiter{
		maxBuckets:  defaultMaxWSUpgradeBuckets,
		capacity:    float64(capacity),
		ratePerSec:  float64(capacity) / float64(windowSec),
		idleTimeout: 5 * time.Minute,
		stopGC:      make(chan struct{}),
		gcDone:      make(chan struct{}),
		gcInterval:  time.Minute,
	}
	l.startGC()
	return l
}

func (l *WSUpgradeRateLimiter) startGC() {
	startTrackedGoroutine(l.gcLoop, func() {
		if l.gcDone != nil {
			close(l.gcDone)
		}
	})
}

func (l *WSUpgradeRateLimiter) effectiveMaxBuckets() int {
	if l.maxBuckets > 0 {
		return l.maxBuckets
	}
	return defaultMaxWSUpgradeBuckets
}

// Allow returns true if the request from ip should be permitted.
func (l *WSUpgradeRateLimiter) Allow(ip string) bool {
	return l.allowFromBucket(ip, l.bucketFor(ip))
}

func (l *WSUpgradeRateLimiter) bucketFor(ip string) *wsUpgradeBucket {
	if raw, ok := l.buckets.Load(ip); ok {
		return raw.(*wsUpgradeBucket)
	}
	return l.createBucketFor(ip)
}

func (l *WSUpgradeRateLimiter) createBucketFor(ip string) *wsUpgradeBucket {
	l.insertMu.Lock()
	defer l.insertMu.Unlock()
	if raw, ok := l.buckets.Load(ip); ok {
		return raw.(*wsUpgradeBucket)
	}
	// Memory stays bounded without locking out new clients: once the table is
	// full, a new IP replaces an approximately least-recently-used bucket
	// instead of being rejected before authentication.
	if l.bucketCount.Load() >= int64(l.effectiveMaxBuckets()) {
		l.evictLeastRecentlyUsedLocked()
	}
	candidate := &wsUpgradeBucket{
		tokens:   l.capacity,
		lastRefr: time.Now(),
	}
	l.buckets.Store(ip, candidate)
	l.bucketCount.Add(1)
	return candidate
}

// evictLeastRecentlyUsedLocked retires the least recently refilled bucket
// among a bounded sample. The caller holds insertMu; lock order is insertMu
// before bucket mu, and the GC path never takes insertMu.
func (l *WSUpgradeRateLimiter) evictLeastRecentlyUsedLocked() {
	var victimKey any
	var victim *wsUpgradeBucket
	var victimSeen time.Time
	sampled := 0
	l.buckets.Range(func(k, v any) bool {
		b := v.(*wsUpgradeBucket)
		b.mu.Lock()
		seen := b.lastRefr
		b.mu.Unlock()
		if victim == nil || seen.Before(victimSeen) {
			victimKey, victim, victimSeen = k, b, seen
		}
		sampled++
		return sampled < wsUpgradeEvictionSample
	})
	if victim == nil {
		// Concurrent GC already removed every entry; nothing to evict.
		return
	}
	victim.mu.Lock()
	defer victim.mu.Unlock()
	victim.retired = true
	if l.buckets.CompareAndDelete(victimKey, victim) {
		l.bucketCount.Add(-1)
	}
}

// allowFromBucket also handles a bucket retired after the initial map lookup.
func (l *WSUpgradeRateLimiter) allowFromBucket(ip string, bucket *wsUpgradeBucket) bool {
	for {
		allowed, retired := bucket.allowCurrent(l.capacity, l.ratePerSec)
		if !retired {
			return allowed
		}
		bucket = l.bucketFor(ip)
	}
}

// expireBucket holds the same lock used by admission through map removal.
// CompareAndDelete cannot remove a replacement encountered by a stale sweep.
func (l *WSUpgradeRateLimiter) expireBucket(key any, b *wsUpgradeBucket, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if now.Sub(b.lastRefr) > l.idleTimeout {
		b.retired = true
		if l.buckets.CompareAndDelete(key, b) {
			l.bucketCount.Add(-1)
		}
	}
}

// Stop terminates the GC goroutine.  Call this during hub shutdown.
func (l *WSUpgradeRateLimiter) Stop() {
	l.stopOnce.Do(func() { close(l.stopGC) })
	if l.gcDone != nil {
		<-l.gcDone
	}
}

// gcLoop removes stale buckets every minute to prevent unbounded memory growth.
func (l *WSUpgradeRateLimiter) gcLoop() {
	interval := l.gcInterval
	if interval == 0 {
		interval = time.Minute
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			now := time.Now()
			l.buckets.Range(func(k, v any) bool {
				l.expireBucket(k, v.(*wsUpgradeBucket), now)
				return true
			})
		case <-l.stopGC:
			return
		}
	}
}

// isTrustedProxy returns true if ip matches an exact entry in the set or falls
// within any of the CIDR ranges.
func isTrustedProxy(ip net.IP, exact map[string]struct{}, cidrs []*net.IPNet) bool {
	if _, ok := exact[ip.String()]; ok {
		return true
	}
	for _, cidr := range cidrs {
		if cidr.Contains(ip) {
			return true
		}
	}
	return false
}

// RealIP extracts the real client IP from the X-Forwarded-For chain or falls
// back to RemoteAddr.
//
// P-03 (audit 2026-03-08): O(1) map lookup instead of O(N) slice scan.
// PERF-04 (audit Wave 11): proper right-to-left XFF chain traversal for
// CDN → Cloudflare → ingress → pod deployments.  The XFF list is ordered
// oldest→newest (client first, each proxy appends).  We walk right-to-left,
// skipping trusted proxies, and return the first untrusted IP — the real client.
// CIDR-based trust is supported via the cidrs parameter.
//
// Call site: pass cfg.TrustedProxiesSet and cfg.TrustedCIDRs.
func RealIP(r *http.Request, trustedProxies map[string]struct{}, cidrs []*net.IPNet) string {
	remoteIP, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		remoteIP = r.RemoteAddr
	}

	parsedRemote := net.ParseIP(remoteIP)
	if parsedRemote == nil || !isTrustedProxy(parsedRemote, trustedProxies, cidrs) {
		// Immediate caller is not a trusted proxy — it IS the client.
		return remoteIP
	}

	// Multiple header fields form one ordered chain; inspecting only the first
	// would let a client-supplied field hide a later proxy-appended address.
	xff := strings.Join(r.Header.Values("X-Forwarded-For"), ",")
	if xff == "" {
		return remoteIP
	}

	// Split all IPs in the chain (oldest→newest left→right).
	parts := strings.Split(xff, ",")

	// Walk right-to-left: skip trusted proxies; return first untrusted entry.
	for i := len(parts) - 1; i >= 0; i-- {
		ip := net.ParseIP(strings.TrimSpace(parts[i]))
		if ip == nil {
			// Malformed or empty hop — stop here to avoid spoofing via injection.
			break
		}
		if !isTrustedProxy(ip, trustedProxies, cidrs) {
			return ip.String()
		}
	}

	// All XFF entries were trusted — RemoteAddr is the safe fallback.
	return remoteIP
}

// LOW-W19: custom min() removed — Go 1.21+ provides min() as a builtin that
// works on all ordered types.  Defining it here shadowed the builtin and would
// cause a compile error with Go 1.21 toolchains that treat redeclared builtins
// as errors in some linter configurations.
