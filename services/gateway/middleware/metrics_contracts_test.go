package middleware

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func gatherDurationSeries(t *testing.T) map[string]struct {
	count uint64
	sum   float64
} {
	t.Helper()
	registry := prometheus.NewRegistry()
	require.NoError(t, registry.Register(httpRequestDuration))
	families, err := registry.Gather()
	require.NoError(t, err)
	result := make(map[string]struct {
		count uint64
		sum   float64
	})
	for _, family := range families {
		for _, metric := range family.GetMetric() {
			labels := make(map[string]string, len(metric.GetLabel()))
			for _, label := range metric.GetLabel() {
				labels[label.GetName()] = label.GetValue()
			}
			key := labels["code"] + "|" + labels["method"] + "|" + labels["url"]
			histogram := metric.GetHistogram()
			result[key] = struct {
				count uint64
				sum   float64
			}{
				count: histogram.GetSampleCount(),
				sum:   histogram.GetSampleSum(),
			}
		}
	}
	return result
}

func TestRequestMetricsDoesNotWrapZeroLengthBody(t *testing.T) {
	router := metricsRouter(t)
	var seen io.ReadCloser
	router.POST("/zero", func(c *gin.Context) {
		seen = c.Request.Body
		c.Status(http.StatusNoContent)
	})

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/zero", http.NoBody)
	req.Header = http.Header{}
	req.ContentLength = 0
	head := float64(len("POST") + len("/zero") + len("HTTP/1.1") + len("example.com"))
	before := sampleSum(t, httpRequestSize)
	router.ServeHTTP(httptest.NewRecorder(), req)

	_, wrapped := seen.(*countingBody)
	assert.False(t, wrapped, "a zero-length body must not be wrapped")
	assert.InDelta(t, head, sampleSum(t, httpRequestSize)-before, 0)
}

func TestRequestMetricsRecordsActualStatusCodeAndDuration(t *testing.T) {
	router := metricsRouter(t)
	var handlerName string
	router.GET("/items/:id", func(c *gin.Context) {
		handlerName = c.HandlerName()
		c.Status(http.StatusCreated)
	})

	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/items/42", nil))
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), "BREW", "/secret/123", nil))

	assert.InDelta(t, 1, testutil.ToFloat64(httpRequests.WithLabelValues("201", http.MethodGet, handlerName, "other", "/items/:id")), 0)
	assert.Zero(t, testutil.ToFloat64(httpRequests.WithLabelValues("204", http.MethodGet, handlerName, "other", "/items/:id")))

	series := gatherDurationSeries(t)
	require.Len(t, series, 2)
	created, ok := series["201|GET|/items/:id"]
	require.True(t, ok)
	assert.Equal(t, uint64(1), created.count)
	assert.GreaterOrEqual(t, created.sum, 0.0)

	unmatched, ok := series["404|other|unmatched"]
	require.True(t, ok)
	assert.Equal(t, uint64(1), unmatched.count)
	assert.GreaterOrEqual(t, unmatched.sum, 0.0)
}

func TestRequestMetricsKeepsAllStandardMethods(t *testing.T) {
	router := metricsRouter(t)
	var handlerName string
	handler := func(c *gin.Context) {
		handlerName = c.HandlerName()
		c.Status(http.StatusOK)
	}
	methods := []string{
		http.MethodHead,
		http.MethodPut,
		http.MethodPatch,
		http.MethodDelete,
		http.MethodConnect,
		http.MethodOptions,
		http.MethodTrace,
	}
	for _, method := range methods {
		router.Handle(method, "/method", handler)
	}

	for _, method := range methods {
		router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), method, "/method", nil))
	}

	for _, method := range methods {
		assert.InDelta(t, 1, testutil.ToFloat64(httpRequests.WithLabelValues("200", method, handlerName, "other", "/method")), 0, method)
	}
	assert.Zero(t, testutil.ToFloat64(httpRequests.WithLabelValues("200", otherLabel, handlerName, "other", "/method")))
}

type multiReadBody struct {
	chunks [][]byte
	index  int
}

func (b *multiReadBody) Read(p []byte) (int, error) {
	if b.index >= len(b.chunks) {
		return 0, io.EOF
	}
	n := copy(p, b.chunks[b.index])
	b.index++
	return n, nil
}

func (b *multiReadBody) Close() error { return nil }

func TestRequestMetricsAccumulatesChunkedBodyAcrossMultipleReads(t *testing.T) {
	router := metricsRouter(t)
	router.POST("/chunked", func(c *gin.Context) {
		buf := make([]byte, 8)
		for {
			_, err := c.Request.Body.Read(buf)
			if err == io.EOF {
				break
			}
			require.NoError(t, err)
		}
		c.Status(http.StatusNoContent)
	})

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/chunked", &multiReadBody{
		chunks: [][]byte{[]byte("12"), []byte("345")},
	})
	req.Header = http.Header{}
	req.ContentLength = -1
	head := float64(len("POST") + len("/chunked") + len("HTTP/1.1") + len("example.com"))
	before := sampleSum(t, httpRequestSize)
	router.ServeHTTP(httptest.NewRecorder(), req)

	assert.InDelta(t, head+5, sampleSum(t, httpRequestSize)-before, 0)
}
