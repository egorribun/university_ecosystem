package config

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLoad_JWTIssuerMatchesPythonStripSemantics(t *testing.T) {
	t.Setenv("VITE_ENVIRONMENT", "development")

	astral512 := strings.Repeat("😀", 512)
	astral513 := strings.Repeat("😀", 513)
	cases := []struct {
		name      string
		issuer    string
		want      string
		wantError bool
	}{
		{name: "file separator is stripped", issuer: "\x1cissuer\x1c", want: "issuer"},
		{name: "group separator is stripped", issuer: "\x1dissuer\x1d", want: "issuer"},
		{name: "record separator is stripped", issuer: "\x1eissuer\x1e", want: "issuer"},
		{name: "unit separator is stripped", issuer: "\x1fissuer\x1f", want: "issuer"},
		{name: "next line is stripped", issuer: "\u0085issuer\u0085", want: "issuer"},
		{name: "BOM is preserved", issuer: "\ufeffissuer\ufeff", want: "\ufeffissuer\ufeff"},
		{name: "512 astral code points accepted", issuer: astral512, want: astral512},
		{name: "513 astral code points rejected", issuer: astral513, wantError: true},
		{name: "embedded C0 rejected", issuer: "issuer\x1cinside", wantError: true},
		{name: "blank after Python strip rejected", issuer: "\x1c\x1f\u0085", wantError: true},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Setenv("JWT_SECRET", randomStrongTestValue(t))
			t.Setenv("JWT_ISSUER", testCase.issuer)
			cfg, err := Load()
			if testCase.wantError {
				require.ErrorContains(t, err, "JWT_ISSUER")
				require.Nil(t, cfg)
				return
			}
			require.NoError(t, err)
			require.Equal(t, testCase.want, cfg.JWTIssuer)
		})
	}
}
