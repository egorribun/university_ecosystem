package objectkey

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestNormalizeAllowsSingleDotPrefixedObjectNames(t *testing.T) {
	for _, key := range []string{".profile.png", ".meta/info.json", "a/.hidden"} {
		t.Run(key, func(t *testing.T) {
			got, err := Normalize(key)
			require.NoError(t, err)
			require.Equal(t, key, got)
		})
	}
}
