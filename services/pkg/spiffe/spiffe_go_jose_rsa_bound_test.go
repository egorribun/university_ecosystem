package spiffe

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"github.com/go-jose/go-jose/v4"
	"github.com/spiffe/go-spiffe/v2/bundle/jwtbundle"
	"github.com/spiffe/go-spiffe/v2/spiffeid"
)

func TestGoJoseRSAJWKModulusBoundary(t *testing.T) {
	td, err := spiffeid.TrustDomainFromString("example.org")
	if err != nil {
		t.Fatal("invalid fixed test trust domain")
	}
	const keyID = "rsa-modulus-boundary"
	for _, test := range []struct {
		name   string
		bits   int
		reject bool
	}{
		{name: "4096-bit-public-key", bits: 4096},
		{name: "4097-bit-public-key", bits: 4097, reject: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			// Public parser input only: no private parameters or key generation.
			modulus := make([]byte, (test.bits+7)/8)
			modulus[0] = byte(1 << uint((test.bits-1)%8))
			modulus[len(modulus)-1] |= 1
			jwks, err := json.Marshal(map[string]any{
				"keys": []map[string]string{{
					"kid": keyID,
					"kty": "RSA",
					"n":   base64.RawURLEncoding.EncodeToString(modulus),
					"e":   "AQAB",
				}},
			})
			if err != nil || len(jwks) > 1024 {
				t.Fatal("invalid bounded public JWKS fixture")
			}

			bundle, err := ParseJWTBundle(td, jwks)
			if test.reject {
				if err == nil || bundle != nil {
					t.Fatal("accepted public RSA JWK beyond the 4096-bit modulus limit")
				}
				if !strings.Contains(err.Error(), "modulus too large") {
					t.Fatal("oversized public RSA JWK failed outside the modulus bound")
				}
				return
			}
			if err != nil || bundle == nil {
				t.Fatal("rejected public RSA JWK at the 4096-bit modulus limit")
			}
			if bundle.TrustDomain() != td || len(bundle.JWTAuthorities()) != 1 {
				t.Fatal("public JWT bundle identity or authority count changed")
			}
			authority, found := bundle.FindJWTAuthority(keyID)
			public, ok := authority.(*rsa.PublicKey)
			if !found || !ok || public == nil || public.N == nil || public.E != 65537 ||
				public.N.BitLen() != test.bits || !bytes.Equal(public.N.Bytes(), modulus) {
				t.Fatal("public RSA authority did not preserve the bounded modulus and exponent")
			}
		})
	}
}

// These controls characterize the locked dependency, not a production JWT ingress.
func TestGoJoseOrdinaryRSACompactRoundTrip(t *testing.T) {
	key := newGoJoseCompatibilityKey(t)
	bundle, err := parseGoJoseCompatibilityJWK(t, goJoseCompatibilityJWK(&key.PublicKey))
	if err != nil || bundle == nil {
		t.Fatal("rejected ordinary public RSA JWKS")
	}
	if bundle.TrustDomain().String() != "example.org" || len(bundle.JWTAuthorities()) != 1 {
		t.Fatal("ordinary public JWT bundle identity or authority count changed")
	}
	authority, found := bundle.FindJWTAuthority("rsa-compatibility")
	public, ok := authority.(*rsa.PublicKey)
	if !found || !ok || public == nil || public.N == nil || public.E != 65537 ||
		public.N.BitLen() != 2048 || !public.Equal(&key.PublicKey) {
		t.Fatal("ordinary public RSA authority changed")
	}

	payload := []byte("bounded go-jose compatibility payload")
	compact := signGoJoseCompatibilityPayload(t, key, payload)
	parsed, err := jose.ParseSignedCompact(compact, []jose.SignatureAlgorithm{jose.RS256})
	if err != nil || parsed == nil {
		t.Fatal("rejected ordinary RS256 compact JWS")
	}
	verified, err := parsed.Verify(public)
	if err != nil || !bytes.Equal(verified, payload) {
		t.Fatal("ordinary RS256 compact JWS did not verify the exact payload")
	}
	assertGoJoseTamperedSignatureRejected(t, compact, public)
}

func TestGoJoseJWS32SignatureBoundary(t *testing.T) {
	key := newGoJoseCompatibilityKey(t)
	payload := []byte("bounded go-jose signature-count payload")
	compact := signGoJoseCompatibilityPayload(t, key, payload)
	atLimit := goJoseCompatibilityGeneralJWS(t, compact, 32)
	parsed, err := jose.ParseSignedJSON(atLimit, []jose.SignatureAlgorithm{jose.RS256})
	if err != nil || parsed == nil {
		t.Fatal("rejected general JWS at the 32-signature limit")
	}
	if len(parsed.Signatures) != 32 {
		t.Fatal("general JWS signature count changed")
	}
	index, _, verified, err := parsed.VerifyMulti(&key.PublicKey)
	if err != nil || index != 0 || !bytes.Equal(verified, payload) {
		t.Fatal("general JWS at the signature limit did not verify the exact payload")
	}

	overLimit := goJoseCompatibilityGeneralJWS(t, compact, 33)
	rejected, err := jose.ParseSignedJSON(overLimit, []jose.SignatureAlgorithm{jose.RS256})
	if err == nil || rejected != nil {
		t.Fatal("accepted general JWS beyond the 32-signature limit")
	}
	if !strings.Contains(err.Error(), "too many signatures in JWS; maximum is 32") {
		t.Fatal("general JWS failed outside the signature-count limit")
	}
}

func TestGoJoseRSAJWKRejectsMalformedParameters(t *testing.T) {
	key := newGoJoseCompatibilityKey(t)
	fields := goJoseCompatibilityJWK(&key.PublicKey)
	bundle, err := parseGoJoseCompatibilityJWK(t, fields)
	if err != nil || bundle == nil {
		t.Fatal("rejected the valid public RSA JWK mutation baseline")
	}

	for _, test := range []struct {
		name     string
		field    string
		exponent []byte
		omit     bool
		want     string
	}{
		{name: "missing-modulus", field: "n", omit: true, want: "missing n/e values"},
		{name: "missing-exponent", field: "e", omit: true, want: "missing n/e values"},
		{name: "zero-exponent", exponent: []byte{0}, want: "bad e value"},
		{name: "one-exponent", exponent: []byte{1}, want: "bad e value"},
		{
			name:     "signed-64-bit-overflow",
			exponent: []byte{0x80, 0, 0, 0, 0, 0, 0, 0},
			want:     "bad e value",
		},
		{
			name:     "unsigned-64-bit-overflow",
			exponent: []byte{1, 0, 0, 0, 0, 0, 0, 0, 0},
			want:     "bad e value",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			malformed := goJoseCompatibilityJWK(&key.PublicKey)
			if test.omit {
				delete(malformed, test.field)
			} else {
				malformed["e"] = base64.RawURLEncoding.EncodeToString(test.exponent)
			}
			rejected, parseErr := parseGoJoseCompatibilityJWK(t, malformed)
			if parseErr == nil || rejected != nil {
				t.Fatal("accepted malformed public RSA JWK")
			}
			if !strings.Contains(parseErr.Error(), test.want) {
				t.Fatal("public RSA JWK failed outside the expected parameter validation")
			}
		})
	}
}

func TestGoJoseRejectsNullProtectedHeader(t *testing.T) {
	for _, test := range []struct {
		name  string
		input string
		parse func(string, []jose.SignatureAlgorithm) (*jose.JSONWebSignature, error)
	}{
		{
			name:  "compact",
			input: "bnVsbA.dGVzdA.AAAA",
			parse: jose.ParseSignedCompact,
		},
		{
			name:  "general",
			input: `{"payload":"dGVzdA","signatures":[{"protected":"bnVsbA","header":{"alg":"RS256"},"signature":"AAAA"}]}`,
			parse: jose.ParseSignedJSON,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			parsed, err := test.parse(test.input, []jose.SignatureAlgorithm{jose.RS256})
			if err == nil || parsed != nil {
				t.Fatal("accepted null protected JWS header")
			}
			if !strings.Contains(err.Error(), "invalid protected header") {
				t.Fatal("null protected JWS header failed outside header validation")
			}
		})
	}
}

func newGoJoseCompatibilityKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil || key == nil || key.N == nil || key.N.BitLen() != 2048 || key.E != 65537 {
		t.Fatal("could not generate the ordinary RSA compatibility fixture")
	}
	return key
}

func goJoseCompatibilityJWK(public *rsa.PublicKey) map[string]string {
	return map[string]string{
		"kid": "rsa-compatibility",
		"kty": "RSA",
		"n":   base64.RawURLEncoding.EncodeToString(public.N.Bytes()),
		"e":   "AQAB",
	}
}

func parseGoJoseCompatibilityJWK(t *testing.T, fields map[string]string) (*jwtbundle.Bundle, error) {
	t.Helper()
	td, err := spiffeid.TrustDomainFromString("example.org")
	if err != nil {
		t.Fatal("invalid fixed compatibility trust domain")
	}
	body, err := json.Marshal(map[string]any{"keys": []map[string]string{fields}})
	if err != nil || len(body) > 1024 {
		t.Fatal("invalid bounded public JWKS compatibility fixture")
	}
	return jwtbundle.Parse(td, body)
}

func signGoJoseCompatibilityPayload(t *testing.T, key *rsa.PrivateKey, payload []byte) string {
	t.Helper()
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.RS256, Key: key}, nil)
	if err != nil || signer == nil {
		t.Fatal("could not create the RS256 compatibility signer")
	}
	signed, err := signer.Sign(payload)
	if err != nil || signed == nil {
		t.Fatal("could not sign the compatibility payload")
	}
	compact, err := signed.CompactSerialize()
	if err != nil || compact == "" || len(compact) > 1024 {
		t.Fatal("invalid bounded compact JWS compatibility fixture")
	}
	return compact
}

func assertGoJoseTamperedSignatureRejected(t *testing.T, compact string, public *rsa.PublicKey) {
	t.Helper()
	parts := strings.Split(compact, ".")
	if len(parts) != 3 {
		t.Fatal("invalid compact JWS segment count")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(signature) == 0 {
		t.Fatal("invalid compact JWS signature fixture")
	}
	signature[0] ^= 1
	parts[2] = base64.RawURLEncoding.EncodeToString(signature)
	tampered, err := jose.ParseSignedCompact(strings.Join(parts, "."), []jose.SignatureAlgorithm{jose.RS256})
	if err != nil || tampered == nil {
		t.Fatal("tampered compact JWS failed before signature verification")
	}
	verified, err := tampered.Verify(public)
	if err == nil || verified != nil {
		t.Fatal("accepted a tampered RS256 signature")
	}
}

func goJoseCompatibilityGeneralJWS(t *testing.T, compact string, count int) string {
	t.Helper()
	parts := strings.Split(compact, ".")
	if len(parts) != 3 || count < 1 || count > 33 {
		t.Fatal("invalid bounded general JWS fixture parameters")
	}
	signatures := make([]map[string]string, count)
	for index := range signatures {
		signatures[index] = map[string]string{
			"protected": parts[0],
			"signature": parts[2],
		}
	}
	body, err := json.Marshal(map[string]any{
		"payload":    parts[1],
		"signatures": signatures,
	})
	if err != nil || len(body) > 32*1024 {
		t.Fatal("invalid bounded general JWS compatibility fixture")
	}
	return string(body)
}

// The dependency skips an oversized RSA JWK without an error; ParseJWTBundle
// exists because of that, so a future dependency change shows up here first.
func TestGoSpiffeSkipsOversizedRSAJWKWithoutError(t *testing.T) {
	td, err := spiffeid.TrustDomainFromString("example.org")
	if err != nil {
		t.Fatal("invalid fixed test trust domain")
	}
	jwks := oversizedRSAJWKS(t, 4097)
	bundle, err := jwtbundle.Parse(td, jwks)
	if err != nil || bundle == nil {
		t.Fatal("dependency no longer skips an oversized RSA JWK silently")
	}
	if len(bundle.JWTAuthorities()) != 0 {
		t.Fatal("dependency accepted an oversized RSA JWK as an authority")
	}
}

func TestParseJWTBundleBoundsRSAModulus(t *testing.T) {
	td, err := spiffeid.TrustDomainFromString("example.org")
	if err != nil {
		t.Fatal("invalid fixed test trust domain")
	}
	// 4105 bits need 514 bytes, so the standard encoding carries padding.
	paddedModulus := base64.URLEncoding.EncodeToString(oversizedModulus(MaxRSAModulusBits + 9))
	if !strings.HasSuffix(paddedModulus, "=") {
		t.Fatal("padded modulus fixture lost its padding")
	}

	for _, test := range []struct {
		name string
		jwks []byte
		want string
	}{
		{
			name: "oversized",
			jwks: oversizedRSAJWKS(t, MaxRSAModulusBits+1),
			want: "modulus too large (4097 bits, maximum 4096)",
		},
		{
			name: "oversized-after-ordinary-key",
			jwks: appendOversizedKey(t, oversizedRSAJWKS(t, MaxRSAModulusBits+1)),
			want: "invalid RSA key 1 in JWT bundle: modulus too large",
		},
		{
			name: "oversized-padded-base64",
			jwks: rsaJWKS(t, paddedModulus),
			want: "modulus too large (4105 bits, maximum 4096)",
		},
		{name: "not-json", jwks: []byte("{"), want: "unable to parse JWKS"},
	} {
		t.Run("rejects-"+test.name, func(t *testing.T) {
			bundle, err := ParseJWTBundle(td, test.jwks)
			if err == nil || bundle != nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("%s was not rejected with %q", test.name, test.want)
			}
		})
	}

	zeroPadded := rsaJWKS(t, base64.RawURLEncoding.EncodeToString(
		append([]byte{0}, oversizedModulus(MaxRSAModulusBits)...)))
	for _, test := range []struct {
		name        string
		jwks        []byte
		authorities int
	}{
		{name: "zero-padded-modulus-at-limit", jwks: zeroPadded, authorities: 1},
	} {
		t.Run("accepts-"+test.name, func(t *testing.T) {
			bundle, err := ParseJWTBundle(td, test.jwks)
			if err != nil || bundle == nil || len(bundle.JWTAuthorities()) != test.authorities {
				t.Fatalf("%s changed bundle parsing", test.name)
			}
		})
	}

	// Malformed or non-RSA keys are not oversized; ParseJWTBundle must delegate
	// them to jwtbundle.Parse and preserve its exact outcome.
	nonRSA := strings.Replace(string(oversizedRSAJWKS(t, MaxRSAModulusBits+1)), `"RSA"`, `"EC"`, 1)
	for _, test := range []struct {
		name    string
		jwks    []byte
		wantErr bool
	}{
		{name: "non-rsa-key", jwks: []byte(nonRSA)},
		{name: "non-object-key", jwks: []byte(`{"keys":[1]}`), wantErr: true},
		{name: "invalid-encoding", jwks: []byte(`{"keys":[{"kid":"a","kty":"RSA","n":"***","e":"AQAB"}]}`), wantErr: true},
		{name: "empty-modulus", jwks: []byte(`{"keys":[{"kid":"a","kty":"RSA","n":"","e":"AQAB"}]}`)},
		{name: "missing-exponent", jwks: []byte(`{"keys":[{"kid":"a","kty":"RSA","n":"AQAB"}]}`), wantErr: true},
	} {
		t.Run("delegates-"+test.name, func(t *testing.T) {
			wantBundle, wantErr := jwtbundle.Parse(td, test.jwks)
			if test.wantErr && wantErr == nil {
				t.Fatalf("expected jwtbundle.Parse to reject %s", test.name)
			}
			bundle, err := ParseJWTBundle(td, test.jwks)
			if wantErr != nil {
				if err == nil || bundle != nil {
					t.Fatalf("%s did not preserve jwtbundle.Parse error %v (bundle=%v, err=%v)", test.name, wantErr, bundle, err)
				}
				if strings.Contains(err.Error(), "modulus too large") {
					t.Fatalf("%s was treated as an oversized modulus: %v", test.name, err)
				}
				if err.Error() != wantErr.Error() {
					t.Fatalf("%s error = %q, want %q", test.name, err.Error(), wantErr.Error())
				}
				return
			}
			if err != nil || bundle == nil || wantBundle == nil {
				t.Fatalf("%s unexpected outcome: got (%v, %v), want (%v, %v)", test.name, bundle, err, wantBundle, wantErr)
			}
			if len(bundle.JWTAuthorities()) != len(wantBundle.JWTAuthorities()) {
				t.Fatalf("%s authorities = %d, want %d", test.name, len(bundle.JWTAuthorities()), len(wantBundle.JWTAuthorities()))
			}
		})
	}
}

func TestModulusBits(t *testing.T) {
	for _, test := range []struct {
		modulus []byte
		want    int
	}{
		{nil, 0},
		{[]byte{0, 0}, 0},
		{[]byte{1}, 1},
		{[]byte{0x80}, 8},
		{[]byte{0, 0x01, 0xff}, 9},
	} {
		if got := modulusBits(test.modulus); got != test.want {
			t.Fatalf("modulusBits(%x) = %d, want %d", test.modulus, got, test.want)
		}
	}
}

func oversizedModulus(bitLen int) []byte {
	modulus := make([]byte, (bitLen+7)/8)
	modulus[0] = byte(1 << uint((bitLen-1)%8))
	modulus[len(modulus)-1] |= 1
	return modulus
}

func oversizedRSAJWKS(t *testing.T, bitLen int) []byte {
	t.Helper()
	return rsaJWKS(t, base64.RawURLEncoding.EncodeToString(oversizedModulus(bitLen)))
}

func rsaJWKS(t *testing.T, modulus string) []byte {
	t.Helper()
	jwks, err := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kid": "bounded", "kty": "RSA", "e": "AQAB", "n": modulus,
	}}})
	if err != nil {
		t.Fatal("invalid JWKS fixture")
	}
	return jwks
}

func appendOversizedKey(t *testing.T, oversized []byte) []byte {
	t.Helper()
	var set struct {
		Keys []map[string]string `json:"keys"`
	}
	if err := json.Unmarshal(oversized, &set); err != nil {
		t.Fatal("invalid oversized JWKS fixture")
	}
	valid := map[string]string{
		"kid": "ordinary", "kty": "RSA", "e": "AQAB",
		"n": base64.RawURLEncoding.EncodeToString(oversizedModulus(2048)),
	}
	jwks, err := json.Marshal(map[string]any{"keys": []map[string]string{valid, set.Keys[0]}})
	if err != nil {
		t.Fatal("invalid mixed JWKS fixture")
	}
	return jwks
}
