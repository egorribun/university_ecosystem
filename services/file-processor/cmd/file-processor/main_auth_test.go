package main

// Coverage tests (testing session 9) for the pure auth helpers in main.go:
// parseRSAPublicKey, jwtKeyFunc (FIX-ALG-01 algorithm-confusion guards),
// authFuncWithOptions (gRPC metadata path) and the setupGRPCServer smoke.
//
// connectTemporal / runServers need live infrastructure.

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/file-processor/internal/config"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func testLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelError}))
}

func generateRSAKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	return key
}

func rsaPublicPEM(t *testing.T, pub *rsa.PublicKey) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(pub)
	require.NoError(t, err)
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func signedToken(t *testing.T, method jwt.SigningMethod, key any, claims jwt.MapClaims) string {
	t.Helper()
	token := jwt.NewWithClaims(method, claims)
	signed, err := token.SignedString(key)
	require.NoError(t, err)
	return signed
}

func validAuthClaims(sub, jti string) jwt.MapClaims {
	now := time.Now().UTC()
	return jwt.MapClaims{
		"sub":       sub,
		"jti":       jti,
		"aud":       defaultJWTAudience,
		"iat":       now.Add(-time.Minute).Unix(),
		"exp":       now.Add(time.Hour).Unix(),
		"is_active": true,
	}
}

// ---------------------------------------------------------------------------
// parseRSAPublicKey
// ---------------------------------------------------------------------------

func TestParseRSAPublicKey_Valid(t *testing.T) {
	key := generateRSAKey(t)
	pub, err := parseRSAPublicKey(rsaPublicPEM(t, &key.PublicKey))
	require.NoError(t, err)
	assert.Equal(t, key.N, pub.N)
}

func TestParseRSAPublicKey_Errors(t *testing.T) {
	t.Run("no PEM block", func(t *testing.T) {
		_, err := parseRSAPublicKey("not a pem at all")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "no PEM block")
	})

	t.Run("garbage DER", func(t *testing.T) {
		garbage := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: []byte("junk")}))
		_, err := parseRSAPublicKey(garbage)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "failed to parse")
	})

	t.Run("non-RSA key", func(t *testing.T) {
		ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		require.NoError(t, err)
		der, err := x509.MarshalPKIXPublicKey(&ecKey.PublicKey)
		require.NoError(t, err)
		ecPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
		_, err = parseRSAPublicKey(ecPEM)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "not an RSA key")
	})

	t.Run("weak modulus is rejected", func(t *testing.T) {
		weakKey, err := rsa.GenerateKey(rand.Reader, 1024)
		require.NoError(t, err)
		_, err = parseRSAPublicKey(rsaPublicPEM(t, &weakKey.PublicKey))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "at least 2048 bits")
	})

	t.Run("unexpected exponent is rejected", func(t *testing.T) {
		key := generateRSAKey(t)
		key.E = 3
		_, err := parseRSAPublicKey(rsaPublicPEM(t, &key.PublicKey))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "exponent must be 65537")
	})
}

// ---------------------------------------------------------------------------
// jwtKeyFunc — FIX-ALG-01 algorithm matrix
// ---------------------------------------------------------------------------

func TestJWTKeyFunc_AlgorithmMatrix(t *testing.T) {
	rsaKey := generateRSAKey(t)

	t.Run("RS256 with key configured returns key", func(t *testing.T) {
		fn := jwtKeyFunc("", &rsaKey.PublicKey)
		got, err := fn(jwt.New(jwt.SigningMethodRS256))
		require.NoError(t, err)
		assert.Equal(t, &rsaKey.PublicKey, got)
	})

	t.Run("RS256 without key errors", func(t *testing.T) {
		fn := jwtKeyFunc("secret", nil) // pragma: allowlist secret
		_, err := fn(jwt.New(jwt.SigningMethodRS256))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "no RSA public key configured")
	})

	t.Run("HS256 rejected when RS256 configured (FIX-ALG-01)", func(t *testing.T) {
		fn := jwtKeyFunc("secret", &rsaKey.PublicKey) // pragma: allowlist secret
		_, err := fn(jwt.New(jwt.SigningMethodHS256))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "HS256 token rejected")
	})

	t.Run("HS256 without secret errors", func(t *testing.T) {
		fn := jwtKeyFunc("", nil)
		_, err := fn(jwt.New(jwt.SigningMethodHS256))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "no JWT secret configured")
	})

	t.Run("HS256 with secret returns secret bytes", func(t *testing.T) {
		fn := jwtKeyFunc("hmac-secret", nil) // pragma: allowlist secret
		got, err := fn(jwt.New(jwt.SigningMethodHS256))
		require.NoError(t, err)
		assert.Equal(t, []byte("hmac-secret"), got)
	})

	t.Run("unexpected method rejected", func(t *testing.T) {
		fn := jwtKeyFunc("secret", nil) // pragma: allowlist secret
		_, err := fn(jwt.New(jwt.SigningMethodES256))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "unexpected signing method")
	})
}

// ---------------------------------------------------------------------------
// authFuncWithOptions — gRPC metadata path
// ---------------------------------------------------------------------------

func metadataCtx(token string) context.Context {
	md := metadata.Pairs("authorization", "Bearer "+token)
	return metadata.NewIncomingContext(context.Background(), md)
}

func TestAuthFunc_ValidTokenPutsSubInContext(t *testing.T) {
	fn := authFuncWithOptions("grpc-secret", nil, testLogger(), jwtAuthOptions{})
	token := signedToken(t, jwt.SigningMethodHS256, []byte("grpc-secret"), validAuthClaims("grpc-user", "grpc-session"))

	ctx, err := fn(metadataCtx(token))
	require.NoError(t, err)
	require.NotNil(t, ctx)
	identity, ok := pb.ProcessingIdentityFromContext(ctx)
	require.True(t, ok)
	assert.Equal(t, "grpc-user", identity.UserID)
}

// As above, this exercises verifier behavior, not current token minting.
// A token signed with the HMAC secret must not pass once RS256 is required,
// with a static public key and without one.
func TestAuthFunc_DowngradeRejectedWhenRS256Required(t *testing.T) {
	rsaKey := generateRSAKey(t)
	hs := signedToken(t, jwt.SigningMethodHS256, []byte("secret"), validAuthClaims("u", "session-down"))

	for _, tc := range []struct {
		name string
		key  *rsa.PublicKey
	}{
		{name: "static public key", key: &rsaKey.PublicKey},
		{name: "no static public key"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, err := authFuncWithOptions("secret", tc.key, testLogger(), jwtAuthOptions{RequireRS256: true})(metadataCtx(hs))
			require.Equal(t, codes.Unauthenticated, status.Code(err))
			require.Nil(t, ctx)
		})
	}
}

func TestAuthFunc_ValidRS256PutsSubInContext(t *testing.T) {
	rsaKey := generateRSAKey(t)
	rs := signedToken(t, jwt.SigningMethodRS256, rsaKey, validAuthClaims("user-42", "session-rs"))

	ctx, err := authFuncWithOptions("", &rsaKey.PublicKey, testLogger(), jwtAuthOptions{RequireRS256: true})(metadataCtx(rs))
	require.NoError(t, err)
	require.NotNil(t, ctx)
	identity, ok := pb.ProcessingIdentityFromContext(ctx)
	require.True(t, ok)
	assert.Equal(t, "user-42", identity.UserID)
}

func TestAuthFunc_TenantContextUsesSignedClaimOnly(t *testing.T) {
	fn := authFuncWithOptions("grpc-secret", nil, testLogger(), jwtAuthOptions{})
	token := signedToken(t, jwt.SigningMethodHS256, []byte("grpc-secret"), jwt.MapClaims{
		"sub":       "grpc-tenant-user",
		"tenant_id": "claim-tenant",
		"jti":       "grpc-tenant-session",
		"aud":       defaultJWTAudience,
		"iat":       time.Now().UTC().Add(-time.Minute).Unix(),
		"exp":       time.Now().UTC().Add(time.Hour).Unix(),
		"is_active": true,
	})

	withMetadata, err := fn(metadata.NewIncomingContext(
		context.Background(),
		metadata.Pairs(
			"authorization", "Bearer "+token,
			"x-tenant-id", "metadata-tenant",
		),
	))
	require.NoError(t, err)
	withMetadataIdentity, ok := pb.ProcessingIdentityFromContext(withMetadata)
	require.True(t, ok)
	assert.Equal(t, "claim-tenant", withMetadataIdentity.TenantID)

	claimOnly, err := fn(metadataCtx(token))
	require.NoError(t, err)
	claimOnlyIdentity, ok := pb.ProcessingIdentityFromContext(claimOnly)
	require.True(t, ok)
	assert.Equal(t, "claim-tenant", claimOnlyIdentity.TenantID)

	claimlessToken := signedToken(
		t,
		jwt.SigningMethodHS256,
		[]byte("grpc-secret"),
		validAuthClaims("grpc-tenant-user", "grpc-tenant-session-no-tenant"),
	)
	claimless, err := fn(metadata.NewIncomingContext(
		context.Background(),
		metadata.Pairs(
			"authorization", "Bearer "+claimlessToken,
			"x-tenant-id", "forged-metadata-tenant",
		),
	))
	require.NoError(t, err)
	claimlessIdentity, ok := pb.ProcessingIdentityFromContext(claimless)
	require.True(t, ok)
	assert.Empty(t, claimlessIdentity.TenantID)
}

func TestAuthFunc_InvalidTokenUnauthenticated(t *testing.T) {
	fn := authFuncWithOptions("grpc-secret", nil, testLogger(), jwtAuthOptions{})
	token := signedToken(t, jwt.SigningMethodHS256, []byte("other-secret"), jwt.MapClaims{"sub": "x"})

	_, err := fn(metadataCtx(token))
	require.Error(t, err)
	assert.Equal(t, codes.Unauthenticated, status.Code(err))
}

func TestAuthFunc_MissingSubRejected(t *testing.T) {
	var logs bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn}))
	fn := authFuncWithOptions("grpc-secret", nil, logger, jwtAuthOptions{})

	controlToken := signedToken(t, jwt.SigningMethodHS256, []byte("grpc-secret"), validAuthClaims("grpc-user", "grpc-session-control"))
	controlCtx, err := fn(metadataCtx(controlToken))
	require.NoError(t, err)
	controlIdentity, ok := pb.ProcessingIdentityFromContext(controlCtx)
	require.True(t, ok)
	assert.Equal(t, "grpc-user", controlIdentity.UserID)

	for _, tc := range []struct {
		name   string
		mutate func(jwt.MapClaims)
	}{
		{name: "omitted", mutate: func(claims jwt.MapClaims) { delete(claims, "sub") }},
		{name: "empty", mutate: func(claims jwt.MapClaims) { claims["sub"] = "" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logs.Reset()
			claims := validAuthClaims("grpc-user", "grpc-session-no-sub")
			tc.mutate(claims)
			token := signedToken(t, jwt.SigningMethodHS256, []byte("grpc-secret"), claims)

			ctx, err := fn(metadataCtx(token))
			require.Error(t, err)
			assert.Nil(t, ctx)
			assert.Equal(t, codes.Unauthenticated, status.Code(err))
			assert.Contains(t, logs.String(), `"error_reason":"invalid_claims"`)

			_, parseErr := parseAndValidateJWT(context.Background(), token, "grpc-secret", nil, jwtAuthOptions{})
			require.ErrorIs(t, parseErr, errInvalidJWTClaims)
			assert.Contains(t, parseErr.Error(), "missing sub")
		})
	}
}

func TestAuthFunc_NonMapClaimsAreRejected(t *testing.T) {
	oldParseJWT := parseJWTFunc
	t.Cleanup(func() { parseJWTFunc = oldParseJWT })
	parseJWTFunc = func(string, jwt.Keyfunc, ...jwt.ParserOption) (*jwt.Token, error) {
		return &jwt.Token{Claims: &jwt.RegisteredClaims{}, Valid: true}, nil
	}

	_, err := authFuncWithOptions("test-secret", nil, testLogger(), jwtAuthOptions{})(metadataCtx("synthetic"))
	require.Error(t, err)
	assert.Equal(t, codes.Unauthenticated, status.Code(err))
}

func TestAuthFunc_MissingMetadataErrors(t *testing.T) {
	fn := authFuncWithOptions("grpc-secret", nil, testLogger(), jwtAuthOptions{})
	_, err := fn(context.Background())
	require.Error(t, err)
}

// ---------------------------------------------------------------------------
// setupGRPCServer smoke — registers services without binding a listener
// ---------------------------------------------------------------------------

func TestSetupGRPCServer_BuildsServer(t *testing.T) {
	cfg := &config.Config{JWTSecret: "smoke-secret"} // pragma: allowlist secret
	srv, healthSrv, err := setupGRPCServer(context.Background(), cfg, nil, nil, testLogger())
	require.NoError(t, err)
	require.NotNil(t, srv)
	require.NotNil(t, healthSrv)
	info := srv.GetServiceInfo()
	assert.Contains(t, info, "file_processor.v1.FileProcessingService")
	assert.Contains(t, info, "grpc.health.v1.Health")
	assert.NotContains(t, info, "grpc.reflection.v1.ServerReflection")
	assert.NotContains(t, info, "grpc.reflection.v1alpha.ServerReflection")
	srv.Stop()
}
