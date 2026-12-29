package middleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestOptional_UnconfirmedSessionInvokesNextHandlerAnonymously(t *testing.T) {
	cases := []struct {
		name  string
		jti   string
		setup func(t *testing.T) *JWTMiddleware
	}{
		{
			name: "revoked session",
			jti:  "jti-revoked-opt",
			setup: func(t *testing.T) *JWTMiddleware {
				t.Helper()
				mr := miniredis.RunT(t)
				require.NoError(t, mr.Set("revoked:jti:jti-revoked-opt", "1"))
				client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
				t.Cleanup(func() { assert.NoError(t, client.Close()) })
				return NewJWTMiddlewareWithConfig(testSecret, "", client, DefaultL1CacheConfig())
			},
		},
		{
			name: "revocation store error",
			jti:  "jti-store-down-opt",
			setup: func(t *testing.T) *JWTMiddleware {
				t.Helper()
				mr := miniredis.RunT(t)
				client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
				require.NoError(t, client.Ping(t.Context()).Err())
				mr.Close()
				t.Cleanup(func() { assert.NoError(t, client.Close()) })
				return NewJWTMiddlewareWithConfig(testSecret, "", client, DefaultL1CacheConfig())
			},
		},
		{
			name: "nil revocation client",
			jti:  "jti-nil-opt",
			setup: func(t *testing.T) *JWTMiddleware {
				t.Helper()
				return NewJWTMiddlewareWithConfig(testSecret, "", nil, DefaultL1CacheConfig())
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := tc.setup(t)
			nextCalled := false
			hasUser := true
			router := gin.New()
			router.GET("/test", m.Optional(context.Background()), func(c *gin.Context) {
				nextCalled = true
				_, hasUser = c.Get("user_id")
				c.Status(http.StatusAccepted)
			})

			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, bearerRequest(t, createValidToken(testSecret, freshClaims(tc.jti))))

			assert.Equal(t, http.StatusAccepted, rec.Code)
			assert.True(t, nextCalled)
			assert.False(t, hasUser)
		})
	}
}
