package workflow

// Extra unit tests for branches not yet reached by workflow_coverage_test.go:
//
//   encodeImage — JPEG, WebP→PNG transcode, and unknown-format (default) branches
//   sanitizeMinIOKey — empty key branch
//   NewFileActivities — nil minioClient guard
//   BuildMinIOClient — construction with explicit HTTP transport (smoke test)
//
// (Testing session 17 — coverage climb for file-processor/internal/workflow/workflow.go.)

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
	"go.temporal.io/sdk/temporal"
	"go.uber.org/goleak"
)

var (
	slowDecodeMu      sync.Mutex
	slowDecodeOnStart func()
	slowDecodeOnExit  func()
)

func init() {
	image.RegisterFormat("panickingformat", "PANIC", func(r io.Reader) (image.Image, error) {
		panic("simulated panic in image decoder")
	}, func(r io.Reader) (image.Config, error) {
		return image.Config{Width: 1, Height: 1}, nil
	})
	image.RegisterFormat("slowcancelformat", "SLOW", func(r io.Reader) (image.Image, error) {
		slowDecodeMu.Lock()
		onStart := slowDecodeOnStart
		onExit := slowDecodeOnExit
		slowDecodeMu.Unlock()
		if onStart != nil {
			onStart()
		}
		_, err := io.ReadAll(r)
		time.Sleep(25 * time.Millisecond)
		if onExit != nil {
			onExit()
		}
		if err != nil {
			return nil, err
		}
		return nil, errors.New("unexpected eof")
	}, func(r io.Reader) (image.Config, error) {
		buf := make([]byte, 4)
		if _, err := io.ReadFull(r, buf); err != nil {
			return image.Config{}, err
		}
		return image.Config{Width: 1, Height: 1}, nil
	})
}

// ── encodeImage ───────────────────────────────────────────────────────────────

func TestEncodeImage_JPEG(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 10, 10))
	buf, format, err := encodeImage(img, "jpeg")
	require.NoError(t, err)
	assert.Equal(t, "jpeg", format)
	require.NotEmpty(t, buf.Bytes())
	// Sanity-check: decode it back.
	_, err = jpeg.Decode(bytes.NewReader(buf.Bytes()))
	require.NoError(t, err)
}

func TestEncodeImage_JPGAlias(t *testing.T) {
	// "jpg" hits the same case arm as "jpeg".
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	buf, format, err := encodeImage(img, "jpg")
	require.NoError(t, err)
	assert.Equal(t, "jpg", format)
	require.NotEmpty(t, buf.Bytes())
}

func TestEncodeImage_WebP_TranscodesToPNG(t *testing.T) {
	// "webp" is re-encoded as PNG (Go stdlib has no WebP encoder).
	// Returned format must be "png".
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	buf, format, err := encodeImage(img, "webp")
	require.NoError(t, err)
	assert.Equal(t, "png", format)
	require.NotEmpty(t, buf.Bytes())
}

func TestEncodeImage_UnknownFormat_FallsBackToJPEG(t *testing.T) {
	// An unrecognised format (e.g. "tiff") should fall through to the default
	// case which JPEG-encodes the image and returns outFormat = "jpeg".
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	buf, format, err := encodeImage(img, "tiff")
	require.NoError(t, err)
	assert.Equal(t, "jpeg", format, "unknown format should produce JPEG output")
	require.NotEmpty(t, buf.Bytes())
}

func TestEncodeImage_EncoderErrorsAreReturned(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	encodeErr := errors.New("synthetic encoder failure")

	oldJPEGEncode := jpegEncodeFunc
	oldPNGEncode := pngEncodeFunc
	t.Cleanup(func() {
		jpegEncodeFunc = oldJPEGEncode
		pngEncodeFunc = oldPNGEncode
	})

	jpegEncodeFunc = func(io.Writer, image.Image, *jpeg.Options) error {
		return encodeErr
	}
	_, _, err := encodeImage(img, "jpeg")
	require.ErrorIs(t, err, encodeErr)
	_, _, err = encodeImage(img, "tiff")
	require.ErrorIs(t, err, encodeErr)

	pngEncodeFunc = func(io.Writer, image.Image) error {
		return encodeErr
	}
	_, _, err = encodeImage(img, "png")
	require.ErrorIs(t, err, encodeErr)
	_, _, err = encodeImage(img, "webp")
	require.ErrorContains(t, err, "webp→png transcode")
	require.ErrorIs(t, err, encodeErr)
}

type deadlineProbe struct {
	err    error
	called bool
}

func (p *deadlineProbe) SetReadDeadline(time.Time) error {
	p.called = true
	return p.err
}

func TestApplyDecodeDeadline_PropagatesDeadlineWithoutFailingDecode(t *testing.T) {
	probe := &deadlineProbe{err: errors.New("synthetic deadline failure")}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	applyDecodeDeadline(probe, ctx)
	assert.True(t, probe.called)
}

func TestDownloadAndDecodeImage_GetObjectErrorIsReturned(t *testing.T) {
	oldGetObject := getObjectFunc
	t.Cleanup(func() { getObjectFunc = oldGetObject })
	getObjectFunc = func(*minio.Client, context.Context, string, string, minio.GetObjectOptions) (*minio.Object, error) {
		return nil, errors.New("synthetic get object failure")
	}

	activities := &FileActivities{MinioClient: &minio.Client{}, Bucket: "test-bucket"}
	_, _, err := activities.downloadAndDecodeImage(context.Background(), "image.png")
	require.EqualError(t, err, "synthetic get object failure")
}

// ── sanitizeMinIOKey ─────────────────────────────────────────────────────────

func TestSanitizeMinIOKey_EmptyKey(t *testing.T) {
	_, err := sanitizeMinIOKey("")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "object key must not be empty")
}

func TestSanitizeMinIOKey_ValidKey(t *testing.T) {
	clean, err := sanitizeMinIOKey("uploads/images/photo.png")
	require.NoError(t, err)
	assert.Equal(t, "uploads/images/photo.png", clean)
}

func TestSanitizeMinIOKey_TraversalRejected(t *testing.T) {
	_, err := sanitizeMinIOKey("../../etc/shadow")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "path traversal")
}

func TestSanitizeMinIOKey_AbsoluteKeysRejected(t *testing.T) {
	for _, key := range []string{"/etc/shadow", `\\etc\\shadow`} {
		_, err := sanitizeMinIOKey(key)
		require.Error(t, err, "absolute key %q must be rejected", key)
		assert.Contains(t, err.Error(), "absolute path")
	}
}

// ── NewFileActivities ─────────────────────────────────────────────────────────

func TestNewFileActivities_NilConfigReturnsError(t *testing.T) {
	_, err := NewFileActivities(nil, &minio.Client{})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "cfg must not be nil")
}

func TestNewFileActivities_NilClientReturnsError(t *testing.T) {
	cfg := &config.Config{MinioBucket: "bucket"}
	_, err := NewFileActivities(cfg, nil)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "minioClient must not be nil")
}

func TestNewFileActivities_ValidClient(t *testing.T) {
	cfg := &config.Config{MinioBucket: "test-bucket"}
	// Use the helper from workflow_coverage_test.go to build a real *minio.Client.
	srv := httptest.NewServer((&fakeS3{}).handler())
	defer srv.Close()

	client := minioClientFor(t, srv.URL)
	activities, err := NewFileActivities(cfg, client)
	require.NoError(t, err)
	require.NotNil(t, activities)
	assert.Equal(t, "test-bucket", activities.Bucket)
}

// ── BuildMinIOClient ──────────────────────────────────────────────────────────

func TestBuildMinIOClient_Smoke(t *testing.T) {
	// BuildMinIOClient is a factory; it does NOT connect eagerly — it only builds
	// the transport + minio.Client struct. Verify it returns a non-nil client for
	// a well-formed (but fake) endpoint.
	cfg := &config.Config{
		MinioEndpoint:  "localhost:9000",
		MinioAccessKey: "minioadmin",
		MinioSecretKey: "minioadmin",
		MinioSecure:    false,
		MinioBucket:    "bucket",
	}
	client, err := BuildMinIOClient(cfg)
	require.NoError(t, err)
	require.NotNil(t, client)
}

func TestBuildMinIOClient_NilConfigReturnsError(t *testing.T) {
	_, err := BuildMinIOClient(nil)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "cfg must not be nil")
}

func TestGetValidatedDimension_Float64EdgeCases(t *testing.T) {
	for _, v := range []float64{math.NaN(), math.Inf(1), 0, -5} {
		_, err := getValidatedDimension(map[string]interface{}{"width": v}, "width", 800)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "must be positive")
	}
	_, err := getValidatedDimension(map[string]interface{}{"width": float64(maxImageDimension + 1)}, "width", 800)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "exceeds maximum allowed dimension")
}

// ── getValidatedDimension — additional branches ───────────────────────────────

func TestGetValidatedDimension_UsesDefaultWhenKeyAbsent(t *testing.T) {
	// When the key is not present in options, the default value is returned.
	val, err := getValidatedDimension(map[string]interface{}{}, "width", 800)
	require.NoError(t, err)
	assert.Equal(t, 800, val)
}

func TestGetValidatedDimension_ZeroValueReturnsError(t *testing.T) {
	_, err := getValidatedDimension(map[string]interface{}{"width": 0}, "width", 800)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "must be positive")
}

func TestGetValidatedDimension_ExceedsMaxDimensionReturnsError(t *testing.T) {
	_, err := getValidatedDimension(map[string]interface{}{"width": 9999}, "width", 800)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "exceeds maximum")
}

func TestGetValidatedDimension_Float64Value(t *testing.T) {
	// JSON-decoded numbers arrive as float64; ensure they're handled correctly.
	val, err := getValidatedDimension(map[string]interface{}{"height": float64(720)}, "height", 600)
	require.NoError(t, err)
	assert.Equal(t, 720, val)
}

// ── downloadAndDecodeImage — context cancellation ─────────────────────────────

func TestDownloadAndDecodeImage_ContextCancelledDuringFetch(t *testing.T) {
	fs := &fakeS3{getBody: makeRGBAPNG(t, 200, 200)}
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()

	a := &FileActivities{MinioClient: minioClientFor(t, srv.URL), Bucket: "bucket"}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	img, format, err := a.downloadAndDecodeImage(ctx, "in/img.png")
	require.Error(t, err, "a pre-cancelled fetch must not report success")
	require.Nil(t, img)
	require.Empty(t, format)
	// The decoder also finishes on a cancelled fetch (with "image: unknown
	// format"), so this must hold whichever select case wins.
	var applicationErr *temporal.ApplicationError
	require.ErrorAs(t, err, &applicationErr)
	require.Equal(t, "ContextCancelled", applicationErr.Type())
}

func TestDownloadAndDecodeImage_CancelWaitsForDecodeGoroutineExit(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())

	decodeStarted := make(chan struct{})
	var startOnce sync.Once
	var decodeExited atomic.Bool
	slowDecodeMu.Lock()
	slowDecodeOnStart = func() {
		startOnce.Do(func() { close(decodeStarted) })
	}
	slowDecodeOnExit = func() {
		decodeExited.Store(true)
	}
	slowDecodeMu.Unlock()
	t.Cleanup(func() {
		slowDecodeMu.Lock()
		slowDecodeOnStart = nil
		slowDecodeOnExit = nil
		slowDecodeMu.Unlock()
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("ETag", `"deadbeef"`)
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Content-Length", "8192")
		w.WriteHeader(http.StatusOK)
		chunk := make([]byte, 4096)
		copy(chunk, "SLOW")
		_, _ = w.Write(chunk)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		<-r.Context().Done()
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	require.NoError(t, err)
	transport := &http.Transport{}
	defer transport.CloseIdleConnections()
	client, err := minio.New(u.Host, &minio.Options{
		Creds:     credentials.NewStaticV4("test", "test", ""),
		Secure:    false,
		Region:    "us-east-1",
		Transport: transport,
	})
	require.NoError(t, err)

	a := &FileActivities{MinioClient: client, Bucket: "bucket"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	type outcome struct {
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		_, _, dlErr := a.downloadAndDecodeImage(ctx, "in/slow-stream.bin")
		done <- outcome{err: dlErr}
	}()

	select {
	case <-decodeStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for decode goroutine to start")
	}

	cancel()
	res := <-done
	require.Error(t, res.err)
	var applicationErr *temporal.ApplicationError
	require.ErrorAs(t, res.err, &applicationErr)
	require.Equal(t, "ContextCancelled", applicationErr.Type())
	assert.True(t, decodeExited.Load(), "decode goroutine must exit before downloadAndDecodeImage returns")
}

func TestResizeImageActivity_InvalidSourceKey(t *testing.T) {
	a := &FileActivities{MinioClient: nil, Bucket: "bucket"}
	job := ProcessJob{
		ID:        "job-bad-src",
		SourceKey: "../invalid-src",
		DestKey:   "out/img.png",
	}
	_, err := a.ResizeImageActivity(context.Background(), job)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "path traversal")
}

func TestResizeImageActivity_InvalidDestKey(t *testing.T) {
	a := &FileActivities{MinioClient: nil, Bucket: "bucket"}
	job := ProcessJob{
		ID:        "job-bad-dst",
		SourceKey: "in/img.png",
		DestKey:   "../invalid-dst",
	}
	_, err := a.ResizeImageActivity(context.Background(), job)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "path traversal")
}

func TestGetValidatedDimension_ErrorCases(t *testing.T) {
	// String parsing error
	_, err := getValidatedDimension(map[string]interface{}{"width": "not-a-number"}, "width", 800)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "invalid string value")

	// Invalid type
	_, err = getValidatedDimension(map[string]interface{}{"width": map[string]string{}}, "width", 800)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "invalid type")
}

func TestResizeImageActivity_DownloadError(t *testing.T) {
	fs := &fakeS3{getBody: nil} // triggers 404
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()

	a := &FileActivities{MinioClient: minioClientFor(t, srv.URL), Bucket: "bucket"}
	job := ProcessJob{
		ID:        "job-dl-err",
		SourceKey: "in/missing.png",
		DestKey:   "out/img.png",
		Options:   map[string]interface{}{"width": 50, "height": 50},
	}
	_, err := a.ResizeImageActivity(context.Background(), job)
	require.Error(t, err)
}

func TestResizeImageActivity_MIMETypeFallback(t *testing.T) {
	fs := &fakeS3{getBody: makeRGBAPNG(t, 10, 10)}
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()

	a := &FileActivities{MinioClient: minioClientFor(t, srv.URL), Bucket: "bucket"}
	job := ProcessJob{
		ID:        "job-mime-fallback",
		SourceKey: "in/img.png",
		DestKey:   "out/img.png",
		Options:   map[string]interface{}{"width": 5, "height": 5},
	}

	// Temporarily delete png from imageMIMETypes
	orig, exists := imageMIMETypes["png"]
	if exists {
		delete(imageMIMETypes, "png")
		defer func() { imageMIMETypes["png"] = orig }()
	}

	res, err := a.ResizeImageActivity(context.Background(), job)
	require.NoError(t, err)
	assert.True(t, res.Success)
}

func TestDownloadAndDecodeImage_DecodePanic(t *testing.T) {
	fs := &fakeS3{getBody: []byte("PANIC")}
	srv := httptest.NewServer(fs.handler())
	defer srv.Close()

	a := &FileActivities{MinioClient: minioClientFor(t, srv.URL), Bucket: "bucket"}
	_, _, err := a.downloadAndDecodeImage(context.Background(), "in/panic.png")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "panic during image decode")
}
