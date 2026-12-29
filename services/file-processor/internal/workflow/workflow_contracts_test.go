package workflow

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type contentTypeCaptureS3 struct {
	mu             sync.Mutex
	getBody        []byte
	getContentType string
	putContentType string
	putCalls       int
}

func (s *contentTypeCaptureS3) handler(t *testing.T) http.HandlerFunc {
	t.Helper()
	return func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			w.Header().Set("Content-Type", s.getContentType)
			w.Header().Set("ETag", `"deadbeef"`)
			w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
			w.Header().Set("Accept-Ranges", "bytes")
			w.Header().Set("Content-Length", strconv.Itoa(len(s.getBody)))
			w.WriteHeader(http.StatusOK)
			if r.Method == http.MethodGet {
				if _, err := w.Write(s.getBody); err != nil {
					t.Errorf("write object body: %v", err)
				}
			}
		case http.MethodPut:
			if _, err := io.Copy(io.Discard, r.Body); err != nil {
				t.Errorf("read uploaded object body: %v", err)
			}
			s.mu.Lock()
			s.putContentType = r.Header.Get("Content-Type")
			s.putCalls++
			s.mu.Unlock()
			w.Header().Set("ETag", `"deadbeef"`)
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}
}

func (s *contentTypeCaptureS3) uploadInfo() (int, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.putCalls, s.putContentType
}

func TestResizeImageActivity_SetsAllowlistedContentTypeOnUpload(t *testing.T) {
	pngBytes := makeRGBAPNG(t, 10, 10)

	var jpegBuf bytes.Buffer
	require.NoError(t, jpeg.Encode(&jpegBuf, image.NewRGBA(image.Rect(0, 0, 10, 10)), nil))

	// Registering image/gif in this test exercises the fallback-to-JPEG upload content type.
	var gifBuf bytes.Buffer
	paletted := image.NewPaletted(image.Rect(0, 0, 10, 10), color.Palette{color.White, color.Black})
	require.NoError(t, gif.Encode(&gifBuf, paletted, nil))

	cases := []struct {
		name            string
		source          []byte
		sourceMIME      string
		wantContentType string
	}{
		{name: "png", source: pngBytes, sourceMIME: "image/png", wantContentType: "image/png"},
		{name: "jpeg", source: jpegBuf.Bytes(), sourceMIME: "image/jpeg", wantContentType: "image/jpeg"},
		{name: "gif falls back to jpeg", source: gifBuf.Bytes(), sourceMIME: "image/gif", wantContentType: "image/jpeg"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := &contentTypeCaptureS3{getBody: tc.source, getContentType: tc.sourceMIME}
			srv := httptest.NewServer(store.handler(t))
			t.Cleanup(srv.Close)

			activities := &FileActivities{MinioClient: minioClientFor(t, srv.URL), Bucket: "bucket"}
			res, err := activities.ResizeImageActivity(context.Background(), ProcessJob{
				ID:        "mime-" + tc.name,
				Type:      "image_resize",
				SourceKey: "in/source",
				DestKey:   "out/result",
				Options:   map[string]interface{}{"width": 5, "height": 5},
			})

			require.NoError(t, err)
			require.True(t, res.Success)
			calls, contentType := store.uploadInfo()
			assert.Equal(t, 1, calls)
			assert.Equal(t, tc.wantContentType, contentType)
		})
	}
}
