package workflow

import (
	"bytes"
	"errors"
	"image"
	"image/png"
	"testing"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
	"go.temporal.io/sdk/temporal"
)

func TestGetValidatedDimension_ReturnsDefaultForMissingKey(t *testing.T) {
	options := map[string]interface{}{}

	result, err := getValidatedDimension(options, "width", 800)

	assert.NoError(t, err)
	assert.Equal(t, 800, result)
}

func TestGetValidatedDimension_ReturnsDefaultForNilOptions(t *testing.T) {
	var options map[string]interface{}

	result, err := getValidatedDimension(options, "height", 600)

	assert.NoError(t, err)
	assert.Equal(t, 600, result)
}

func TestGetValidatedDimension_ParsesIntValue(t *testing.T) {
	options := map[string]interface{}{
		"width": 1024,
	}

	result, err := getValidatedDimension(options, "width", 800)

	assert.NoError(t, err)
	assert.Equal(t, 1024, result)
}

func TestGetValidatedDimension_ParsesFloat64Value(t *testing.T) {
	options := map[string]interface{}{
		"height": float64(768),
	}

	result, err := getValidatedDimension(options, "height", 600)

	assert.NoError(t, err)
	assert.Equal(t, 768, result)
}

func TestGetValidatedDimension_ErrorsOnInvalidType(t *testing.T) {
	options := map[string]interface{}{
		"width": "not-a-number",
	}

	_, err := getValidatedDimension(options, "width", 800)

	assert.Error(t, err)
	assert.Contains(t, err.Error(), "invalid string value")
}

func TestGetValidatedDimension_ErrorsOnNonPositive(t *testing.T) {
	options := map[string]interface{}{
		"width": 0,
	}

	_, err := getValidatedDimension(options, "width", 800)
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "must be positive")

	options["width"] = -100
	_, err = getValidatedDimension(options, "width", 800)
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "must be positive")
}

func TestGetValidatedDimension_ErrorsOnExceedingLimit(t *testing.T) {
	options := map[string]interface{}{
		"width": maxImageDimension + 1,
	}

	_, err := getValidatedDimension(options, "width", 800)

	assert.Error(t, err)
	assert.Contains(t, err.Error(), "exceeds maximum allowed dimension")
}

func TestSanitizeMinIOKey_ValidKeys(t *testing.T) {
	cases := []string{
		"images/profile.jpg",
		"documents/report.pdf",
		"archive.zip",
	}
	for _, tc := range cases {
		t.Run(tc, func(t *testing.T) {
			res, err := sanitizeMinIOKey(tc)
			assert.NoError(t, err)
			assert.Equal(t, tc, res)
		})
	}
}

func TestSanitizeMinIOKey_Errors(t *testing.T) {
	cases := []struct {
		name string
		key  string
	}{
		{"empty key", ""},
		{"path traversal parent", "../etc/passwd"},
		{"path traversal middle", "images/../../passwd"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := sanitizeMinIOKey(tc.key)
			assert.Error(t, err)
		})
	}
}

func TestEncodeImage_Formats(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 10, 10))

	cases := []struct {
		format     string
		wantFormat string
	}{
		{"jpeg", "jpeg"},
		{"jpg", "jpeg"},
		{"png", "png"},
		{"webp", "png"},            // transcode webp -> png
		{"gif", "jpeg"},            // fallback to jpeg
		{"unknown-format", "jpeg"}, // fallback to jpeg
	}

	for _, tc := range cases {
		t.Run(tc.format, func(t *testing.T) {
			buf, format, err := encodeImage(img, tc.format)
			assert.NoError(t, err)
			assert.NotEmpty(t, buf.Bytes())
			assert.Equal(t, tc.wantFormat, format)
		})
	}
}

func TestNewFileActivities_NilClient(t *testing.T) {
	cfg := &config.Config{MinioBucket: "test-bucket"}
	_, err := NewFileActivities(cfg, nil)
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "must not be nil")
}

func TestNewFileActivities_Success(t *testing.T) {
	cfg := &config.Config{MinioBucket: "test-bucket"}
	dummyClient, err := minio.New("localhost:9000", &minio.Options{
		Creds: credentials.NewStaticV4("access", "secret", ""),
	})
	require.NoError(t, err)

	activities, err := NewFileActivities(cfg, dummyClient)
	require.NoError(t, err)
	assert.Equal(t, "test-bucket", activities.Bucket)
	assert.Equal(t, dummyClient, activities.MinioClient)
}

func TestBuildMinIOClient(t *testing.T) {
	cfg := &config.Config{
		MinioEndpoint:  "localhost:9000",
		MinioAccessKey: "access",
		MinioSecretKey: "secret",
		MinioSecure:    false,
	}

	client, err := BuildMinIOClient(cfg)
	require.NoError(t, err)
	assert.NotNil(t, client)
}

func TestBuildMinIOClient_Error(t *testing.T) {
	cfg := &config.Config{
		MinioEndpoint: "  invalid-endpoint-with-spaces  ",
	}
	_, err := BuildMinIOClient(cfg)
	assert.Error(t, err)
}

type errAfterPrefixReader struct {
	prefix []byte
	err    error
}

func (r *errAfterPrefixReader) Read(p []byte) (int, error) {
	if len(r.prefix) > 0 {
		n := copy(p, r.prefix)
		r.prefix = r.prefix[n:]
		return n, nil
	}
	return 0, r.err
}

func encodeMinimalPNG(t *testing.T) []byte {
	t.Helper()

	var buf bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	require.NoError(t, png.Encode(&buf, img))
	require.Greater(t, buf.Len(), 33)
	return buf.Bytes()
}

func TestDecodeBoundedImage_PreservesStorageReadErrors(t *testing.T) {
	errNoSuchKey := errors.New("NoSuchKey")
	rawPNG := encodeMinimalPNG(t)

	cases := []struct {
		name   string
		prefix []byte
	}{
		{"header read error", nil},
		{"body read error", rawPNG[:len(rawPNG)-1]},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reader := &errAfterPrefixReader{
				prefix: tc.prefix,
				err:    errNoSuchKey,
			}

			_, _, err := decodeBoundedImage(reader)

			require.Error(t, err)
			assert.ErrorIs(t, err, errNoSuchKey)
			var appErr *temporal.ApplicationError
			assert.False(
				t,
				errors.As(err, &appErr) && appErr.Type() == "InvalidInputError",
				"storage read error must not be classified as InvalidInputError: %v",
				err,
			)
		})
	}
}

func TestDecodeBoundedImage_ClassifiesInvalidPayloadAsApplicationError(t *testing.T) {
	rawPNG := encodeMinimalPNG(t)

	cases := []struct {
		name string
		data []byte
	}{
		{"not an image", []byte("not an image")},
		{"empty bytes", nil},
		{"truncated png body", rawPNG[:len(rawPNG)-1]},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := decodeBoundedImage(bytes.NewReader(tc.data))

			require.Error(t, err)
			var appErr *temporal.ApplicationError
			require.ErrorAs(t, err, &appErr)
			assert.Equal(t, "InvalidInputError", appErr.Type())
		})
	}
}
