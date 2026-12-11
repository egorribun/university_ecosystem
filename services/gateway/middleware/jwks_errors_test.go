package middleware

// Coverage tests (testing session 9) for the JWKS parsing error branches.
// The happy path is already exercised by TestJWKSRefresher in auth_test.go;
// this file drives the failure branches of fetchJWKSKeySet,
// jwkToRSAPublicKey and parseRSAPublicKeyFromPEM.

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func rsaJWKSBody(t *testing.T, pub *rsa.PublicKey) []byte {
	t.Helper()
	body := struct {
		Keys []map[string]string `json:"keys"`
	}{Keys: []map[string]string{{
		"kty": "RSA",
		"n":   base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
		"e":   base64.RawURLEncoding.EncodeToString([]byte{1, 0, 1}),
	}}}
	b, err := json.Marshal(body)
	require.NoError(t, err)
	return b
}

func jwksServer(t *testing.T, status int, body []byte) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write(body) //nolint:errcheck // test handler write
	}))
	t.Cleanup(srv.Close)
	return srv
}

// ---------------------------------------------------------------------------
// fetchJWKSKeySet
// ---------------------------------------------------------------------------

func TestFetchJWKSKeySet_Success(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	srv := jwksServer(t, http.StatusOK, rsaJWKSBody(t, &key.PublicKey))

	keys, err := fetchJWKSKeySet(context.Background(), srv.Client(), srv.URL)
	require.NoError(t, err)
	pub := keys[""]
	if pub == nil {
		t.Fatal("JWKS public key must not be nil")
	}
	assert.Equal(t, key.N, pub.N)
}

func TestFetchJWKSKeySet_Non200(t *testing.T) {
	srv := jwksServer(t, http.StatusInternalServerError, []byte("boom"))
	_, err := fetchJWKSKeySet(context.Background(), srv.Client(), srv.URL)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unexpected status")
}

func TestFetchJWKSKeySet_PEMFallback(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	require.NoError(t, err)
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})

	// Body is not JSON → fetchJWKSKeySet falls back to PEM parsing.
	srv := jwksServer(t, http.StatusOK, pemBytes)
	keys, err := fetchJWKSKeySet(context.Background(), srv.Client(), srv.URL)
	require.NoError(t, err)
	pub := keys[""]
	if pub == nil {
		t.Fatal("PEM fallback public key must not be nil")
	}
	assert.Equal(t, key.N, pub.N)
}

func TestFetchJWKSKeySet_NoRSAKey(t *testing.T) {
	// Valid JSON, but the only key is EC → "no RSA key found".
	body := []byte(`{"keys":[{"kty":"EC","crv":"P-256","x":"abc","y":"def"}]}`)
	srv := jwksServer(t, http.StatusOK, body)
	_, err := fetchJWKSKeySet(context.Background(), srv.Client(), srv.URL)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "no RSA key found")
}

func TestFetchJWKSKeySet_RequestError(t *testing.T) {
	// A cancelled context makes client.Do fail before any response.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	srv := jwksServer(t, http.StatusOK, []byte("{}"))
	_, err := fetchJWKSKeySet(ctx, srv.Client(), srv.URL)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "jwks: fetch")
}

// ---------------------------------------------------------------------------
// jwkToRSAPublicKey
// ---------------------------------------------------------------------------

func TestJWKToRSAPublicKey_BadBase64(t *testing.T) {
	t.Run("bad n", func(t *testing.T) {
		_, err := jwkToRSAPublicKey("!!!not base64!!!", base64.RawURLEncoding.EncodeToString([]byte{1, 0, 1}))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "decode n")
	})
	t.Run("bad e", func(t *testing.T) {
		_, err := jwkToRSAPublicKey(base64.RawURLEncoding.EncodeToString([]byte{0x01, 0x02}), "###")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "decode e")
	})
	t.Run("valid", func(t *testing.T) {
		mod2048 := make([]byte, 256)
		mod2048[0] = 0x80
		mod2048[255] = 0x01
		pub, err := jwkToRSAPublicKey(
			base64.RawURLEncoding.EncodeToString(mod2048),
			base64.RawURLEncoding.EncodeToString([]byte{0x01, 0x00, 0x01}),
		)
		require.NoError(t, err)
		assert.Equal(t, 65537, pub.E)
		assert.Equal(t, 2048, pub.N.BitLen())
	})
	t.Run("small modulus under 2048 bits", func(t *testing.T) {
		mod1024 := make([]byte, 128)
		mod1024[0] = 0x80
		mod1024[127] = 0x01
		_, err := jwkToRSAPublicKey(
			base64.RawURLEncoding.EncodeToString(mod1024),
			base64.RawURLEncoding.EncodeToString([]byte{0x01, 0x00, 0x01}),
		)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid modulus size")
	})
	t.Run("empty n", func(t *testing.T) {
		_, err := jwkToRSAPublicKey("", base64.RawURLEncoding.EncodeToString([]byte{1, 0, 1}))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "empty modulus")
	})
	t.Run("zero n", func(t *testing.T) {
		_, err := jwkToRSAPublicKey(base64.RawURLEncoding.EncodeToString([]byte{0, 0}), base64.RawURLEncoding.EncodeToString([]byte{1, 0, 1}))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid modulus size")
	})
	t.Run("oversized n", func(t *testing.T) {
		oversized := make([]byte, 513) // 4104 bits > 4096
		oversized[0] = 1
		_, err := jwkToRSAPublicKey(base64.RawURLEncoding.EncodeToString(oversized), base64.RawURLEncoding.EncodeToString([]byte{1, 0, 1}))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid modulus size")
	})
	t.Run("empty e", func(t *testing.T) {
		_, err := jwkToRSAPublicKey(base64.RawURLEncoding.EncodeToString([]byte{1, 0, 1}), "")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid exponent length")
	})
	t.Run("oversized e", func(t *testing.T) {
		_, err := jwkToRSAPublicKey(base64.RawURLEncoding.EncodeToString([]byte{1, 0, 1}), base64.RawURLEncoding.EncodeToString([]byte{1, 0, 0, 0, 1}))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid exponent length")
	})
	t.Run("small or even e", func(t *testing.T) {
		mod2048 := make([]byte, 256)
		mod2048[0] = 0x80
		mod2048[255] = 0x01
		for _, exp := range [][]byte{{1}, {2}, {3}, {4}, {17}} {
			_, err := jwkToRSAPublicKey(base64.RawURLEncoding.EncodeToString(mod2048), base64.RawURLEncoding.EncodeToString(exp))
			require.Error(t, err)
			assert.Contains(t, err.Error(), "invalid exponent e")
		}
	})
}

// ---------------------------------------------------------------------------
// parseRSAPublicKeyFromPEM
// ---------------------------------------------------------------------------

func TestParseRSAPublicKeyFromPEM_Errors(t *testing.T) {
	t.Run("no PEM block", func(t *testing.T) {
		_, err := parseRSAPublicKeyFromPEM([]byte("definitely not pem"))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "no PEM block")
	})

	t.Run("garbage DER", func(t *testing.T) {
		garbage := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: []byte("junk-der")})
		_, err := parseRSAPublicKeyFromPEM(garbage)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "parse public key")
	})

	t.Run("non-RSA key", func(t *testing.T) {
		ec, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		require.NoError(t, err)
		der, err := x509.MarshalPKIXPublicKey(&ec.PublicKey)
		require.NoError(t, err)
		ecPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
		_, err = parseRSAPublicKeyFromPEM(ecPEM)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "not RSA")
	})

	t.Run("valid RSA", func(t *testing.T) {
		key, err := rsa.GenerateKey(rand.Reader, 2048)
		require.NoError(t, err)
		der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
		require.NoError(t, err)
		pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
		pub, err := parseRSAPublicKeyFromPEM(pemBytes)
		require.NoError(t, err)
		assert.Equal(t, key.N, pub.N)
	})

	t.Run("weak 1024-bit RSA PEM rejected", func(t *testing.T) {
		weakKey, err := rsa.GenerateKey(rand.Reader, 1024)
		require.NoError(t, err)
		der, err := x509.MarshalPKIXPublicKey(&weakKey.PublicKey)
		require.NoError(t, err)
		pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
		_, err = parseRSAPublicKeyFromPEM(pemBytes)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "invalid modulus size")

		assert.Panics(t, func() {
			NewJWTMiddlewareWithConfig("secret", string(pemBytes), nil, DefaultL1CacheConfig())
		})
	})
}

func TestJWKSKeySelectionRejectsWeakAndNonCanonicalKID(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	encode := func(v []byte) string { return base64.RawURLEncoding.EncodeToString(v) }

	t.Run("parseJWKSKeys rejects non-canonical kid", func(t *testing.T) {
		for _, badKID := range []string{" padded ", "ctrl\x00id", "line\nid"} {
			raw, marshalErr := json.Marshal(map[string]string{
				"kty": "RSA",
				"kid": badKID,
				"n":   encode(key.N.Bytes()),
				"e":   encode([]byte{1, 0, 1}),
			})
			require.NoError(t, marshalErr)
			_, parseErr := parseJWKSKeys([]json.RawMessage{raw})
			require.Error(t, parseErr)
			assert.Contains(t, parseErr.Error(), "invalid RSA key id")
		}
	})

	t.Run("jwksKeyForToken rejects non-string and non-canonical kid even with single key", func(t *testing.T) {
		keys := rsaKeySet{"only": &key.PublicKey}
		for _, badHeader := range []any{123, nil, "", "  ", " only ", "bad\x00kid"} {
			tok := jwt.NewWithClaims(jwt.SigningMethodRS256, &Claims{})
			tok.Header["kid"] = badHeader
			_, keyErr := jwksKeyForToken(tok, keys)
			require.Error(t, keyErr)
			assert.Contains(t, keyErr.Error(), "invalid kid")
		}
	})
}
