package middleware

import "github.com/redis/go-redis/v9"

// NewJWTMiddlewareWithConfig builds the middleware the tests use: the default
// audience and issuer of the backend's local settings.
func NewJWTMiddlewareWithConfig(secret, rsaPublicKeyPEM string, redisClient *redis.Client, config L1CacheConfig) *JWTMiddleware {
	return NewJWTMiddlewareWithConfigAndIssuer(secret, rsaPublicKeyPEM, redisClient, config, DefaultJWTAudience, DefaultJWTIssuer)
}
