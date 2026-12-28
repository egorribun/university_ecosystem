package middleware

import (
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// metricsRouter is a router behind RequestMetrics and empty HTTP metrics.
func metricsRouter(t *testing.T, origins ...string) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	httpRequests.Reset()
	httpRequestDuration.Reset()
	router := gin.New()
	router.Use(RequestMetrics(origins))
	return router
}

func TestRequestMetricsLabelsComeFromTheGatewayNotFromTheClient(t *testing.T) {
	router := metricsRouter(t, " https://Uni.Example ", "http://localhost:3000", "*", "http://[bad")
	var handlerName string
	router.Any("/items/:id", func(c *gin.Context) {
		handlerName = c.HandlerName()
		c.Status(http.StatusNoContent)
	})

	send := func(method, path, host string) {
		request := httptest.NewRequestWithContext(t.Context(), method, path, nil)
		request.Host = host
		router.ServeHTTP(httptest.NewRecorder(), request)
	}
	send(http.MethodGet, "/items/1", "uni.example")
	send(http.MethodGet, "/items/2", "UNI.EXAMPLE")
	send(http.MethodGet, "/items/3", "localhost:3000")
	send(http.MethodGet, "/items/4", "uni.example:8443")
	send(http.MethodGet, "/items/5", "attacker.test")
	send(http.MethodPost, "/items/6", "")
	send("PURGE", "/items/7", "attacker.test")

	count := func(method, host string) float64 {
		return testutil.ToFloat64(httpRequests.WithLabelValues("204", method, handlerName, host, "/items/:id"))
	}
	assert.InDelta(t, 2, count("GET", "uni.example"), 0)
	assert.InDelta(t, 1, count("GET", "localhost:3000"), 0)
	assert.InDelta(t, 2, count("GET", "other"), 0, "another port and an unknown host")
	assert.InDelta(t, 1, count("POST", "other"), 0, "a request without a host")
	// PURGE matches no route, so it is the fifth series.
	assert.Equal(t, 5, testutil.CollectAndCount(httpRequests))

	// Unmatched paths, unknown methods and unknown hosts add no further series.
	for _, path := range []string{"/nowhere/1", "/nowhere/2"} {
		send("BREW", path, "other-attacker.test")
		send("BREW"+path[len(path)-1:], path, "attacker.test")
	}
	assert.Equal(t, 5, testutil.CollectAndCount(httpRequests))
	values := labelValues(t, httpRequests)
	assert.Contains(t, values, "unmatched")
	for _, value := range values {
		assert.NotContains(t, value, "nowhere")
		assert.NotContains(t, value, "attacker")
		assert.NotContains(t, value, "BREW")
	}
}

// labelValues returns every label value of every series of the collector.
func labelValues(t *testing.T, collector prometheus.Collector) []string {
	t.Helper()
	registry := prometheus.NewRegistry()
	require.NoError(t, registry.Register(collector))
	families, err := registry.Gather()
	require.NoError(t, err)
	var values []string
	for _, family := range families {
		for _, series := range family.GetMetric() {
			for _, label := range series.GetLabel() {
				values = append(values, label.GetValue())
			}
		}
	}
	require.NotEmpty(t, values)
	return values
}

// sampleSum returns the sum of everything the summary observed.
func sampleSum(t *testing.T, summary prometheus.Summary) float64 {
	t.Helper()
	registry := prometheus.NewRegistry()
	require.NoError(t, registry.Register(summary))
	families, err := registry.Gather()
	require.NoError(t, err)
	require.Len(t, families, 1)
	series := families[0].GetMetric()
	require.Len(t, series, 1)
	return series[0].GetSummary().GetSampleSum()
}

func TestRequestMetricsMeasureSizesWithoutReadingADeclaredBody(t *testing.T) {
	router := metricsRouter(t)
	var seen io.ReadCloser
	router.POST("/refused", func(c *gin.Context) {
		seen = c.Request.Body
		c.Status(http.StatusUnauthorized)
	})
	router.POST("/read", func(c *gin.Context) {
		_, err := io.Copy(io.Discard, c.Request.Body)
		require.NoError(t, err)
		c.String(http.StatusOK, "abc")
	})

	// measure serves one request and returns what it added to both size sums.
	measure := func(path string, length int64) (read int, requestBytes, responseBytes float64) {
		body := &meteredBody{Reader: strings.NewReader("12345")}
		request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, path, body)
		request.Header = http.Header{"X-Probe": {"one", "two"}}
		request.ContentLength = length
		beforeRequest, beforeResponse := sampleSum(t, httpRequestSize), sampleSum(t, httpResponseSize)
		router.ServeHTTP(httptest.NewRecorder(), request)
		return body.read, sampleSum(t, httpRequestSize) - beforeRequest, sampleSum(t, httpResponseSize) - beforeResponse
	}
	head := func(path string) float64 {
		return float64(len("POST") + len(path) + len("HTTP/1.1") + len("example.com") + len("X-Probe") + len("onetwo"))
	}

	read, requestBytes, responseBytes := measure("/refused", 5)
	assert.Zero(t, read, "a body nobody asked for stays unread")
	assert.InDelta(t, head("/refused")+5, requestBytes, 0, "the declared length")
	assert.Zero(t, responseBytes, "nothing was written")
	_, wrapped := seen.(*countingBody)
	assert.False(t, wrapped, "a declared body is passed on as it came")

	read, requestBytes, responseBytes = measure("/refused", -1)
	assert.Zero(t, read)
	assert.InDelta(t, head("/refused"), requestBytes, 0, "nothing of an undeclared body was read")
	assert.Zero(t, responseBytes)

	read, requestBytes, responseBytes = measure("/read", -1)
	assert.Equal(t, 5, read)
	assert.InDelta(t, head("/read")+5, requestBytes, 0, "what the handler read")
	assert.InDelta(t, 3, responseBytes, 0)
}

// The declared length is a number the client chooses. An absurd one must not
// overflow the sum or add more than a body could weigh.
func TestRequestMetricsBoundTheDeclaredLength(t *testing.T) {
	router := metricsRouter(t)
	router.POST("/refused", func(c *gin.Context) { c.Status(http.StatusUnauthorized) })
	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/refused", strings.NewReader(""))
	request.Header = http.Header{}
	request.ContentLength = math.MaxInt64
	head := float64(len("POST") + len("/refused") + len("HTTP/1.1") + len("example.com"))
	before := sampleSum(t, httpRequestSize)
	router.ServeHTTP(httptest.NewRecorder(), request)
	assert.InDelta(t, head+float64(maxMeasuredBodyBytes), sampleSum(t, httpRequestSize)-before, 0)
}

type meteredBody struct {
	io.Reader
	read int
}

func (b *meteredBody) Read(p []byte) (int, error) {
	n, err := b.Reader.Read(p)
	b.read += n
	return n, err
}
