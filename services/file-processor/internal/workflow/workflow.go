package workflow

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/university-ecosystem/file-processor/internal/config"
	"github.com/university-ecosystem/file-processor/internal/objectkey"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp" // Register the WebP decoder used by image.DecodeConfig and image.Decode.
)

// ProcessJob represents a file processing job.
// Shared between workflow and other packages, could be in a 'types' or 'domain' package.
// For now, keeping it here and exporting.
type ProcessJob struct {
	ID        string `json:"id"`
	Type      string `json:"type"` // image_resize; validated by each ingress
	SourceKey string `json:"source_key"`
	DestKey   string `json:"dest_key"`
	// Capability is retained in the wire shape for backwards-compatible job
	// decoding, but ingress handlers deliberately clear it before starting a
	// workflow. The proof is verified at the transport boundary and must not be
	// persisted in durable Temporal history; the exact object-bound keys are
	// carried as the already-authorized job fields instead.
	Capability string                 `json:"capability"`
	Options    map[string]interface{} `json:"options"`
}

// ProcessResult represents the result of a processing job.
type ProcessResult struct {
	JobID    string `json:"job_id"`
	Success  bool   `json:"success"`
	DestKey  string `json:"dest_key,omitempty"`
	Error    string `json:"error,omitempty"`
	Duration int64  `json:"duration_ms"`
}

// FileProcessingWorkflow orchestrates the file processing.
func FileProcessingWorkflow(ctx workflow.Context, job ProcessJob) (*ProcessResult, error) {
	// Workflow versioning for safe rolling deploys.
	//
	// workflow.GetVersion pins this execution to a known code path so that
	// in-flight workflow instances replaying against OLD workers continue on the
	// v1 path while NEW workers execute v2.  Without versioning, deploying new
	// workflow logic mid-flight causes a non-determinism panic in Temporal.
	//
	// Change log:
	//   DefaultVersion (-1) → v1: original single-activity flow
	//   v2: reserved — add e.g. a ClamAV scan activity here
	//
	// To add a new feature:
	//   1. Increment maxSupported below (e.g. to 2)
	//   2. Add a branch: if v >= 2 { workflow.ExecuteActivity(ctx, a.ScanActivity, job) }
	//   3. Never delete old branches until all in-flight v<N workflows complete.
	const (
		changeID     = "file-processing-v1"
		maxSupported = 1 // bump when adding new activity phases
	)
	_ = workflow.GetVersion(ctx, changeID, workflow.DefaultVersion, maxSupported)
	// v is stored in workflow history and used during replay to select the code
	// path that was active when this execution first ran.  The blank assignment
	// suppresses the unused variable warning — add conditional logic here when
	// introducing v2 features.

	// Explicit exponential back-off retry policy.
	// NonRetryableErrorTypes prevents wasting attempts on deterministic errors
	// (bad dimensions, oversized images) that will never succeed. A cancelled
	// activity is not one: a worker that stops cancels its activities, and
	// another worker has to run them.
	//
	// added ScheduleToCloseTimeout to bound the entire
	// retry chain.  Without it, 5 attempts × 5 min each = up to 25 min per
	// workflow, plus backoff.  WorkflowExecutionTimeout set in main.go enforces
	// the hard per-workflow cap.
	options := workflow.ActivityOptions{
		StartToCloseTimeout:    time.Minute * 5,
		ScheduleToCloseTimeout: time.Minute * 15, // bounds full retry chain
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:        time.Second,
			BackoffCoefficient:     2.0,
			MaximumInterval:        30 * time.Second,
			MaximumAttempts:        5,
			NonRetryableErrorTypes: []string{"InvalidInputError", "FileTooLargeError"},
		},
	}

	ctx = workflow.WithActivityOptions(ctx, options)

	var result ProcessResult

	// Execute Activity
	a := &FileActivities{}
	err := workflow.ExecuteActivity(ctx, a.ResizeImageActivity, job).Get(ctx, &result)

	if err != nil {
		return nil, err
	}

	return &result, nil
}

// FileActivities holds the file processing activities.
type FileActivities struct {
	MinioClient *minio.Client
	Bucket      string
}

// NewFileActivities creates a new activity struct with dependencies.
// Returns an error instead of panicking so main.go can call logger.Fatal
// and let K8s restart the pod cleanly.
//
// accepts a pre-built *minio.Client so the
// connection pool (HTTP transport) is a singleton shared across all
// activity invocations.  Creating a new client per-call would create an
// unbounded number of TCP connections under parallel Temporal workflows.
func NewFileActivities(cfg *config.Config, minioClient *minio.Client) (*FileActivities, error) {
	if cfg == nil {
		return nil, fmt.Errorf("cfg must not be nil")
	}
	if minioClient == nil {
		return nil, fmt.Errorf("minioClient must not be nil")
	}
	return &FileActivities{
		MinioClient: minioClient,
		Bucket:      cfg.MinioBucket,
	}, nil
}

// BuildMinIOClient constructs a MinIO client with an explicit HTTP transport
// connection pool.  Call once at startup and pass the result to NewFileActivities.
//
// the default http.Transport has no MaxConnsPerHost
// limit.  Under 20 concurrent Temporal activities each opening a new TCP
// connection to MinIO, the host can exhaust ephemeral ports (max 65535).
// MaxConnsPerHost=50 + MaxIdleConnsPerHost=20 enforce reuse without starving
// concurrent activities.
func BuildMinIOClient(cfg *config.Config) (*minio.Client, error) {
	if cfg == nil {
		return nil, fmt.Errorf("cfg must not be nil")
	}
	transport := &http.Transport{
		MaxIdleConns:        100,
		MaxIdleConnsPerHost: 20,
		MaxConnsPerHost:     50,
		IdleConnTimeout:     90 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second,
	}
	client, err := minio.New(cfg.MinioEndpoint, &minio.Options{
		Creds:     credentials.NewStaticV4(cfg.MinioAccessKey, cfg.MinioSecretKey, ""),
		Secure:    cfg.MinioSecure,
		Transport: transport,
	})
	if err != nil {
		return nil, fmt.Errorf("minio client init failed for endpoint %s: %w", cfg.MinioEndpoint, err)
	}
	return client, nil
}

const (
	// maxImageDimension prevents OOM by limiting any single dimension of processed images.
	maxImageDimension = 4096
	// maxImagePixels caps the pixels of a source and of a target picture
	// (8 MP, about 3264×2448).
	maxImagePixels = 8_000_000
	// maxCatmullRomBufferPixels caps the buffer draw.CatmullRom builds between
	// its two passes: target width × source height at 32 bytes each, 96 MB here.
	//
	// One job holds about 200 MB at most while it decodes (a progressive CMYK
	// JPEG of maxImagePixels takes 24 bytes per pixel) and no more while it
	// scales: a 16-bit source (64 MB), the target (32 MB) and this buffer. The
	// Go heap may grow to twice what is held before it is collected, so one job
	// at a time fits 512 MB of memory.
	maxCatmullRomBufferPixels = 3_000_000
	// maxImageConfigBytes bounds how much untrusted image metadata can be scanned
	// before DecodeConfig returns the dimensions needed to enforce the pixel limits.
	maxImageConfigBytes = 1 << 20
)

// maxImageDecodeBytes bounds total bytes read by image.Decode after DecodeConfig
// succeeds, preventing crafted/truncated payloads from reading unbounded data.
var maxImageDecodeBytes int64 = 64 << 20

// imageMIMETypes is an explicit allowlist for Content-Type headers written to MinIO.
// using "image/"+format without a whitelist
// allows future codec registrations to inject arbitrary MIME types into MinIO
// object metadata.
var imageMIMETypes = map[string]string{
	"jpeg": "image/jpeg",
	"png":  "image/png",
}

var (
	getObjectFunc = func(
		client *minio.Client,
		ctx context.Context,
		bucket string,
		key string,
		options minio.GetObjectOptions,
	) (*minio.Object, error) {
		return client.GetObject(ctx, bucket, key, options)
	}
	jpegEncodeFunc = jpeg.Encode
	pngEncodeFunc  = png.Encode
)

// sanitizeMinIOKey validates and normalises a MinIO object key through the
// shared object-key boundary. Keeping this adapter thin prevents the workflow
// from interpreting backslashes differently from the gRPC ingress.
// path traversal in object keys can reach outside the intended
// prefix when MinIO uses path-style access. Classify as InvalidInputError so
// Temporal marks the workflow non-retryable (see NonRetryableErrorTypes policy).
func sanitizeMinIOKey(key string) (string, error) {
	return objectkey.Normalize(key)
}

// scalerFor picks draw.CatmullRom unless its buffer would not fit: the larger
// jobs trade some sharpness for draw.ApproxBiLinear, which needs no buffer.
func scalerFor(width, sourceHeight int) draw.Scaler {
	if width*sourceHeight > maxCatmullRomBufferPixels {
		return draw.ApproxBiLinear
	}
	return draw.CatmullRom
}

// ResizeImageActivity performs the image resizing.
func (a *FileActivities) ResizeImageActivity(ctx context.Context, job ProcessJob) (*ProcessResult, error) {
	start := time.Now()
	result := &ProcessResult{
		JobID: job.ID,
	}

	// validate keys before use to prevent path traversal.
	sourceKey, err := sanitizeMinIOKey(job.SourceKey)
	if err != nil {
		return nil, temporal.NewApplicationError(err.Error(), "InvalidInputError")
	}
	destKey, err := sanitizeMinIOKey(job.DestKey)
	if err != nil {
		return nil, temporal.NewApplicationError(err.Error(), "InvalidInputError")
	}

	img, format, err := a.downloadAndDecodeImage(ctx, sourceKey)
	if err != nil {
		return nil, err
	}

	// Get target dimensions
	width, errW := getValidatedDimension(job.Options, "width", 800)
	height, errH := getValidatedDimension(job.Options, "height", 600)

	if errW != nil || errH != nil {
		return nil, temporal.NewApplicationError("invalid dimensions", "InvalidInputError", errW, errH)
	}
	// Reject images whose total pixel count would exceed the memory budget.
	if width*height > maxImagePixels {
		return nil, temporal.NewApplicationError(
			fmt.Sprintf("total pixels %d exceed limit %d", width*height, maxImagePixels),
			"FileTooLargeError",
		)
	}

	// Resize
	dst := image.NewRGBA(image.Rect(0, 0, width, height))
	scalerFor(width, img.Bounds().Dy()).Scale(dst, dst.Bounds(), img, img.Bounds(), draw.Over, nil)

	buf, outFormat, err := encodeImage(dst, format)
	if err != nil {
		return nil, err
	}

	// Upload result
	contentType := imageMIMETypes[outFormat]
	_, err = a.MinioClient.PutObject(ctx, a.Bucket, destKey, buf, int64(buf.Len()),
		minio.PutObjectOptions{ContentType: contentType})

	if err != nil {
		return nil, err
	}

	result.Success = true
	result.DestKey = destKey
	result.Duration = time.Since(start).Milliseconds()
	return result, nil
}

func (a *FileActivities) downloadAndDecodeImage(ctx context.Context, key string) (image.Image, string, error) {
	obj, err := getObjectFunc(a.MinioClient, ctx, a.Bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, "", err
	}
	defer func() {
		// A cancelled fetch has closed the object below, which Close reports.
		if closeErr := obj.Close(); closeErr != nil && ctx.Err() == nil {
			slog.WarnContext(ctx, "closing the source image failed", slog.String("error", closeErr.Error()))
		}
	}()

	type decodeResult struct {
		img    image.Image
		format string
		err    error
	}
	doneCh := make(chan decodeResult, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				doneCh <- decodeResult{nil, "", fmt.Errorf("panic during image decode: %v", r)}
			}
		}()

		applyDecodeDeadline(obj, ctx)
		img, format, err := decodeBoundedImage(obj)
		doneCh <- decodeResult{img, format, err}
	}()

	var res decodeResult
	select {
	case <-ctx.Done():
		// Close immediately to unblock a decoder waiting on the response body,
		// then wait for the decode goroutine to finish before returning or
		// running the deferred Close so it never leaks or races on obj.
		_ = obj.Close() //nolint:errcheck
		<-doneCh
	case res = <-doneCh:
	}
	// A cancelled fetch also finishes the decoder: the object read fails, and
	// image.DecodeConfig reports that read failure as "image: unknown format".
	// Both select cases can then be ready together and Go picks one at random,
	// so classify by the context rather than by the case that happened to win.
	if ctx.Err() != nil {
		return nil, "", temporal.NewApplicationError("context cancelled during image decode", "ContextCancelled")
	}
	if res.err != nil {
		var applicationErr *temporal.ApplicationError
		if errors.As(res.err, &applicationErr) {
			return nil, "", res.err
		}
		return nil, "", fmt.Errorf("failed to decode image: %w", res.err)
	}
	return res.img, res.format, nil
}

type errCaptureReader struct {
	r   io.Reader
	err error
}

func (c *errCaptureReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) && c.err == nil {
		c.err = err
	}
	return n, err
}

// decodeBoundedImage checks source dimensions before image.Decode can allocate
// pixel buffers. DecodeConfig consumes a prefix from the streaming object, so a
// bounded tee keeps exactly those bytes and replays them with the unread body.
func decodeBoundedImage(source io.Reader) (image.Image, string, error) {
	capture := &errCaptureReader{r: source}
	var prefix bytes.Buffer
	configLimit := &io.LimitedReader{
		R: io.TeeReader(capture, &prefix),
		N: maxImageConfigBytes,
	}
	config, _, err := image.DecodeConfig(configLimit)
	if err != nil {
		if capture.err != nil {
			return nil, "", fmt.Errorf("read source image: %w", capture.err)
		}
		if configLimit.N == 0 {
			return nil, "", temporal.NewApplicationError(
				"image metadata exceeds size limit",
				"FileTooLargeError",
			)
		}
		return nil, "", temporal.NewApplicationError(
			fmt.Sprintf("invalid source image: %v", err),
			"InvalidInputError",
		)
	}
	if err := validateImageConfig(config); err != nil {
		return nil, "", err
	}

	decodeLimit := &io.LimitedReader{
		R: io.MultiReader(bytes.NewReader(prefix.Bytes()), capture),
		N: maxImageDecodeBytes + 1,
	}
	img, format, err := image.Decode(decodeLimit)
	if capture.err != nil {
		return nil, "", fmt.Errorf("read source image: %w", capture.err)
	}
	if decodeLimit.N == 0 {
		return nil, "", temporal.NewApplicationError(
			"image payload exceeds size limit",
			"FileTooLargeError",
		)
	}
	if err != nil {
		return nil, "", temporal.NewApplicationError(
			fmt.Sprintf("invalid source image: %v", err),
			"InvalidInputError",
		)
	}
	return img, format, nil
}

func validateImageConfig(config image.Config) error {
	if config.Width <= 0 || config.Height <= 0 {
		return temporal.NewApplicationError(
			"source image dimensions must be positive",
			"InvalidInputError",
		)
	}
	if config.Width > maxImageDimension ||
		config.Height > maxImageDimension ||
		config.Width > maxImagePixels/config.Height {
		return temporal.NewApplicationError(
			fmt.Sprintf(
				"source image dimensions %dx%d exceed image limits",
				config.Width,
				config.Height,
			),
			"FileTooLargeError",
		)
	}
	return nil
}

func applyDecodeDeadline(obj any, ctx context.Context) {
	type deadliner interface{ SetReadDeadline(time.Time) error }
	if dl, ok := obj.(deadliner); ok {
		if deadline, hasDeadline := ctx.Deadline(); hasDeadline {
			_ = dl.SetReadDeadline(deadline) //nolint:errcheck
		}
	}
}

func encodeImage(dst *image.RGBA, format string) (*bytes.Buffer, string, error) {
	var buf bytes.Buffer
	outFormat := format
	switch format {
	case "jpeg", "jpg":
		outFormat = "jpeg"
		if err := jpegEncodeFunc(&buf, dst, &jpeg.Options{Quality: 85}); err != nil {
			return nil, "", err
		}
	case "png":
		if err := pngEncodeFunc(&buf, dst); err != nil {
			return nil, "", err
		}
	case "webp":
		outFormat = "png"
		if err := pngEncodeFunc(&buf, dst); err != nil {
			return nil, "", fmt.Errorf("webp→png transcode: %w", err)
		}
	default:
		// set outFormat to "jpeg" so the returned format string matches
		// the actual encoding used.  Without this the caller would get the original
		// unknown format string back (e.g. "tiff") while the bytes are JPEG.
		outFormat = "jpeg"
		if err := jpegEncodeFunc(&buf, dst, &jpeg.Options{Quality: 85}); err != nil {
			return nil, "", err
		}
	}
	return &buf, outFormat, nil
}

func getValidatedDimension(options map[string]interface{}, key string, defaultValue int) (int, error) {
	val := defaultValue
	if raw, ok := options[key]; ok {
		switch v := raw.(type) {
		case int:
			val = v
		case float64:
			if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
				return 0, fmt.Errorf("%s must be positive", key)
			}
			if v > float64(maxImageDimension) {
				return 0, fmt.Errorf("%s exceeds maximum allowed dimension (%d)", key, maxImageDimension)
			}
			val = int(v)
		case int32:
			val = int(v)
		case int64:
			val = int(v)
		case string:
			// gRPC proto map<string,string> options arrive as strings;
			// parse them rather than returning an error for a valid numeric string.
			parsed, err := strconv.Atoi(v)
			if err != nil {
				return 0, fmt.Errorf("invalid string value for %s: %q", key, v)
			}
			val = parsed
		default:
			return 0, fmt.Errorf("invalid type for %s", key)
		}
	}

	if val <= 0 {
		return 0, fmt.Errorf("%s must be positive", key)
	}
	if val > maxImageDimension {
		return 0, fmt.Errorf("%s exceeds maximum allowed dimension (%d)", key, maxImageDimension)
	}
	return val, nil
}
