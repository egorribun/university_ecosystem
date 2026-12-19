package spiffe

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/bits"
	"strings"

	"github.com/spiffe/go-spiffe/v2/bundle/jwtbundle"
	"github.com/spiffe/go-spiffe/v2/spiffeid"
)

// MaxRSAModulusBits is the largest RSA public modulus accepted in a JWT bundle.
const MaxRSAModulusBits = 4096

// ParseJWTBundle parses an RFC 7517 JWKS JWT bundle like jwtbundle.Parse, but
// first rejects any RSA key whose modulus exceeds MaxRSAModulusBits.
//
// It is the mandatory entry point for parsing SPIFFE JWT bundles in this
// repository. go-spiffe 2.10 ignores keys that go-jose reports as unsupported,
// which includes an oversized RSA modulus, so calling jwtbundle.Parse directly
// silently drops such a key from the bundle instead of failing the parse.
func ParseJWTBundle(trustDomain spiffeid.TrustDomain, jwks []byte) (*jwtbundle.Bundle, error) {
	var set struct {
		Keys []json.RawMessage `json:"keys"`
	}
	if err := json.Unmarshal(jwks, &set); err != nil {
		return nil, fmt.Errorf("unable to parse JWKS: %w", err)
	}
	for index, raw := range set.Keys {
		var key struct {
			Kty string `json:"kty"`
			N   string `json:"n"`
		}
		// A malformed key is left to jwtbundle.Parse, which reports it.
		if json.Unmarshal(raw, &key) != nil || key.Kty != "RSA" {
			continue
		}
		modulus, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(key.N, "="))
		if err != nil {
			continue
		}
		if size := modulusBits(modulus); size > MaxRSAModulusBits {
			return nil, fmt.Errorf(
				"invalid RSA key %d in JWT bundle: modulus too large (%d bits, maximum %d)",
				index, size, MaxRSAModulusBits,
			)
		}
	}
	return jwtbundle.Parse(trustDomain, jwks)
}

// modulusBits returns the bit length of a big-endian unsigned integer.
func modulusBits(modulus []byte) int {
	for i, b := range modulus {
		if b != 0 {
			return (len(modulus)-i-1)*8 + bits.Len8(b)
		}
	}
	return 0
}
