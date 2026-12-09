package middleware

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWave2_GO014_JWKSClientDisablesRedirectsWithoutMTLSAndFiltersUseAlg(t *testing.T) {
	t.Run("non-mTLS JWKS HTTP client refuses redirects", func(t *testing.T) {
		redirectTargetHit := false
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			redirectTargetHit = true
			w.WriteHeader(http.StatusOK)
		}))
		defer target.Close()

		redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL, http.StatusFound)
		}))
		defer redirector.Close()

		m := &JWTMiddleware{}
		client := m.newJWKSHTTPClient()
		resp, err := client.Get(redirector.URL)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusFound, resp.StatusCode, "non-mTLS JWKS client must not follow redirects")
		assert.False(t, redirectTargetHit, "redirect target must not be contacted")
	})

	t.Run("parseJWKSKeys filters out encryption and non-RS256 keys", func(t *testing.T) {
		priv, err := rsa.GenerateKey(rand.Reader, 2048)
		require.NoError(t, err)
		nB64 := base64.RawURLEncoding.EncodeToString(priv.N.Bytes())
		eB64 := base64.RawURLEncoding.EncodeToString(big.NewInt(int64(priv.E)).Bytes())

		encKey, err := json.Marshal(map[string]string{"kty": "RSA", "kid": "enc-1", "use": "enc", "alg": "RS256", "n": nB64, "e": eB64})
		require.NoError(t, err)
		wrongAlgKey, err := json.Marshal(map[string]string{"kty": "RSA", "kid": "ps-1", "use": "sig", "alg": "PS256", "n": nB64, "e": eB64})
		require.NoError(t, err)
		validSigKey, err := json.Marshal(map[string]string{"kty": "RSA", "kid": "sig-1", "use": "sig", "alg": "RS256", "n": nB64, "e": eB64})
		require.NoError(t, err)
		validImplicitKey, err := json.Marshal(map[string]string{"kty": "RSA", "kid": "sig-2", "n": nB64, "e": eB64})
		require.NoError(t, err)

		// Only invalid use/alg keys must fail closed with no usable RSA keys.
		_, err = parseJWKSKeys([]json.RawMessage{encKey, wrongAlgKey})
		require.Error(t, err, "encryption and non-RS256 keys must be skipped")

		// Mixed JWKS must retain only sig/RS256 (or omitted use/alg) keys.
		keys, err := parseJWKSKeys([]json.RawMessage{encKey, wrongAlgKey, validSigKey, validImplicitKey})
		require.NoError(t, err)
		assert.Len(t, keys, 2)
		assert.Contains(t, keys, "sig-1")
		assert.Contains(t, keys, "sig-2")
		assert.NotContains(t, keys, "enc-1")
		assert.NotContains(t, keys, "ps-1")
	})
}
