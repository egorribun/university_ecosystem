package workflow

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net/http/httptest"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/temporal"
	"golang.org/x/image/draw"
)

// uploadedBytes strips the chunk framing a signed streaming upload has over
// plain HTTP: "size;chunk-signature=…\r\n", the data, "\r\n", up to size 0.
func uploadedBytes(t *testing.T, body []byte) []byte {
	t.Helper()
	reader := bufio.NewReader(bytes.NewReader(body))
	var data bytes.Buffer
	for {
		header, err := reader.ReadString('\n')
		require.NoError(t, err)
		size, err := strconv.ParseInt(header[:strings.IndexByte(header, ';')], 16, 64)
		require.NoError(t, err)
		if size == 0 {
			return data.Bytes()
		}
		_, err = io.CopyN(&data, reader, size)
		require.NoError(t, err)
		_, err = reader.Discard(len("\r\n"))
		require.NoError(t, err)
	}
}

// resizeThrough runs the activity against a fake object store holding source and
// returns what it uploaded.
func resizeThrough(t *testing.T, source []byte, options map[string]interface{}) []byte {
	t.Helper()
	store := &fakeS3{getBody: source}
	server := httptest.NewServer(store.handler())
	defer server.Close()
	activities := &FileActivities{MinioClient: minioClientFor(t, server.URL), Bucket: "bucket"}

	result, err := activities.ResizeImageActivity(context.Background(), ProcessJob{
		ID: "resize", SourceKey: "in/picture", DestKey: "out/picture", Options: options,
	})

	require.NoError(t, err)
	require.True(t, result.Success)
	return uploadedBytes(t, store.putBody)
}

// gradient is a picture in which every scaler leaves its own trace.
func gradient(width, height int) *image.RGBA {
	picture := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			picture.SetRGBA(x, y, color.RGBA{R: uint8(x * 7), G: uint8(y * 5), B: uint8((x + y) * 3), A: 255})
		}
	}
	return picture
}

// scaled encodes the picture in source as the activity does, with a given scaler.
func scaled(t *testing.T, source []byte, scaler draw.Scaler, width, height int) []byte {
	t.Helper()
	picture, format, err := image.Decode(bytes.NewReader(source))
	require.NoError(t, err)
	target := image.NewRGBA(image.Rect(0, 0, width, height))
	scaler.Scale(target, target.Bounds(), picture, picture.Bounds(), draw.Over, nil)
	var encoded bytes.Buffer
	if format == "png" {
		require.NoError(t, png.Encode(&encoded, target))
	} else {
		require.NoError(t, jpeg.Encode(&encoded, target, &jpeg.Options{Quality: 85}))
	}
	return encoded.Bytes()
}

func TestOrdinaryPictureIsResizedWithCatmullRom(t *testing.T) {
	var asPNG, asJPEG bytes.Buffer
	require.NoError(t, png.Encode(&asPNG, gradient(1200, 900)))
	require.NoError(t, jpeg.Encode(&asJPEG, gradient(1200, 900), nil))

	for name, source := range map[string][]byte{"png": asPNG.Bytes(), "jpeg": asJPEG.Bytes()} {
		t.Run(name, func(t *testing.T) {
			// No options: the default target of 800×600.
			assert.True(t, bytes.Equal(scaled(t, source, draw.CatmullRom, 800, 600), resizeThrough(t, source, nil)),
				"the bytes of an ordinary picture changed")
		})
	}
}

func TestPictureBeyondTheBufferBudgetIsResizedWithApproxBiLinear(t *testing.T) {
	// 4096 × 800 pixels of CatmullRom buffer is above the budget.
	var source bytes.Buffer
	require.NoError(t, png.Encode(&source, gradient(100, 800)))

	uploaded := resizeThrough(t, source.Bytes(), map[string]interface{}{"width": 4096, "height": 100})

	assert.True(t, bytes.Equal(scaled(t, source.Bytes(), draw.ApproxBiLinear, 4096, 100), uploaded))
}

func TestScalerForStaysWithinTheBufferBudget(t *testing.T) {
	for _, test := range []struct {
		width, sourceHeight int
		want                draw.Scaler
	}{
		{800, 2448, draw.CatmullRom},
		{1000, 3000, draw.CatmullRom},
		{1001, 3000, draw.ApproxBiLinear},
		{4096, 4096, draw.ApproxBiLinear},
	} {
		assert.Equal(t, test.want, scalerFor(test.width, test.sourceHeight), "%d × %d", test.width, test.sourceHeight)
	}
}

// progressiveCMYK writes the source that costs the decoder the most per pixel: a
// progressive JPEG with four full planes, whose coefficients it keeps to the end.
// The picture is flat, so one zero bit per block is all its data.
func progressiveCMYK(t *testing.T, width, height int) []byte {
	t.Helper()
	var file bytes.Buffer
	segment := func(marker byte, data ...byte) {
		file.Write([]byte{0xff, marker})
		require.NoError(t, binary.Write(&file, binary.BigEndian, uint16(len(data)+2)))
		file.Write(data)
	}
	file.Write([]byte{0xff, 0xd8})
	segment(0xee, append([]byte("Adobe"), 0, 100, 0, 0, 0, 0, 0)...)                // APP14: CMYK
	segment(0xdb, append([]byte{0}, bytes.Repeat([]byte{1}, 64)...)...)             // quantisation table
	segment(0xc2, 8, byte(height>>8), byte(height), byte(width>>8), byte(width), 4, // progressive frame
		1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 4, 0x11, 0)
	segment(0xc4, append([]byte{0, 1}, make([]byte, 16)...)...) // one DC code: "0" for no change
	segment(0xda, 4, 1, 0, 2, 0, 3, 0, 4, 0, 0, 0, 0)           // first DC scan of all planes
	blocks := 4 * ((width + 7) / 8) * ((height + 7) / 8)
	data := make([]byte, (blocks+7)/8)
	if rest := blocks % 8; rest != 0 {
		data[len(data)-1] = 0xff >> rest
	}
	file.Write(data)
	file.Write([]byte{0xff, 0xd9})
	return file.Bytes()
}

// jobMemoryBudget is what one job may allocate in all. It is what is left of the
// 512 MiB of the Compose limit after the process itself and a margin, so the job
// fits even if nothing were collected while it runs.
const jobMemoryBudget = 400 << 20

func TestWorstAllowedJobStaysWithinTheMemoryBudget(t *testing.T) {
	for _, test := range []struct {
		name                                     string
		sourceWidth, sourceHeight, width, height int
	}{
		// The largest target CatmullRom still takes for this source.
		{"CatmullRom at its budget", 4096, 1953, 1536, 4096},
		// With CatmullRom the buffer alone would be 512 MiB.
		{"above the budget", 1953, 4096, 4096, 1953},
	} {
		t.Run(test.name, func(t *testing.T) {
			source := progressiveCMYK(t, test.sourceWidth, test.sourceHeight)
			header, err := jpeg.DecodeConfig(bytes.NewReader(source))
			require.NoError(t, err)
			require.Equal(t, color.CMYKModel, header.ColorModel)

			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			uploaded := resizeThrough(t, source, map[string]interface{}{"width": test.width, "height": test.height})
			runtime.ReadMemStats(&after)

			result, err := jpeg.DecodeConfig(bytes.NewReader(uploaded))
			require.NoError(t, err)
			assert.Equal(t, [2]int{test.width, test.height}, [2]int{result.Width, result.Height})
			allocated := after.TotalAlloc - before.TotalAlloc
			t.Logf("allocated %d MiB", allocated>>20)
			assert.Less(t, allocated, uint64(jobMemoryBudget))
		})
	}
}

// A worker that stops cancels its activities; the job must run again elsewhere.
func TestFileProcessingWorkflowRetriesACancelledActivity(t *testing.T) {
	env := newWorkflowEnv(t)
	activities := &FileActivities{}
	env.OnActivity(activities.ResizeImageActivity, mock.Anything, mock.Anything).Return(
		nil, temporal.NewApplicationError("context cancelled during image decode", "ContextCancelled"),
	).Once()
	env.OnActivity(activities.ResizeImageActivity, mock.Anything, mock.Anything).Return(
		&ProcessResult{JobID: "job-1", Success: true}, nil,
	).Once()

	env.ExecuteWorkflow(FileProcessingWorkflow, ProcessJob{ID: "job-1"})

	require.True(t, env.IsWorkflowCompleted())
	require.NoError(t, env.GetWorkflowError())
	env.AssertExpectations(t)
}
