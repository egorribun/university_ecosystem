package middleware

import (
	"context"
	cryptorand "crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	lru "github.com/hashicorp/golang-lru/v2"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/redis/go-redis/v9"

	"github.com/university-ecosystem/services/pkg/logging"
)

var errRevocationStoreUnavailable = errors.New("session revocation store unavailable")

// temporal guards for JWT iat claim.
// WithIssuedAt() in golang-jwt/v5 only rejects tokens issued in the future
// (up to clock-skew tolerance). It does NOT reject tokens that are unreasonably
// old — a token issued before the service existed, for example, would still
// pass signature verification. These constants bound both directions.
const (
	// DefaultJWTAudience must match app/core/config/mixins/jwt_settings.py.
	DefaultJWTAudience            = "university-ecosystem-api"
	DefaultJWTIssuer              = "university-ecosystem"
	defaultJWKSRefreshInterval    = 5 * time.Minute
	minJWKSRefreshInterval        = time.Second
	maxJWKSRefreshInterval        = 24 * time.Hour
	jwtMaxClockSkew               = 5 * time.Minute
	jwtMaxTokenAge                = 24 * time.Hour
	revocationHealthCheckInterval = 500 * time.Millisecond
	revocationHealthCheckTimeout  = 100 * time.Millisecond
	minXFetchDelta                = 5 * time.Millisecond
	defaultXFetchDelta            = 5 * time.Millisecond
)

// AccessTokenCookieName is the canonical cookie name shared between the
// Go gateway and the Python backend. Must match the Python setting
// `ACCESS_TOKEN_COOKIE_NAME` (currently "access_token_v2").
const AccessTokenCookieName = "access_token_v2"

// boundedJWKSRefreshInterval matches the file-processor trust boundary so the
// maximum last-known-good window cannot grow without bound from configuration.
func boundedJWKSRefreshInterval(interval time.Duration) time.Duration {
	if interval <= 0 {
		return defaultJWKSRefreshInterval
	}
	if interval < minJWKSRefreshInterval {
		return minJWKSRefreshInterval
	}
	if interval > maxJWKSRefreshInterval {
		return maxJWKSRefreshInterval
	}
	return interval
}

// scheduledJWKSRefreshInterval bounds the poll cadence to the same maximum
// used by snapshot freshness while preserving shorter configured intervals.
func scheduledJWKSRefreshInterval(interval time.Duration) time.Duration {
	if interval <= 0 {
		return defaultJWKSRefreshInterval
	}
	if interval > maxJWKSRefreshInterval {
		return maxJWKSRefreshInterval
	}
	return interval
}

// jwksSnapshotMaxAge keeps a retired signing key trusted for at most one
// bounded refresh interval plus the maximum accepted JWT lifetime and skew.
func jwksSnapshotMaxAge(refreshInterval time.Duration) time.Duration {
	return boundedJWKSRefreshInterval(refreshInterval) + jwtMaxTokenAge + jwtMaxClockSkew
}

// L1CacheConfig holds configuration for the local cache layer.
type L1CacheConfig struct {
	MaxSize int           // Maximum number of entries (default: 10000)
	TTL     time.Duration // Time-to-live for cached entries (default: 30s)
}

// DefaultL1CacheConfig returns sensible defaults for L1 cache.
func DefaultL1CacheConfig() L1CacheConfig {
	return L1CacheConfig{
		MaxSize: 10000,
		TTL:     30 * time.Second,
	}
}

// cacheEntry represents a local cache entry with creation time and measured
// recompute cost for XFetch probabilistic early refresh.
type cacheEntry struct {
	exists   bool
	storedAt time.Time     // timestamp for probabilistic early refresh
	delta    time.Duration // measured Redis compute duration for XFetch
}

// rsaKeySet is an immutable map of public keys published by the backend JWKS
// endpoint. It is stored inside rsaKeySnapshot and never mutated after publish.
type rsaKeySet map[string]*rsa.PublicKey

// rsaKeySnapshot keeps the verification keys and their successful-fetch time in
// one atomic publication. Readers never combine keys and freshness from
// different refresh attempts.
type rsaKeySnapshot struct {
	keys      rsaKeySet
	fetchedAt time.Time
}

// JWTMiddleware validates JWT tokens (HS256 and RS256).
type JWTMiddleware struct {
	secret   []byte
	audience string
	issuer   string
	// jwksConfigured records that the deployment selected JWKS-backed RS256
	// verification, even before the first successful refresh.  It must be set
	// synchronously when the refresher starts so a transient JWKS outage cannot
	// make the parser fall back to HS256. A configured PEM remains a bootstrap
	// snapshot only while it is fresh; authentication fails closed without a
	// usable bootstrap snapshot.
	jwksConfigured atomic.Bool
	// jwksFreshnessLimit bounds last-known-good key trust during endpoint outages.
	jwksFreshnessLimit atomic.Int64
	// jwksTLSConfig carries the SPIFFE client identity for same-origin internal
	// JWKS fetches. It is installed before the refresher goroutine starts.
	jwksTLSConfig *tls.Config
	// jwksSnapshot is the authoritative, coherent keys-plus-freshness publication.
	jwksSnapshot atomic.Pointer[rsaKeySnapshot]
	// rsaKeys is a compatibility mirror for existing observability/test callers.
	rsaKeys atomic.Pointer[rsaKeySet]
	// rsaPublicKey is a compatibility fallback for callers/tests that configure
	// a single PEM key directly. JWKS authentication reads only jwksSnapshot.
	rsaPublicKey atomic.Pointer[rsa.PublicKey] // atomic for JWKS hot-reload safety
	// redisMu guards redis: a middleware built while Redis was down receives its
	// client later, from InstallRevocationClient.
	redisMu sync.RWMutex
	redis   *redis.Client
	l1cache *lru.Cache[string, cacheEntry]
	l1TTL   time.Duration // PERF-31-02: TTL for XFetch jitter calculation
	// listenOnceFunc is an internal seam for deterministic goroutine-failure
	// testing. Production instances leave it nil and call listenOnce directly.
	listenOnceFunc func(context.Context)
	revocationWG   sync.WaitGroup
	jwksWG         sync.WaitGroup
}

// Wait blocks until the background revocation listener and JWKS refresher
// goroutines owned by this middleware have exited.
func (m *JWTMiddleware) Wait() {
	m.revocationWG.Wait()
	m.jwksWG.Wait()
}

var (
	httpDoFunc = func(client *http.Client, request *http.Request) (*http.Response, error) {
		return client.Do(request)
	}
	cryptoRandReadFunc               = cryptorand.Read
	xfetchRandFunc                   = xfetchRandomFloat64
	xfetchState                      atomic.Uint64
	revocationHealthySessionDuration = 1 * time.Second
	parseJWTClaimsFunc               = func(
		parser *jwt.Parser,
		tokenString string,
		claims jwt.Claims,
		keyFunc jwt.Keyfunc,
	) (*jwt.Token, error) {
		return parser.ParseWithClaims(tokenString, claims, keyFunc)
	}
	closePubSubFunc = func(pubsub *redis.PubSub) error {
		return pubsub.Close()
	}
	pubSubChannelFunc = func(pubsub *redis.PubSub) <-chan *redis.Message {
		return pubsub.Channel()
	}
	l1Hits = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gateway_l1_cache_hits_total",
		Help: "Total number of Gateway L1 cache hits",
	})
	l1Misses = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gateway_l1_cache_misses_total",
		Help: "Total number of Gateway L1 cache misses",
	})
	l1Evictions = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gateway_l1_cache_evictions_total",
		Help: "Total number of Gateway L1 cache evictions",
	})
	redisErrors = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gateway_redis_errors_total",
		Help: "Total number of Redis errors during session verification",
	})
	// Track revocation listener disconnects for alerting.
	revocationListenerDisconnects = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gateway_revocation_listener_disconnects_total",
		Help: "Total number of Redis pubsub disconnects in revocation listener",
	})
	metricsRegistered sync.Once
)

func init() {
	xfetchState.Store(newXFetchSeed())
}

func newXFetchSeed() uint64 {
	var seedBytes [8]byte
	if _, err := cryptoRandReadFunc(seedBytes[:]); err != nil {
		return 0x243f6a8885a308d3
	}
	return binary.BigEndian.Uint64(seedBytes[:])
}

// xfetchRandomFloat64 supplies lock-free, syscall-free uniform [0, 1) jitter
// for XFetch probabilistic cache refresh without importing math/rand.
func xfetchRandomFloat64() float64 {
	z := xfetchState.Add(0x9e3779b97f4a7c15)
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	z = z ^ (z >> 31)
	const mantissaBits = 53
	const mantissaScale = float64(uint64(1) << mantissaBits)
	return float64(z>>(64-mantissaBits)) / mantissaScale
}

// secureRandomFloat64 supplies jitter without the weak PRNG flagged by SAST.
// Jitter is not a security token; the deterministic midpoint fallback only
// preserves bounded backoff behavior if the OS entropy source is unavailable.
func secureRandomFloat64() float64 {
	var randomBytes [8]byte
	if _, err := cryptoRandReadFunc(randomBytes[:]); err != nil {
		return 0.5
	}
	const mantissaBits = 53
	const mantissaScale = float64(uint64(1) << mantissaBits)
	return float64(binary.BigEndian.Uint64(randomBytes[:])>>(64-mantissaBits)) / mantissaScale
}

var verifySessionFunc = func(
	middleware *JWTMiddleware,
	ctx context.Context,
	sessionID string,
	failSecure bool,
) (bool, bool, error) {
	return middleware.verifySession(ctx, sessionID, failSecure)
}

// Claims represents JWT claims
// Email removed from claims. Including email in the
// JWT body means it is base64-decoded by every proxy, CDN edge, and log aggregator
// that handles the token — a GDPR Article 25 (Privacy by Design) violation.
// The gateway only needs UserID, Role and IsActive for routing; if email is
// required in a handler, fetch it from the user-service cache via UserID.
type Claims struct {
	jwt.RegisteredClaims
	UserID   string `json:"sub"`
	Role     string `json:"role,omitempty"`
	IsActive bool   `json:"is_active,omitempty"`
	TenantID string `json:"tenant_id,omitempty"`
}

// storeRSAKeys publishes a complete key snapshot with its fetch time. The
// legacy atomic mirrors remain available to existing callers, but JWKS
// authentication reads only jwksSnapshot.
func (m *JWTMiddleware) storeRSAKeys(keys rsaKeySet) {
	m.storeRSAKeysAt(keys, time.Now().UTC())
}

func (m *JWTMiddleware) storeRSAKeysAt(keys rsaKeySet, fetchedAt time.Time) {
	if len(keys) == 0 {
		return
	}
	immutableKeys := make(rsaKeySet, len(keys))
	for kid, key := range keys {
		immutableKeys[kid] = key
	}
	snapshot := &rsaKeySnapshot{keys: immutableKeys, fetchedAt: fetchedAt.UTC()}
	m.jwksSnapshot.Store(snapshot)
	m.rsaKeys.Store(&snapshot.keys)
	if key, ok := snapshot.keys[""]; ok {
		m.rsaPublicKey.Store(key)
		return
	}
	for _, key := range snapshot.keys {
		m.rsaPublicKey.Store(key)
		break
	}
}

func (m *JWTMiddleware) rsaConfigured() bool {
	return m.jwksConfigured.Load() || m.rsaKeys.Load() != nil || m.rsaPublicKey.Load() != nil
}

func rsaKeySetsEqual(left, right rsaKeySet) bool {
	if len(left) != len(right) {
		return false
	}
	for kid, leftKey := range left {
		rightKey, ok := right[kid]
		if !ok || leftKey == nil || rightKey == nil || !leftKey.Equal(rightKey) {
			return false
		}
	}
	return true
}

// NewJWTMiddlewareWithConfig creates a new JWT middleware with custom L1 cache settings.
// The default issuer matches the backend's local JWT_ISSUER setting.
// rsaPublicKeyPEM is optional; when non-empty, RS256 tokens are accepted using
// the given PEM-encoded RSA public key alongside HS256 tokens.
func NewJWTMiddlewareWithConfig(secret, rsaPublicKeyPEM string, redisClient *redis.Client, config L1CacheConfig, audiences ...string) *JWTMiddleware {
	audience := DefaultJWTAudience
	if len(audiences) > 1 {
		panic("gateway: at most one JWT audience may be configured")
	}
	if len(audiences) == 1 {
		audience = strings.TrimSpace(audiences[0])
		if audience == "" {
			panic("gateway: JWT audience must not be blank")
		}
	}

	return NewJWTMiddlewareWithConfigAndIssuer(secret, rsaPublicKeyPEM, redisClient, config, audience, DefaultJWTIssuer)
}

// isJWTIssuerStripWhitespace matches the fixed whitespace set used by Python str.strip.
func isJWTIssuerStripWhitespace(r rune) bool {
	return r >= '\u0009' && r <= '\u000d' ||
		r >= '\u001c' && r <= '\u0020' ||
		r == '\u0085' || r == '\u00a0' || r == '\u1680' ||
		r >= '\u2000' && r <= '\u200a' ||
		r == '\u2028' || r == '\u2029' || r == '\u202f' ||
		r == '\u205f' || r == '\u3000'
}

// TrimJWTIssuerWhitespace trims the fixed whitespace set used by Python str.strip.
func TrimJWTIssuerWhitespace(issuer string) string {
	return strings.TrimFunc(issuer, isJWTIssuerStripWhitespace)
}

// NewJWTMiddlewareWithConfigAndIssuer creates a JWT middleware bound to the
// audience and issuer explicitly supplied by gateway configuration.
func NewJWTMiddlewareWithConfigAndIssuer(secret, rsaPublicKeyPEM string, redisClient *redis.Client, config L1CacheConfig, audience, issuer string) *JWTMiddleware {
	audience = strings.TrimSpace(audience)
	if audience == "" {
		panic("gateway: JWT audience must not be blank")
	}
	issuer = TrimJWTIssuerWhitespace(issuer)
	if issuer == "" {
		panic("gateway: JWT issuer must not be blank")
	}
	if utf8.RuneCountInString(issuer) > 512 || strings.IndexFunc(issuer, func(r rune) bool { return r < 0x20 }) >= 0 {
		panic("gateway: JWT issuer contains invalid characters")
	}

	metricsRegistered.Do(func() {
		prometheus.MustRegister(l1Hits, l1Misses, l1Evictions, redisErrors, revocationListenerDisconnects)
	})

	cache, err := lru.New[string, cacheEntry](config.MaxSize)
	if err != nil {
		panic(fmt.Sprintf("gateway: invalid L1 cache configuration: %v", err))
	}

	m := &JWTMiddleware{
		secret:   []byte(secret),
		audience: audience,
		issuer:   issuer,
		redis:    redisClient,
		l1cache:  cache,
		l1TTL:    config.TTL, // store TTL for XFetch calculation
	}

	// Parse the optional RS256 public key at startup so we fail fast on bad config.
	if rsaPublicKeyPEM != "" {
		pubKey, err := jwt.ParseRSAPublicKeyFromPEM([]byte(rsaPublicKeyPEM))
		if err == nil {
			err = validateRSAPublicKey(pubKey)
		}
		if err != nil {
			// Panic at startup rather than silently ignoring a misconfigured key.
			// A misconfigured key means RS256 tokens will always fail; fail-fast is
			// safer than silently allowing HS256-only mode when RS256 was intended.
			panic(fmt.Sprintf("gateway: failed to parse JWKS_PUBLIC_KEY_PEM: %v", err))
		}
		m.storeRSAKeys(rsaKeySet{"": pubKey})
	}

	return m
}

// ---------------------------------------------------------------------------
// JWKS hot-reload — periodic background refresh of RSA public key
// ---------------------------------------------------------------------------

var (
	jwksRefreshWG sync.WaitGroup
	jwksRefreshes = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gateway_jwks_refreshes_total",
		Help: "Total JWKS fetch attempts",
	})
	jwksRefreshErrors = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gateway_jwks_refresh_errors_total",
		Help: "Total JWKS fetch failures",
	})
	jwksKeyRotations = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "gateway_jwks_key_rotations_total",
		Help: "Total RSA public key rotations via JWKS refresh",
	})
	jwksMetricsOnce sync.Once
)

// SetJWKSTLSConfig installs the client TLS configuration used when fetching
// JWKS from the internal backend origin. Call it before StartJWKSRefresher.
func (m *JWTMiddleware) SetJWKSTLSConfig(tlsConfig *tls.Config) {
	m.jwksTLSConfig = tlsConfig
}

// JWKSTLSConfig returns the client TLS configuration used for JWKS fetches, or nil
// when ordinary certificate verification applies.
func (m *JWTMiddleware) JWKSTLSConfig() *tls.Config {
	return m.jwksTLSConfig
}

// newJWKSHTTPClient returns the client for JWKS refreshes. Redirects are always
// disabled so trust-root fetches cannot follow cross-origin or downgrade redirects.
func (m *JWTMiddleware) newJWKSHTTPClient() *http.Client {
	client := &http.Client{
		Timeout: 10 * time.Second,
		// Never redirect a trust-root fetch to another origin or downgrade
		// it to plaintext, even if the JWKS endpoint returns a redirect.
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	// Clone returns nil when no SPIFFE client TLS config was installed, which
	// keeps public endpoints on the default transport.
	if clientTLS := m.jwksTLSConfig.Clone(); clientTLS != nil {
		// JWKS is low-volume: reauthenticate every refresh against the live
		// SPIFFE bundle instead of retaining a connection or resumed session.
		clientTLS.ClientSessionCache = nil
		client.Transport = &http.Transport{
			TLSClientConfig:     clientTLS,
			TLSHandshakeTimeout: 5 * time.Second,
			DisableKeepAlives:   true,
		}
	}
	return client
}

// StartJWKSRefresher starts a background goroutine that periodically fetches
// the JWKS from endpoint and atomically publishes its keys and freshness time.
// The caller must cancel ctx to stop the goroutine on shutdown.
func (m *JWTMiddleware) StartJWKSRefresher(ctx context.Context, endpoint string, interval time.Duration, logger *slog.Logger) {
	interval = scheduledJWKSRefreshInterval(interval)

	// Mark RS256 mode before starting any asynchronous work.  If the initial
	// fetch fails, a configured PEM bootstrap snapshot remains usable only while
	// fresh; without a usable bootstrap snapshot auth fails closed until a valid
	// JWKS snapshot arrives. HS256 is never an outage fallback in JWKS mode.
	m.jwksFreshnessLimit.Store(int64(jwksSnapshotMaxAge(interval)))
	m.jwksConfigured.Store(true)

	jwksMetricsOnce.Do(func() {
		prometheus.MustRegister(jwksRefreshes, jwksRefreshErrors, jwksKeyRotations)
	})

	httpClient := m.newJWKSHTTPClient()

	minRetryInterval := 2 * time.Second
	if interval < minRetryInterval {
		minRetryInterval = interval
	}
	maxRetryInterval := 30 * time.Second
	if interval < maxRetryInterval {
		maxRetryInterval = interval
	}

	jwksRefreshWG.Add(1)
	m.jwksWG.Add(1)
	go func() {
		defer jwksRefreshWG.Done()
		defer m.jwksWG.Done()
		var nextInterval time.Duration
		var retryCount int

		jwksRefreshes.Inc()
		_, err := m.refreshJWKSOnce(ctx, httpClient, endpoint)
		if err != nil {
			jwksRefreshErrors.Inc()
			retryCount = 1
			nextInterval = minRetryInterval
			logger.WarnContext(ctx, "Initial JWKS fetch failed, retrying soon", "err", err, "next_retry_in", nextInterval)
		} else {
			nextInterval = interval
			logger.InfoContext(ctx, "Initial JWKS fetch succeeded")
		}

		timer := time.NewTimer(nextInterval)
		defer timer.Stop()

		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				jwksRefreshes.Inc()
				rotated, err := m.refreshJWKSOnce(ctx, httpClient, endpoint)
				if err != nil {
					jwksRefreshErrors.Inc()
					retryCount++
					// Exponential backoff starting at minRetryInterval, doubling on each failure.
					nextInterval = minRetryInterval * (1 << (retryCount - 1))
					if nextInterval > maxRetryInterval || nextInterval <= 0 { // overflow check
						nextInterval = maxRetryInterval
					}
					logger.WarnContext(ctx, "JWKS refresh failed, retrying", "err", err, "attempt", retryCount, "next_retry_in", nextInterval)
					timer.Reset(nextInterval)
					continue
				}

				// Reset retry count and interval on success.
				retryCount = 0
				nextInterval = interval
				timer.Reset(nextInterval)

				if rotated {
					jwksKeyRotations.Inc()
					logger.InfoContext(ctx, "JWKS key rotated successfully")
				}
			}
		}
	}()
}

// refreshJWKSOnce publishes keys only after a successful complete fetch. An
// unchanged key set still receives a new fetchedAt value, while failed fetches
// leave the complete last-known-good snapshot untouched.
func (m *JWTMiddleware) refreshJWKSOnce(ctx context.Context, client *http.Client, endpoint string) (bool, error) {
	newKeys, err := fetchJWKSKeySet(ctx, client, endpoint)
	if err != nil {
		return false, err
	}
	old := m.jwksSnapshot.Load()
	rotated := old == nil || !rsaKeySetsEqual(old.keys, newKeys)
	m.storeRSAKeys(newKeys)
	return rotated, nil
}

// fetchJWKSKeySet fetches a JWKS JSON from the given endpoint and returns every
// RSA key indexed by its JOSE key id. Supporting the complete set is required
// during dual-key rotation: tokens carrying either the retiring or current
// “kid“ remain verifiable until the old key is removed by the issuer.
func fetchJWKSKeySet(ctx context.Context, client *http.Client, endpoint string) (rsaKeySet, error) {
	body, err := fetchJWKSBody(ctx, client, endpoint)
	if err != nil {
		return nil, err
	}
	return parseJWKSBody(body)
}

func fetchJWKSBody(ctx context.Context, client *http.Client, endpoint string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("jwks: create request: %w", err)
	}
	resp, err := httpDoFunc(client, req)
	if err != nil {
		return nil, fmt.Errorf("jwks: fetch: %w", err)
	}
	if resp == nil {
		return nil, fmt.Errorf("jwks: fetch: nil response")
	}
	defer resp.Body.Close() //nolint:errcheck // HTTP response body close

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("jwks: unexpected status %d", resp.StatusCode)
	}

	// Read one sentinel byte so an oversized response cannot be accepted as a
	// complete key set merely because its truncated prefix is valid JSON or PEM.
	const maxJWKSBodyBytes = 64 * 1024
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxJWKSBodyBytes+1))
	if err != nil {
		return nil, fmt.Errorf("jwks: read body: %w", err)
	}
	if len(body) > maxJWKSBodyBytes {
		return nil, fmt.Errorf("jwks: response body exceeds 64 KiB limit")
	}
	return body, nil
}

// parseJWKSBody decodes the standard JWKS representation and falls back to a
// legacy raw PEM response for deployments that expose a single key directly.
func parseJWKSBody(body []byte) (rsaKeySet, error) {
	var jwks struct {
		Keys []json.RawMessage `json:"keys"`
	}
	if err := json.Unmarshal(body, &jwks); err != nil {
		// Fallback: try parsing as raw PEM.
		key, pemErr := parseRSAPublicKeyFromPEM(body)
		if pemErr != nil {
			return nil, pemErr
		}
		return rsaKeySet{"": key}, nil
	}
	return parseJWKSKeys(jwks.Keys)
}

const maxJWKSKeyIDLen = 256

func validJWKSKeyID(kid string) bool {
	return kid != "" &&
		len(kid) <= maxJWKSKeyIDLen &&
		strings.TrimSpace(kid) == kid &&
		utf8.ValidString(kid) &&
		strings.IndexFunc(kid, func(r rune) bool { return r < 0x20 || r == 0x7f }) < 0
}

func validateRSAPublicKey(pub *rsa.PublicKey) error {
	if pub == nil || pub.N == nil || pub.N.Sign() <= 0 {
		return errors.New("jwks: invalid modulus size")
	}
	if pub.N.BitLen() < 2048 || pub.N.BitLen() > 4096 {
		return errors.New("jwks: invalid modulus size")
	}
	if pub.E < 65537 || pub.E%2 == 0 {
		return errors.New("jwks: invalid exponent e")
	}
	return nil
}

func parseJWKSKeys(rawKeys []json.RawMessage) (rsaKeySet, error) {
	keys := make(rsaKeySet, len(rawKeys))
	for _, keyJSON := range rawKeys {
		var kty struct {
			Kty string `json:"kty"`
			Use string `json:"use"`
			Alg string `json:"alg"`
			N   string `json:"n"`
			E   string `json:"e"`
			Kid string `json:"kid"`
		}
		if err := json.Unmarshal(keyJSON, &kty); err != nil {
			continue
		}
		if (kty.Use != "" && kty.Use != "sig") || (kty.Alg != "" && kty.Alg != "RS256") {
			continue
		}
		if kty.Kty == "RSA" && kty.N != "" && kty.E != "" {
			if kty.Kid != "" && !validJWKSKeyID(kty.Kid) {
				return nil, fmt.Errorf("jwks: invalid RSA key id")
			}
			key, keyErr := jwkToRSAPublicKey(kty.N, kty.E)
			if keyErr != nil {
				return nil, keyErr
			}
			if _, duplicate := keys[kty.Kid]; duplicate {
				return nil, fmt.Errorf("jwks: duplicate RSA key id %q", kty.Kid)
			}
			keys[kty.Kid] = key
		}
	}

	if len(keys) == 0 {
		return nil, fmt.Errorf("jwks: no RSA key found in JWKS response")
	}
	return keys, nil
}

func jwkToRSAPublicKey(nB64, eB64 string) (*rsa.PublicKey, error) {
	nBytes, err := base64.RawURLEncoding.DecodeString(nB64)
	if err != nil {
		return nil, fmt.Errorf("jwks: decode n: %w", err)
	}
	if len(nBytes) == 0 {
		return nil, errors.New("jwks: empty modulus n")
	}
	eBytes, err := base64.RawURLEncoding.DecodeString(eB64)
	if err != nil {
		return nil, fmt.Errorf("jwks: decode e: %w", err)
	}
	if len(eBytes) == 0 || len(eBytes) > 4 {
		return nil, errors.New("jwks: invalid exponent length")
	}

	// Convert e bytes to int (big-endian).
	var eInt int
	for _, b := range eBytes {
		eInt = eInt<<8 + int(b)
	}
	n := new(big.Int).SetBytes(nBytes)
	pub := &rsa.PublicKey{N: n, E: eInt}
	if err := validateRSAPublicKey(pub); err != nil {
		return nil, err
	}
	return pub, nil
}

func parseRSAPublicKeyFromPEM(data []byte) (*rsa.PublicKey, error) {
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, fmt.Errorf("jwks: no PEM block found")
	}
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("jwks: parse public key: %w", err)
	}
	rsaPub, ok := pub.(*rsa.PublicKey)
	if !ok {
		return nil, fmt.Errorf("jwks: key is not RSA")
	}
	if err := validateRSAPublicKey(rsaPub); err != nil {
		return nil, err
	}
	return rsaPub, nil
}

// revocationClient returns the session-revocation Redis client, or nil while
// the store has never been reachable.
func (m *JWTMiddleware) revocationClient() *redis.Client {
	m.redisMu.RLock()
	defer m.redisMu.RUnlock()
	return m.redis
}

// RevocationStoreAvailable reports whether a revocation client is installed.
// Without one every protected request fails closed with 503.
func (m *JWTMiddleware) RevocationStoreAvailable() bool {
	return m.revocationClient() != nil
}

// InstallRevocationClient connects a gateway that started without its
// revocation Redis: it stores the client, warms the L1 cache and starts the
// revocation listener, exactly as startup does when Redis is up.
func (m *JWTMiddleware) InstallRevocationClient(ctx context.Context, client *redis.Client) {
	m.redisMu.Lock()
	m.redis = client
	m.redisMu.Unlock()
	m.WarmL1Cache(ctx)
	m.ListenForRevocations(ctx)
}

// WarmL1Cache pre-populates the L1 cache by scanning Redis for currently
// revoked JTIs. This avoids the cold-start penalty after a deploy where every
// request would require a Redis round-trip until the L1 TTL fills naturally.
//
// Bounded to 10,000 keys and 5s timeout to prevent
// startup stalls. If Redis is unavailable, warmup is silently skipped.
func (m *JWTMiddleware) WarmL1Cache(ctx context.Context) {
	client := m.revocationClient()
	if client == nil {
		return
	}
	warmCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	const maxWarmupKeys = 10000
	var cursor uint64
	var count int

	for count < maxWarmupKeys {
		keys, nextCursor, err := client.Scan(warmCtx, cursor, "revoked:jti:*", 500).Result()
		if err != nil {
			slog.WarnContext(ctx, "L1 cache warmup: Redis scan failed, skipping",
				"error_type", fmt.Sprintf("%T", err), "warmed", count)
			return
		}
		for _, key := range keys {
			m.addL1CacheEntry(key, cacheEntry{exists: true, storedAt: time.Now(), delta: defaultXFetchDelta})
			count++
			if count >= maxWarmupKeys {
				break
			}
		}
		cursor = nextCursor
		if cursor == 0 {
			break
		}
	}
	slog.InfoContext(ctx, "L1 cache warmed from Redis", "entries", count)
}

// ListenForRevocations starts a background goroutine to listen for session revocations.
//
// The listener actively health-checks Redis because go-redis Pub/Sub channels
// reconnect transparently and therefore do not reliably close on a network
// outage. On a failed health check, the listener returns, purges L1, and
// reconnects with jittered exponential backoff.
func (m *JWTMiddleware) ListenForRevocations(ctx context.Context) {
	if m.revocationClient() == nil {
		return
	}

	m.revocationWG.Add(1)
	go func() {
		defer m.revocationWG.Done()
		defer func() {
			if r := recover(); r != nil {
				// The words could quote a notice, which names a session.
				slog.ErrorContext(ctx, "panic in Redis revocation listener recovered",
					"panic", logging.PanicSummary(r), "event", "revocation_listener_panic")
			}
		}()

		const (
			baseDelay = 1 * time.Second
			maxDelay  = 30 * time.Second
		)
		attempt := 0

		for {
			if ctx.Err() != nil {
				return
			}

			sessionStarted := time.Now()
			if m.listenOnceFunc != nil {
				m.listenOnceFunc(ctx)
			} else {
				m.listenOnce(ctx)
			}
			if ctx.Err() != nil {
				return
			}
			if time.Since(sessionStarted) >= revocationHealthySessionDuration {
				attempt = 0
			}

			// Channel closed — Redis disconnected.
			revocationListenerDisconnects.Inc()
			// Purge L1 cache so every check hits Redis directly.
			// This is fail-safe: if Redis is down, checkSessionInRedis returns
			// an error and failSecure logic kicks in (503 for Validate, unauth
			// for Optional).
			m.l1cache.Purge()

			attempt++
			delay := time.Duration(math.Min(
				float64(baseDelay)*math.Pow(2, float64(attempt-1)),
				float64(maxDelay),
			))
			// Jitter: 75%-125% of computed delay.
			jitter := 0.75 + secureRandomFloat64()*0.5
			delay = time.Duration(float64(delay) * jitter)

			slog.ErrorContext(ctx, "Redis pubsub disconnected — revocation listener lost, reconnecting",
				"attempt", attempt, "backoff", delay.String(),
				"event", "revocation_listener_disconnect")

			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
			}
		}
	}()
}

// listenOnce subscribes to revocation events and processes them until the
// channel closes, an explicit Redis health check fails, or context is cancelled.
func (m *JWTMiddleware) listenOnce(ctx context.Context) {
	client := m.revocationClient()
	pubsub := client.Subscribe(ctx, "session:revocations")
	defer func() {
		if err := closePubSubFunc(pubsub); err != nil {
			slog.WarnContext(ctx, "failed to close Redis pubsub in revocation listener",
				"error_type", fmt.Sprintf("%T", err), "event", "pubsub_close_error")
		}
	}()

	ch := pubSubChannelFunc(pubsub)
	healthTicker := time.NewTicker(revocationHealthCheckInterval)
	defer healthTicker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case msg, ok := <-ch:
			if !ok {
				return
			}
			// Backend writes the tombstone before publishing. Cache the safe,
			// positive revocation decision immediately; never cache a negative
			// "not revoked" result that could outlive Redis connectivity.
			key := fmt.Sprintf("revoked:jti:%s", msg.Payload)
			m.addL1CacheEntry(key, cacheEntry{exists: true, storedAt: time.Now(), delta: defaultXFetchDelta})
		case <-healthTicker.C:
			healthCtx, cancel := context.WithTimeout(ctx, revocationHealthCheckTimeout)
			err := client.Ping(healthCtx).Err()
			cancel()
			if err != nil {
				return
			}
		}
	}
}

// shouldRefreshProbabilistic implements the XFetch algorithm to prevent cache
// stampede. Some fraction of requests will trigger a refresh before the
// entry's TTL expires, scaled by the measured recompute duration delta.
// Ported from Python: app/deps/cache.py:56-92.
func shouldRefreshProbabilistic(storedAt time.Time, ttl, delta time.Duration, beta float64) bool {
	remaining := ttl - time.Since(storedAt)
	if remaining <= 0 {
		return true
	}
	if delta < minXFetchDelta {
		delta = minXFetchDelta
	}
	randFactor := xfetchRandFunc()
	if randFactor == 0 {
		randFactor = 1e-10
	}
	threshold := -beta * delta.Seconds() * math.Log(randFactor)
	return remaining.Seconds() < threshold
}

// addL1CacheEntry stores an entry and counts only true LRU capacity evictions;
// intentional Remove and Purge calls must not inflate l1Evictions.
func (m *JWTMiddleware) addL1CacheEntry(key string, entry cacheEntry) {
	if m.l1cache.Add(key, entry) {
		l1Evictions.Inc()
	}
}

// checkL1Cache checks if a session exists in the L1 cache.
// Returns: (exists, found) where found indicates if the key was in cache.
// Uses XFetch algorithm — probabilistically returns a "miss" for
// entries nearing expiry, spreading Redis revalidation across requests.
func (m *JWTMiddleware) checkL1Cache(key string) (exists bool, found bool) {
	if entry, ok := m.l1cache.Get(key); ok {
		// Negative revocation decisions are deliberately never trusted locally.
		// A Redis or Pub/Sub partition must force a live Redis check and therefore
		// a fail-closed 503 for required authentication.
		if !entry.exists {
			m.l1cache.Remove(key)
			l1Misses.Inc()
			return false, false
		}
		if shouldRefreshProbabilistic(entry.storedAt, m.l1TTL, entry.delta, 1.0) {
			// Trigger a Redis re-check by returning "not found" in cache,
			// but the caller will still get the correct result from Redis.
			return false, false
		}
		l1Hits.Inc()
		return entry.exists, true
	}
	l1Misses.Inc()
	return false, false
}

// checkSessionInRedis checks session status in Redis and updates L1 cache
// Returns: (exists, error)
// previously swallowed Redis errors and returned
// (false, nil) — meaning "not revoked" — which made failSecure a no-op for
// BOTH Validate() and Optional(). Now errors are propagated so that:
//   - Validate() (failSecure=true)  → 503 Service Unavailable
//   - Optional() (failSecure=false) → continue as unauthenticated (not as authenticated)
func (m *JWTMiddleware) checkSessionInRedis(ctx context.Context, key string) (bool, error) {
	// A client that gives up its request must not count as a Redis failure.
	reqCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 50*time.Millisecond)
	defer cancel()

	start := time.Now()
	exists, err := m.revocationClient().Exists(reqCtx, key).Result()
	if err != nil {
		redisErrors.Inc()
		// Propagate the error so callers can apply their failSecure policy.
		// The Prometheus redisErrors counter will trigger an alert for sustained failures.
		return false, err
	}
	delta := time.Since(start)
	if delta < minXFetchDelta {
		delta = minXFetchDelta
	}

	// Cache only positive revocation tombstones. Negative caching is unsafe:
	// it can authenticate revoked tokens while Redis/PubSub is partitioned.
	if exists > 0 {
		m.addL1CacheEntry(key, cacheEntry{exists: true, storedAt: time.Now(), delta: delta})
	} else {
		m.l1cache.Remove(key)
	}

	return exists > 0, nil
}

// verifySession checks if a session is valid, using L1 cache first, then Redis
// Returns: (isValid, shouldDeny, err) where:
//   - isValid: session exists and is valid
//   - shouldDeny: if true, required auth must fail-secure with 503
//   - err: any error that occurred
func (m *JWTMiddleware) verifySession(ctx context.Context, sessionID string, failSecure bool) (isValid bool, shouldDeny bool, err error) {
	if m.revocationClient() == nil {
		redisErrors.Inc()
		return false, failSecure, errRevocationStoreUnavailable
	}
	// FIX-JTI-01: A token with no JTI (jti / claims.ID) cannot be correlated with
	// a Redis session entry, so it must be treated as invalid rather than valid.
	// Previously this branch returned (true, false, nil) — i.e. "valid, no deny" —
	// which allowed JTI-less tokens to bypass session revocation checks entirely.
	if sessionID == "" {
		slog.WarnContext(ctx, "JWT missing jti claim — rejecting token",
			"event", "jwt_missing_jti")
		return false, false, nil
	}

	// Match Python backend's revocation key format: revoked:jti:{jti}
	// Note: backend deletes the active session but writes to revoked:jti list
	key := fmt.Sprintf("revoked:jti:%s", sessionID)

	// 1. Check L1 Cache
	if exists, found := m.checkL1Cache(key); found {
		return !exists, false, nil // If it exists in revoked cache, it's NOT valid
	}

	// 2. Check Redis (exists == true means the token is REVOKED)
	exists, err := m.checkSessionInRedis(ctx, key)
	if err != nil {
		if failSecure {
			return false, true, err
		}
		// Optional auth: the session is not confirmed, the request stays anonymous.
		return false, false, nil
	}

	return !exists, false, nil
}

// validateIAT enforces temporal bounds on the JWT iat claim.
// golang-jwt/v5 WithIssuedAt() handles the "future" case but not "too old".
// This fills the gap: a token issued > jwtMaxTokenAge ago is rejected even if
// the exp claim (if present) would still be valid.
func validateIAT(claims *Claims) error {
	if claims.IssuedAt == nil {
		return fmt.Errorf("token missing iat claim")
	}
	now := time.Now()
	iat := claims.IssuedAt.Time
	if iat.After(now.Add(jwtMaxClockSkew)) {
		return fmt.Errorf("token issued in the future: iat=%v", iat)
	}
	if iat.Before(now.Add(-jwtMaxTokenAge)) {
		return fmt.Errorf("token is too old: iat=%v", iat)
	}
	return nil
}

// validateStrictExpiry keeps token expiration exact (0s leeway) when the
// parser allows jwtMaxClockSkew for iat and nbf, so revoked or expired tokens
// cannot be accepted past their expiration boundary.
func validateStrictExpiry(claims *Claims) error {
	if claims.ExpiresAt == nil || !claims.ExpiresAt.Time.After(time.Now()) {
		return fmt.Errorf("token expired")
	}
	return nil
}

func validateSubject(claims *Claims) error {
	if claims == nil || strings.TrimSpace(claims.UserID) == "" {
		return fmt.Errorf("token missing sub claim")
	}
	return nil
}

// extractAlgFromHeader decodes the JWT header without validating the signature
// and returns the "alg" field.  Reading the algorithm BEFORE calling
// jwt.ParseWithClaims provides a defense-in-depth check against algorithm-
// confusion attacks where the token header is crafted to select a weaker alg.
//
// Added to achieve parity with ws-hub's
// extractAlgFromHeader (handlers.go). The golang-jwt WithValidMethods
// guard fires inside ParseWithClaims — this check fires before parsing so that
// the downgrade attempt is rejected and logged before any cryptographic work.
func extractAlgFromHeader(tokenString string) (string, error) {
	parts := strings.SplitN(tokenString, ".", 3)
	if len(parts) != 3 {
		return "", fmt.Errorf("malformed JWT: expected 3 dot-separated parts, got %d", len(parts))
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", fmt.Errorf("malformed JWT header (base64): %w", err)
	}
	var header struct {
		Alg string `json:"alg"`
	}
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return "", fmt.Errorf("malformed JWT header (json): %w", err)
	}
	if header.Alg == "" {
		return "", fmt.Errorf("JWT header missing 'alg' field")
	}
	return header.Alg, nil
}

// keyFunc returns the correct verification key based on the token's algorithm.
// It is the single point of algorithm selection — any alg not explicitly listed
// is rejected to prevent algorithm-confusion attacks.
//
// When rsaPublicKey is configured, HS256 is explicitly rejected here
// as a second line of defence (the first is extractAlgFromHeader called before
// ParseWithClaims). An attacker cannot downgrade to HS256 to forge tokens using
// the RSA public key as an HMAC secret.
func (m *JWTMiddleware) keyFunc(token *jwt.Token) (interface{}, error) {
	return m.keyFuncAt(token, time.Now().UTC())
}

// keyFuncAt is the verification-key decision used by keyFunc. Supplying the
// decision time keeps freshness boundaries deterministic in tests.
func (m *JWTMiddleware) keyFuncAt(token *jwt.Token, now time.Time) (interface{}, error) {
	switch token.Method.(type) {
	case *jwt.SigningMethodRSA:
		return m.rsaVerificationKeyAt(token, now)
	case *jwt.SigningMethodHMAC:
		return m.hmacVerificationKey()
	default:
		return nil, fmt.Errorf("unexpected signing algorithm: %v", token.Header["alg"])
	}
}

func (m *JWTMiddleware) rsaVerificationKeyAt(token *jwt.Token, now time.Time) (interface{}, error) {
	keys, err := m.jwksKeysAt(now)
	if err != nil {
		return nil, err
	}
	if keys != nil {
		return jwksKeyForToken(token, keys)
	}
	// Compatibility path for a directly configured PEM key.
	if key := m.rsaPublicKey.Load(); key != nil {
		return key, nil
	}
	return nil, fmt.Errorf("RS256 token received but JWKS_PUBLIC_KEY_PEM is not configured")
}

// JWKSReady reports whether RS256 tokens can be checked: with a JWKS endpoint
// configured it needs a key snapshot that is present and still fresh.
func (m *JWTMiddleware) JWKSReady() bool {
	_, err := m.jwksKeysAt(time.Now().UTC())
	return err == nil
}

func (m *JWTMiddleware) jwksKeysAt(now time.Time) (rsaKeySet, error) {
	if m.jwksConfigured.Load() {
		snapshot := m.jwksSnapshot.Load()
		if snapshot == nil {
			return nil, fmt.Errorf("RS256 token received but JWKS snapshot is unavailable")
		}
		maxAge := time.Duration(m.jwksFreshnessLimit.Load())
		if maxAge <= 0 || !now.UTC().Before(snapshot.fetchedAt.Add(maxAge)) {
			return nil, fmt.Errorf("RS256 token rejected: JWKS key snapshot is stale")
		}
		return snapshot.keys, nil
	}
	if snapshot := m.jwksSnapshot.Load(); snapshot != nil {
		return snapshot.keys, nil
	}
	return nil, nil
}

func jwksKeyForToken(token *jwt.Token, keys rsaKeySet) (interface{}, error) {
	rawKid, hasKid := token.Header["kid"]
	var kid string
	if hasKid {
		var ok bool
		kid, ok = rawKid.(string)
		if !ok || !validJWKSKeyID(kid) {
			return nil, fmt.Errorf("RS256 token has invalid kid")
		}
	}
	if kid != "" {
		if key, ok := keys[kid]; ok {
			return key, nil
		}
		if len(keys) == 1 {
			if key, ok := keys[""]; ok && key != nil {
				return key, nil
			}
		}
		return nil, fmt.Errorf("RS256 token references unknown JWKS key id %q", kid)
	}
	if len(keys) == 1 {
		for _, key := range keys {
			return key, nil
		}
	}
	return nil, fmt.Errorf("RS256 token is missing kid while multiple JWKS keys are configured")
}

func (m *JWTMiddleware) hmacVerificationKey() (interface{}, error) {
	// HS256 path — only allowed when RS256 is NOT configured.
	// If rsaPublicKey is set, the deployment intends RS256-only; accepting HS256
	// alongside RS256 would allow an attacker with knowledge of the HMAC secret
	// to forge tokens even after the RS256 key is rotated.
	if m.rsaConfigured() {
		return nil, fmt.Errorf("HS256 token rejected: RS256 is configured and HS256 is not accepted alongside it")
	}
	return m.secret, nil
}

// Validate returns a Gin middleware that validates JWT tokens.
func (m *JWTMiddleware) Validate() gin.HandlerFunc { //nolint:gocognit,cyclop // JWT validation is inherently complex
	return func(c *gin.Context) {
		// 1. Try to get token from cookie (BFF pattern)
		tokenString, err := c.Cookie(AccessTokenCookieName)
		if err != nil || tokenString == "" {
			// 2. Fallback to Authorization header
			authHeader := c.GetHeader("Authorization")
			if authHeader != "" {
				parts := strings.SplitN(authHeader, " ", 2)
				if len(parts) == 2 && strings.ToLower(parts[0]) == "bearer" {
					tokenString = parts[1]
				}
			}
		}

		if tokenString == "" {
			AbortWithProblem(c, http.StatusUnauthorized, "Unauthorized", "missing authorization header", "https://api.university.edu/probs/unauthorized")
			return
		}

		// Pre-parse algorithm check — mirrors ws-hub's extractAlgFromHeader.
		// Reads the alg claim from the JOSE header before any signature work, so that
		// an algorithm downgrade attempt is caught and logged early.
		if m.rsaConfigured() {
			alg, algErr := extractAlgFromHeader(tokenString)
			if algErr != nil {
				AbortWithProblem(c, http.StatusUnauthorized, "Unauthorized", "malformed token header", "https://api.university.edu/probs/invalid-token")
				return
			}
			if alg != "RS256" {
				// Structured logging for SOC/SIEM algorithm downgrade detection.
				slog.WarnContext(c.Request.Context(), "algorithm downgrade attempt rejected",
					"event", "jwt_alg_downgrade")
				AbortWithProblem(c, http.StatusUnauthorized, "Unauthorized", "invalid token algorithm", "https://api.university.edu/probs/invalid-token")
				return
			}
		}

		// Parse with explicit algorithm allowlist — rejects alg=none and
		// any other algorithm not in the list before signature verification occurs.
		// Restrict allowlist to RS256-only when RSA key is configured.
		validMethods := []string{"RS256", "HS256"}
		if m.rsaConfigured() {
			validMethods = []string{"RS256"}
		}
		parser := jwt.NewParser(
			jwt.WithValidMethods(validMethods),
			jwt.WithIssuedAt(),
			jwt.WithExpirationRequired(),
			jwt.WithLeeway(jwtMaxClockSkew),
			jwt.WithAudience(m.audience),
			jwt.WithIssuer(m.issuer),
		)
		token, err := parseJWTClaimsFunc(parser, tokenString, &Claims{}, m.keyFunc)

		if err != nil {
			AbortWithProblem(c, http.StatusUnauthorized, "Unauthorized", "invalid token", "https://api.university.edu/probs/invalid-token")
			return
		}

		// Extract claims
		claims, ok := token.Claims.(*Claims)
		if !ok || !token.Valid {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error": "invalid token claims",
			})
			return
		}
		if err := validateSubject(claims); err != nil {
			AbortWithProblem(c, http.StatusUnauthorized, "Unauthorized", "invalid token claims", "https://api.university.edu/probs/invalid-token")
			return
		}

		// enforce iat temporal bounds (issued-at must not be in the future
		// or older than jwtMaxTokenAge).
		if err := validateIAT(claims); err != nil {
			AbortWithProblem(c, http.StatusUnauthorized, "Unauthorized", err.Error(), "https://api.university.edu/probs/invalid-token")
			return
		}
		if err := validateStrictExpiry(claims); err != nil {
			AbortWithProblem(c, http.StatusUnauthorized, "Unauthorized", "invalid token", "https://api.university.edu/probs/invalid-token")
			return
		}

		// Edge-level Session Revocation Check with L1 Cache (fail-secure)
		isValid, shouldDeny, err := m.verifySession(c.Request.Context(), claims.ID, true)
		if err != nil {
			// Log error rather than swallowing.
			// Handled by shouldDeny logic below if failSecure=true.
			_ = err
		}
		if shouldDeny {
			c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{
				"error": "session verification temporarily unavailable",
			})
			return
		}
		if !isValid {
			AbortWithProblem(c, http.StatusUnauthorized, "Unauthorized", "session expired or revoked", "https://api.university.edu/probs/session-revoked")
			return
		}

		// Check if user is active
		if !claims.IsActive {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
				"error": "user account is not active",
			})
			return
		}

		// Tenant identity is accepted only from signed claims. A client-supplied
		// X-Tenant-ID is a routing hint, not authenticated membership, and must
		// never be promoted into signed gateway identity headers. The current
		// Python MVP issuer binds this claim to the locked users.tenant_id for
		// its operator-configured organization; the backend enforces that binding.
		tenantID := claims.TenantID
		c.Set("user_id", claims.UserID)
		c.Set("user_role", claims.Role)
		c.Set("session_id", claims.ID)
		c.Set("tenant_id", tenantID)
		c.Set("claims", claims)

		c.Next()
	}
}

// Optional returns a middleware that extracts JWT claims but doesn't require auth.
func (m *JWTMiddleware) Optional() gin.HandlerFunc { //nolint:gocognit,cyclop // mirrors Validate complexity
	return func(c *gin.Context) {
		tenantID := ""

		// 1. Try to get token from cookie
		tokenString, err := c.Cookie(AccessTokenCookieName)
		if err != nil || tokenString == "" {
			// 2. Fallback to Authorization header
			authHeader := c.GetHeader("Authorization")
			if authHeader != "" {
				parts := strings.SplitN(authHeader, " ", 2)
				if len(parts) == 2 && strings.ToLower(parts[0]) == "bearer" {
					tokenString = parts[1]
				}
			}
		}

		if tokenString == "" {
			c.Next()
			return
		}

		// Same pre-parse algorithm check as Validate() for optional auth.
		if m.rsaConfigured() {
			alg, algErr := extractAlgFromHeader(tokenString)
			if algErr != nil || alg != "RS256" {
				// Malformed header or downgrade attempt — treat as unauthenticated.
				if algErr == nil {
					slog.WarnContext(c.Request.Context(), "algorithm downgrade attempt rejected (optional)",
						"event", "jwt_alg_downgrade")
				}
				c.Next()
				return
			}
		}

		// Restrict allowlist to RS256-only when RSA key is configured.
		optValidMethods := []string{"RS256", "HS256"}
		if m.rsaConfigured() {
			optValidMethods = []string{"RS256"}
		}
		parser := jwt.NewParser(
			jwt.WithValidMethods(optValidMethods),
			jwt.WithIssuedAt(),
			jwt.WithExpirationRequired(),
			jwt.WithLeeway(jwtMaxClockSkew),
			jwt.WithAudience(m.audience),
			jwt.WithIssuer(m.issuer),
		)
		token, err := parseJWTClaimsFunc(parser, tokenString, &Claims{}, m.keyFunc)

		if err != nil {
			// Invalid token for optional auth: continue as unauthenticated
			c.Next()
			return
		}

		claims, ok := token.Claims.(*Claims)
		if !ok || !token.Valid {
			c.Next()
			return
		}
		if validateSubject(claims) != nil || !claims.IsActive {
			// Optional authentication must not promote incomplete or inactive
			// claims into a signed downstream identity assertion.
			c.Next()
			return
		}

		// enforce iat temporal bounds for optional auth too.
		if err := validateIAT(claims); err != nil {
			c.Next()
			return
		}
		if err := validateStrictExpiry(claims); err != nil {
			c.Next()
			return
		}

		// Edge-level session revocation check. Optional authentication never
		// refuses a request: unless the session is confirmed, because it is
		// revoked or the store cannot be asked, the request continues anonymous.
		// The backend checks revocation again and fails closed there.
		isValid, _, err := verifySessionFunc(m, c.Request.Context(), claims.ID, false)
		if err != nil || !isValid {
			c.Next()
			return
		}

		// Set user info in context only if session is valid
		if claims.TenantID != "" {
			tenantID = claims.TenantID
		}
		c.Set("user_id", claims.UserID)
		c.Set("user_role", claims.Role)
		c.Set("session_id", claims.ID)
		c.Set("tenant_id", tenantID)
		c.Set("claims", claims)

		c.Next()
	}
}
