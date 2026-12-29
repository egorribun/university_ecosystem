package jobcontract

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestValidateRejectsJSONNumberOptionValue(t *testing.T) {
	tests := []struct {
		name  string
		value json.Number
	}{
		{name: "short number", value: json.Number("100")},
		{name: "oversized number", value: json.Number(strings.Repeat("1", MaxOptionValueLen+1))},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := Validate("job-1", "image_resize", "in/a.png", "out/a.png", map[string]interface{}{
				"width": tc.value,
			})
			requireCode(t, err, "invalid_option_value")
		})
	}
}
