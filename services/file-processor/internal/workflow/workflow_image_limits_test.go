package workflow

import (
	"bytes"
	"context"
	"errors"
	"image"
	"io"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/temporal"
)

func TestResizeImageActivityRejectsOversizedSourceBeforeUpload(t *testing.T) {
	tests := []struct {
		name   string
		width  int
		height int
	}{
		{name: "dimension limit", width: maxImageDimension + 1, height: 1},
		{name: "pixel limit", width: 3000, height: 2667},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			fs := &fakeS3{getBody: makeRGBAPNG(t, test.width, test.height)}
			server := httptest.NewServer(fs.handler())
			defer server.Close()

			activities := &FileActivities{
				MinioClient: minioClientFor(t, server.URL),
				Bucket:      "bucket",
			}
			job := ProcessJob{
				ID:        "oversized-source",
				SourceKey: "in/large.png",
				DestKey:   "out/large.png",
			}

			result, err := activities.ResizeImageActivity(context.Background(), job)

			assert.Nil(t, result)
			require.Error(t, err)
			var applicationErr *temporal.ApplicationError
			require.ErrorAs(t, err, &applicationErr)
			assert.Equal(t, "FileTooLargeError", applicationErr.Type())
			assert.Empty(t, fs.putBody, "oversized source must be rejected before upload")
		})
	}
}

func TestValidateImageConfigBoundsDimensionsAndPixelCount(t *testing.T) {
	tests := []struct {
		name        string
		width       int
		height      int
		wantErrType string
	}{
		{name: "zero width", width: 0, height: 1, wantErrType: "InvalidInputError"},
		{name: "zero height", width: 1, height: 0, wantErrType: "InvalidInputError"},
		{name: "width over limit", width: maxImageDimension + 1, height: 1, wantErrType: "FileTooLargeError"},
		{name: "height over limit", width: 1, height: maxImageDimension + 1, wantErrType: "FileTooLargeError"},
		{name: "pixel count over limit", width: 3000, height: 2667, wantErrType: "FileTooLargeError"},
		{name: "pixel count at limit", width: 4000, height: 2000},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := validateImageConfig(image.Config{Width: test.width, Height: test.height})
			if test.wantErrType == "" {
				require.NoError(t, err)
				return
			}

			require.Error(t, err)
			var applicationErr *temporal.ApplicationError
			require.True(t, errors.As(err, &applicationErr))
			assert.Equal(t, test.wantErrType, applicationErr.Type())
		})
	}
}

func TestDecodeBoundedImageRejectsOversizedMetadata(t *testing.T) {
	image.RegisterFormat(
		"oversized-header-test",
		"XHDR",
		func(io.Reader) (image.Image, error) {
			return nil, errors.New("decode should not run")
		},
		func(reader io.Reader) (image.Config, error) {
			read, err := io.Copy(io.Discard, reader)
			if err != nil {
				return image.Config{}, err
			}
			if read >= maxImageConfigBytes {
				return image.Config{}, errors.New("metadata fixture exceeds the config limit")
			}
			return image.Config{Width: 1, Height: 1}, nil
		},
	)
	data := append([]byte("XHDR"), bytes.Repeat([]byte{'x'}, maxImageConfigBytes+1)...)

	_, _, err := decodeBoundedImage(bytes.NewReader(data))

	require.Error(t, err)
	var applicationErr *temporal.ApplicationError
	require.True(t, errors.As(err, &applicationErr))
	assert.Equal(t, "FileTooLargeError", applicationErr.Type())
}

type countingPayloadReader struct {
	prefix []byte
	pos    int
	total  int64
	read   int64
}

func (r *countingPayloadReader) Read(p []byte) (int, error) {
	if r.pos < len(r.prefix) {
		n := copy(p, r.prefix[r.pos:])
		r.pos += n
		r.read += int64(n)
		return n, nil
	}
	if r.read >= r.total {
		return 0, io.EOF
	}
	rem := r.total - r.read
	if int64(len(p)) > rem {
		p = p[:rem]
	}
	for i := range p {
		p[i] = 'z'
	}
	r.read += int64(len(p))
	return len(p), nil
}

func TestDecodeBoundedImageCapsPostHeaderPayloadRead(t *testing.T) {
	image.RegisterFormat(
		"oversized-body-test",
		"OVRS",
		func(reader io.Reader) (image.Image, error) {
			n, err := io.Copy(io.Discard, reader)
			if err != nil {
				return nil, err
			}
			if n <= 4 {
				return nil, io.ErrUnexpectedEOF
			}
			return nil, errors.New("unexpected EOF after bounded read")
		},
		func(io.Reader) (image.Config, error) {
			return image.Config{Width: 1, Height: 1}, nil
		},
	)

	t.Run("rejects truncated body under decode cap with codec error", func(t *testing.T) {
		_, _, err := decodeBoundedImage(bytes.NewReader([]byte("OVRS")))
		var appErr *temporal.ApplicationError
		require.ErrorAs(t, err, &appErr)
		assert.Equal(t, "InvalidInputError", appErr.Type())
		assert.Contains(t, err.Error(), io.ErrUnexpectedEOF.Error())
	})

	oldLimit := maxImageDecodeBytes
	maxImageDecodeBytes = 64
	t.Cleanup(func() { maxImageDecodeBytes = oldLimit })

	src := &countingPayloadReader{
		prefix: []byte("OVRS"),
		total:  10 << 20, // 10 MiB stream
	}
	_, _, err := decodeBoundedImage(src)

	require.Error(t, err)
	var applicationErr *temporal.ApplicationError
	require.True(t, errors.As(err, &applicationErr))
	assert.Equal(t, "FileTooLargeError", applicationErr.Type())
	// image.DecodeConfig buffers up to 4096 bytes in its internal bufio.Reader;
	// decodeLimit must stop before reading any significant fraction of the 10 MiB stream.
	assert.LessOrEqual(t, src.read, int64(4096+128), "decodeBoundedImage must stop reading once maxImageDecodeBytes is exhausted")
}
