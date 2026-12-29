package middleware

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/go-redis/redis_rate/v10"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNewRateLimiter_ReportsRedisCloseFailure(t *testing.T) {
	oldClose := closeRedisClientFunc
	t.Cleanup(func() { closeRedisClientFunc = oldClose })
	closeRedisClientFunc = func(client *redis.Client) error {
		_ = client.Close() //nolint:errcheck // deliberately return the synthetic error below
		return errors.New("synthetic redis close failure")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := NewRateLimiter(ctx, "redis://127.0.0.1:6379", 10, 10)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "failed to close Redis client")
}

func TestRateLimiter_GetClientIPKey_ReturnsIPWhenNotAuthenticated(t *testing.T) {
	gin.SetMode(gin.TestMode)

	rateLimiter := &RateLimiter{
		rps: 100,
	}

	router := gin.New()
	var capturedKey string
	router.GET("/test", func(c *gin.Context) {
		capturedKey = rateLimiter.getClientIPKey(c)
		c.Status(http.StatusOK)
	})

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
	request.RemoteAddr = "192.168.1.100:12345"
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	assert.Contains(t, capturedKey, "ip:")
}

func TestRateLimiter_GetClientIPKey_UsesXForwardedFor(t *testing.T) {
	gin.SetMode(gin.TestMode)

	rateLimiter := &RateLimiter{
		rps: 100,
	}

	router := gin.New()
	router.ForwardedByClientIP = true
	if err := router.SetTrustedProxies([]string{"127.0.0.1"}); err != nil {
		t.Fatalf("failed to set trusted proxies: %v", err)
	}

	var capturedKey string
	router.GET("/test", func(c *gin.Context) {
		capturedKey = rateLimiter.getClientIPKey(c)
		c.Status(http.StatusOK)
	})

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
	request.RemoteAddr = "127.0.0.1:1234"
	request.Header.Set("X-Forwarded-For", "10.0.0.1")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	assert.Equal(t, "ip:10.0.0.1", capturedKey)
}

func TestRateLimiter_GetClientIPKey_TrimsWhitespaceFromForwardedIP(t *testing.T) {
	gin.SetMode(gin.TestMode)

	rateLimiter := &RateLimiter{
		rps: 100,
	}

	router := gin.New()
	router.ForwardedByClientIP = true
	if err := router.SetTrustedProxies([]string{"127.0.0.1"}); err != nil {
		t.Fatalf("failed to set trusted proxies: %v", err)
	}

	var capturedKey string
	router.GET("/test", func(c *gin.Context) {
		capturedKey = rateLimiter.getClientIPKey(c)
		c.Status(http.StatusOK)
	})

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
	request.RemoteAddr = "127.0.0.1:1234"
	request.Header.Set("X-Forwarded-For", " 172.16.0.1 ")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	assert.Equal(t, "ip:172.16.0.1", capturedKey)
}

func TestRateLimiter_GetClientIPKey_DoesNotTrustSpoofedForwardedIPFromPrivatePeer(t *testing.T) {
	gin.SetMode(gin.TestMode)

	rateLimiter := &RateLimiter{rps: 100}
	router := gin.New()
	router.ForwardedByClientIP = true
	// The zero-value gateway config must disable forwarded-header trust.
	if err := router.SetTrustedProxies(nil); err != nil {
		t.Fatalf("failed to set trusted proxies: %v", err)
	}

	var capturedKey string
	router.GET("/test", func(c *gin.Context) {
		capturedKey = rateLimiter.getClientIPKey(c)
		c.Status(http.StatusOK)
	})

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
	request.RemoteAddr = "10.41.2.7:45678"
	request.Header.Set("X-Forwarded-For", "198.51.100.77")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	assert.Equal(t, http.StatusOK, recorder.Code)
	assert.Equal(t, "ip:10.41.2.7", capturedKey)
}

func TestRateLimiter_GetClientIPKey_UsesClientIPFromConfiguredTrustedProxyChain(t *testing.T) {
	gin.SetMode(gin.TestMode)

	rateLimiter := &RateLimiter{rps: 100}
	router := gin.New()
	router.ForwardedByClientIP = true
	if err := router.SetTrustedProxies([]string{"10.200.0.0/24"}); err != nil {
		t.Fatalf("failed to set trusted proxies: %v", err)
	}

	var capturedKey string
	router.GET("/test", func(c *gin.Context) {
		capturedKey = rateLimiter.getClientIPKey(c)
		c.Status(http.StatusOK)
	})

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
	request.RemoteAddr = "10.200.0.12:45678"
	request.Header.Set("X-Forwarded-For", "198.51.100.25, 10.200.0.8")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	assert.Equal(t, http.StatusOK, recorder.Code)
	assert.Equal(t, "ip:198.51.100.25", capturedKey)
}

func TestRateLimiter_StructFields(t *testing.T) {
	rl := &RateLimiter{
		rps: 50,
	}

	assert.Equal(t, 50, rl.rps)
}

func TestRateLimiter_InMemoryAllow_LimitsCorrectly(t *testing.T) {
	rl := &RateLimiter{
		fallbackCounters: make(map[string]*fallbackEntry),
		fallbackLimit:    3,
		fallbackWindow:   60,
	}

	// 1st request
	assert.True(t, rl.inMemoryAllow("client-1"))
	// 2nd request
	assert.True(t, rl.inMemoryAllow("client-1"))
	// 3rd request
	assert.True(t, rl.inMemoryAllow("client-1"))
	// 4th request -> blocked
	assert.False(t, rl.inMemoryAllow("client-1"))
}

func TestRateLimiter_InMemoryAllow_LazilyInitializesCounterMap(t *testing.T) {
	rl := &RateLimiter{fallbackLimit: 1, fallbackWindow: 60}

	assert.True(t, rl.inMemoryAllow("client-1"))
	assert.NotNil(t, rl.fallbackCounters)
}

func TestRateLimiter_InMemoryAllow_FailsClosedAtCardinalityCapacity(t *testing.T) {
	rl := &RateLimiter{
		fallbackCounters:   make(map[string]*fallbackEntry),
		fallbackLimit:      3,
		fallbackWindow:     60,
		fallbackMaxEntries: 2,
	}

	assert.True(t, rl.inMemoryAllow("client-1"))
	assert.True(t, rl.inMemoryAllow("client-2"))
	assert.False(t, rl.inMemoryAllow("client-3"))
	assert.Len(t, rl.fallbackCounters, 2)
	assert.True(t, rl.inMemoryAllow("client-1"), "known keys retain their counters")
}

func TestNewFallbackRateLimiter_ConfiguresCardinalityCapacity(t *testing.T) {
	rl := NewFallbackRateLimiter()
	assert.Equal(t, defaultFallbackMaxEntries, rl.fallbackMaxEntries)
}

func TestRateLimiter_InMemoryAllow_ResetsAfterWindow(t *testing.T) {
	rl := &RateLimiter{
		fallbackCounters: make(map[string]*fallbackEntry),
		fallbackLimit:    2,
		fallbackWindow:   1, // 1 second window
	}

	assert.True(t, rl.inMemoryAllow("client-1"))
	assert.True(t, rl.inMemoryAllow("client-1"))
	assert.False(t, rl.inMemoryAllow("client-1")) // blocked

	// Sleep for 1.1s to cross the 1s window boundary
	time.Sleep(1100 * time.Millisecond)

	// Should be allowed again
	assert.True(t, rl.inMemoryAllow("client-1"))
}

func TestRateLimiter_IsHealthPath(t *testing.T) {
	assert.True(t, isHealthProbe(http.MethodGet, "/health"))
	assert.True(t, isHealthProbe(http.MethodHead, "/health"))
	assert.True(t, isHealthProbe(http.MethodGet, "/health/ready"))
	assert.True(t, isHealthProbe(http.MethodGet, "/health/live"))
	assert.False(t, isHealthProbe(http.MethodPost, "/health"))
	assert.False(t, isHealthProbe(http.MethodPost, "/health/ready"))
	assert.False(t, isHealthProbe(http.MethodGet, "/health/dependencies"))
	assert.False(t, isHealthProbe(http.MethodGet, "/readiness"))
	assert.False(t, isHealthProbe(http.MethodGet, "/metrics"))
	assert.False(t, isHealthProbe(http.MethodGet, "/api/v1/some-resource"))
}

func TestRateLimiter_Middleware_InMemoryFallbackOnRedisError(t *testing.T) {
	gin.SetMode(gin.TestMode)

	// Setup RateLimiter with invalid Redis client to trigger Redis connection error
	redisClient := redis.NewClient(&redis.Options{Addr: "localhost:1"})
	rl := &RateLimiter{
		client:           redisClient,
		limiter:          redis_rate.NewLimiter(redisClient),
		rps:              5,
		fallbackCounters: make(map[string]*fallbackEntry),
		fallbackLimit:    2,
		fallbackWindow:   60,
	}
	cleanupCtx, cleanupCancel := context.WithCancel(context.Background())
	t.Cleanup(func() {
		cleanupCancel()
		assert.NoError(t, rl.Close())
	})

	router := gin.New()
	router.GET("/test", rl.Middleware(cleanupCtx), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	// Make 1st request -> should pass (Redis fails, fallback allows 1st)
	req1 := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
	w1 := httptest.NewRecorder()
	router.ServeHTTP(w1, req1)
	assert.Equal(t, http.StatusOK, w1.Code)

	// Make 2nd request -> should pass (fallback allows 2nd)
	req2 := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
	w2 := httptest.NewRecorder()
	router.ServeHTTP(w2, req2)
	assert.Equal(t, http.StatusOK, w2.Code)

	// Make 3rd request -> should be blocked (Too Many Requests)
	req3 := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
	w3 := httptest.NewRecorder()
	router.ServeHTTP(w3, req3)
	assert.Equal(t, http.StatusTooManyRequests, w3.Code)
}

func TestNewFallbackRateLimiter_EnforcesBoundedLocalLimitWithoutRedis(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx, cancel := context.WithCancel(context.Background())
	rl := NewFallbackRateLimiter()
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, rl.Close())
	})

	router := gin.New()
	router.GET("/test", rl.Middleware(ctx), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	for requestNumber := 1; requestNumber <= 4; requestNumber++ {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/test", nil)
		router.ServeHTTP(recorder, request)
		if requestNumber <= 3 {
			assert.Equal(t, http.StatusOK, recorder.Code, "request %d", requestNumber)
			continue
		}
		assert.Equal(t, http.StatusTooManyRequests, recorder.Code)
		assert.Equal(t, "60", recorder.Header().Get("Retry-After"))
	}
}

func TestNewRateLimiter_InvalidURLReturnsError(t *testing.T) {
	// redis.ParseURL fails immediately on a malformed scheme — no network,
	// covering the early error arm without a live Redis.
	rl, err := NewRateLimiter(context.Background(), "://not-a-valid-url", 10, 20)
	assert.Error(t, err)
	assert.Nil(t, rl)
}

func TestNewRateLimiter_PingFailureReturnsError(t *testing.T) {
	rl, err := NewRateLimiter(context.Background(), "redis://127.0.0.1:1", 10, 20)
	assert.Error(t, err)
	assert.Nil(t, rl)
}

func TestRateLimiter_CloseWithoutResourcesIsSafe(t *testing.T) {
	assert.NoError(t, (&RateLimiter{}).Close())
}

func TestRateLimiter_GetClient_ReturnsUnderlyingClient(t *testing.T) {
	// redis.NewClient does not dial, so a white-box struct literal is enough.
	client := redis.NewClient(&redis.Options{Addr: "localhost:6379"})
	t.Cleanup(func() { assert.NoError(t, client.Close()) })
	rl := &RateLimiter{client: client}
	assert.Same(t, client, rl.GetClient())
}

func TestRateLimiter_StartFallbackCleanup(t *testing.T) {
	rl := &RateLimiter{
		fallbackCounters: make(map[string]*fallbackEntry),
		fallbackLimit:    2,
		fallbackWindow:   1, // 1 second window
		cleanupInterval:  10 * time.Millisecond,
	}

	rl.fallbackMu.Lock()
	rl.fallbackCounters["expired-client"] = &fallbackEntry{
		count:       1,
		windowStart: time.Now().Unix() - 10, // 10s ago, definitely expired!
	}
	rl.fallbackCounters["fresh-client"] = &fallbackEntry{
		count:       1,
		windowStart: time.Now().Unix(), // fresh
	}
	rl.fallbackMu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	rl.startFallbackCleanup(ctx)

	// Sleep to let ticker fire
	time.Sleep(50 * time.Millisecond)
	cancel() // Stop the loop

	rl.fallbackMu.Lock()
	defer rl.fallbackMu.Unlock()

	_, expiredExists := rl.fallbackCounters["expired-client"]
	_, freshExists := rl.fallbackCounters["fresh-client"]

	assert.False(t, expiredExists, "expired entry should be cleaned up")
	assert.True(t, freshExists, "fresh entry should remain")
}

func TestIsPublicStaticRead_OnlyAnonymousGetAndHeadUnderStatic(t *testing.T) {
	cases := []struct {
		method string
		path   string
		want   bool
	}{
		{http.MethodGet, "/static/img/logo.png", true},
		{http.MethodHead, "/static/img/logo.png", true},
		{http.MethodPost, "/static/img/logo.png", false},
		{http.MethodPut, "/static/upload", false},
		{http.MethodGet, "/static", false},
		{http.MethodGet, "/staticfile", false},
		{http.MethodGet, "/.well-known/jwks.json", false},
		{http.MethodGet, "/api/v1/users/me", false},
	}
	for _, tc := range cases {
		req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, nil)
		assert.Equal(t, tc.want, isPublicStaticRead(req), "%s %s", tc.method, tc.path)
	}
}

func TestNewFallbackRateLimiter_ExemptsPublicStaticReadsButNotOtherRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx, cancel := context.WithCancel(context.Background())
	rl := NewFallbackRateLimiter()
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, rl.Close())
	})

	router := gin.New()
	ok := func(c *gin.Context) { c.Status(http.StatusOK) }
	router.GET("/static/*path", rl.Middleware(ctx), ok)
	router.GET("/.well-known/*path", rl.Middleware(ctx), ok)

	// The bounded fallback allows three requests per window; static reads never consume it.
	for requestNumber := 1; requestNumber <= 10; requestNumber++ {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/static/logo.png", nil)
		router.ServeHTTP(recorder, request)
		assert.Equal(t, http.StatusOK, recorder.Code, "static request %d", requestNumber)
	}

	// JWKS and every other relayed path stay under the pre-auth IP gate.
	var last int
	for requestNumber := 1; requestNumber <= 4; requestNumber++ {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/.well-known/jwks.json", nil)
		router.ServeHTTP(recorder, request)
		last = recorder.Code
	}
	assert.Equal(t, http.StatusTooManyRequests, last)
}

func TestRateLimiter_NegativeCleanupIntervalDoesNotPanic(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	rl := NewFallbackRateLimiter()
	rl.cleanupInterval = -time.Second
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, rl.Close())
	})

	assert.NotPanics(t, func() {
		rl.startFallbackCleanup(ctx)
	})
}

func TestIsPublicStaticRead_RejectsTraversalAndDotSegments(t *testing.T) {
	assert.False(t, isPublicStaticRead(nil))
	assert.False(t, isPublicStaticRead(&http.Request{Method: http.MethodGet}))

	cases := []struct {
		method string
		target string
		want   bool
	}{
		{http.MethodGet, "/static/../api/v1/users/me", false},
		{http.MethodHead, "/static/../api/v1/users/me", false},
		{http.MethodGet, "/static/%2e%2e/api/v1/users/me", false},
		{http.MethodGet, "/static/./img.png", false},
		{http.MethodGet, `/static/..\api/v1/users/me`, false},
		{http.MethodGet, "/static/", false},
		{http.MethodGet, "//static/img/logo.png", false},
		{http.MethodGet, "/static/img/logo.v1.png", true},
	}
	for _, tc := range cases {
		req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.target, nil)
		assert.Equal(t, tc.want, isPublicStaticRead(req), "%s %s", tc.method, tc.target)
	}
}

func TestRateLimiter_IsHealthPath_RejectsTraversalAndDotSegments(t *testing.T) {
	assert.False(t, isHealthProbe(http.MethodGet, ""))
	assert.False(t, isHealthProbe(http.MethodGet, "/health/../api/v1/users/me"))
	assert.False(t, isHealthProbe(http.MethodGet, "/health/.."))
	assert.False(t, isHealthProbe(http.MethodGet, "/health/./ready"))
	assert.False(t, isHealthProbe(http.MethodGet, `/health/..\ready`))
	assert.False(t, isHealthProbe(http.MethodGet, "//health/ready"))
	assert.False(t, isHealthProbe(http.MethodGet, "/health/v1.0"))
}

func TestRateLimiter_Middleware_TraversalHitsRateLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, target := range []string{"/static/../api/v1/users/me", "/health/../api/v1/users/me"} {
		t.Run(target, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			rl := NewFallbackRateLimiter()
			t.Cleanup(func() {
				cancel()
				assert.NoError(t, rl.Close())
			})

			router := gin.New()
			router.Use(rl.Middleware(ctx))
			router.NoRoute(func(c *gin.Context) { c.Status(http.StatusOK) })

			var last int
			for range 4 {
				rec := httptest.NewRecorder()
				req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, target, nil)
				router.ServeHTTP(rec, req)
				last = rec.Code
			}
			assert.Equal(t, http.StatusTooManyRequests, last)
		})
	}
}

func TestRateLimiter_CloseConcurrentWithMiddleware(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for range 20 {
		ctx, cancel := context.WithCancel(context.Background())
		rl := NewFallbackRateLimiter()
		start := make(chan struct{})
		done := make(chan error, 2)
		go func() {
			<-start
			rl.Middleware(ctx)
			done <- nil
		}()
		go func() {
			<-start
			done <- rl.Close()
		}()
		close(start)
		require.NoError(t, <-done)
		require.NoError(t, <-done)
		cancel()
		require.NoError(t, rl.Close())
	}
}

func TestRateLimiter_InMemoryAllow_EvictsExpiredAndPreservesUserBucketsUnderIPFlood(t *testing.T) {
	t.Run("evicts expired entries when at capacity", func(t *testing.T) {
		expiredAt := time.Now().Unix() - 120
		rl := &RateLimiter{
			fallbackCounters: map[string]*fallbackEntry{
				"ip:10.0.0.1": {count: 3, windowStart: expiredAt},
				"ip:10.0.0.2": {count: 3, windowStart: expiredAt},
			},
			fallbackLimit:      3,
			fallbackWindow:     60,
			fallbackMaxEntries: 2,
		}
		assert.True(t, rl.inMemoryAllow("ip:10.0.0.3"))
		assert.Len(t, rl.fallbackCounters, 1)
	})

	t.Run("user bucket evicts oldest active IP entry during IP flood", func(t *testing.T) {
		now := time.Now().Unix()
		rl := &RateLimiter{
			fallbackCounters: map[string]*fallbackEntry{
				"ip:10.0.0.1": {count: 1, windowStart: now - 5},
				"ip:10.0.0.2": {count: 1, windowStart: now},
			},
			fallbackLimit:      3,
			fallbackWindow:     60,
			fallbackMaxEntries: 2,
		}
		assert.False(t, rl.inMemoryAllow("ip:10.0.0.3"))
		assert.True(t, rl.inMemoryAllow("user:alice"))
		assert.Len(t, rl.fallbackCounters, 2)
		_, evicted := rl.fallbackCounters["ip:10.0.0.1"]
		assert.False(t, evicted)
	})

	t.Run("active user buckets fail closed when no IP entry exists", func(t *testing.T) {
		now := time.Now().Unix()
		rl := &RateLimiter{
			fallbackCounters: map[string]*fallbackEntry{
				"user:a": {count: 1, windowStart: now},
				"user:b": {count: 1, windowStart: now},
			},
			fallbackLimit:      3,
			fallbackWindow:     60,
			fallbackMaxEntries: 2,
		}
		assert.False(t, rl.inMemoryAllow("user:c"))
	})

	t.Run("zero fallbackWindow defaults to defaultFallbackWindow", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		rl := &RateLimiter{fallbackLimit: 1}
		t.Cleanup(func() {
			cancel()
			assert.NoError(t, rl.Close())
		})
		assert.True(t, rl.inMemoryAllow("ip:default-window"))
		assert.False(t, rl.inMemoryAllow("ip:default-window"))
		rl.startFallbackCleanup(ctx)
	})
}

func TestRateLimiter_NoUnusedCircuitBreakerConfigFields(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "ratelimit.go", nil, 0)
	require.NoError(t, err)

	var found []string
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.TYPE {
			continue
		}
		for _, spec := range gen.Specs {
			ts, ok := spec.(*ast.TypeSpec)
			if !ok || ts.Name.Name != "RateLimiter" {
				continue
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok || st.Fields == nil {
				continue
			}
			for _, field := range st.Fields.List {
				for _, name := range field.Names {
					if name.Name == "redisCBThreshold" || name.Name == "redisCBCooldown" {
						found = append(found, name.Name)
					}
				}
			}
		}
	}
	assert.Empty(t, found, "RateLimiter should use the constant circuit-breaker defaults directly")
}

func TestHandleAuthenticatedMiddleware_NoDeadHealthProbeBranch(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "ratelimit.go", nil, 0)
	require.NoError(t, err)

	found := false
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "handleAuthenticatedMiddleware" || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			ident, ok := call.Fun.(*ast.Ident)
			if ok && ident.Name == "isHealthProbe" {
				found = true
				return false
			}
			return true
		})
	}
	assert.False(t, found, "handleAuthenticatedMiddleware only runs on authenticated API/ticket routes and should not branch on isHealthProbe")
}
