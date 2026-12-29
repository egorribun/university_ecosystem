package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// zeroBody yields left zero bytes and counts what was taken of them.
type zeroBody struct {
	left, taken int
}

func (b *zeroBody) Read(p []byte) (int, error) {
	if b.left == 0 {
		return 0, io.EOF
	}
	n := min(len(p), b.left)
	clear(p[:n])
	b.left -= n
	b.taken += n
	return n, nil
}

// Unsigned requests must not have their body read before sign-in, client-chosen
// method, path, or Host values must not appear in /metrics, and the legacy gin_*
// request metrics must not be exported.
func TestRouterMetricsNeitherReadAnUnsignedBodyNorLetTheClientNameSeries(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	t.Cleanup(backend.Close)
	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, backend.URL)
	t.Cleanup(cancel)
	gateway := httptest.NewServer(router)
	t.Cleanup(gateway.Close)

	const size = 4 << 20
	for _, path := range []string{"/api/v1/users/me", "/api/v1/files/process/sync"} {
		for _, declared := range []int64{size, -1} {
			body := &zeroBody{left: size}
			request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, path, body)
			request.ContentLength = declared
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, request)
			require.Equal(t, http.StatusUnauthorized, recorder.Code, path)
			assert.Zero(t, body.taken, "%s with Content-Length %d", path, declared)
		}
	}

	for attempt := range 3 {
		request, err := http.NewRequestWithContext(t.Context(), fmt.Sprintf("PROBE%d", attempt), fmt.Sprintf("%s/probe-path-%d", gateway.URL, attempt), nil)
		require.NoError(t, err)
		request.Host = fmt.Sprintf("probe-host-%d.test", attempt)
		response, err := gateway.Client().Do(request)
		require.NoError(t, err)
		require.NotNil(t, response)
		require.NoError(t, response.Body.Close())
	}

	scrape := httptest.NewRecorder()
	promhttp.HandlerFor(prometheus.DefaultGatherer, promhttp.HandlerOpts{}).ServeHTTP(scrape, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/metrics", nil))
	require.Equal(t, http.StatusOK, scrape.Code)
	exported := scrape.Body.String()
	assert.NotContains(t, exported, "probe-path")
	assert.NotContains(t, exported, "probe-host")
	assert.NotContains(t, exported, "PROBE")
	assert.NotContains(t, exported, "gin_requests_total")
	assert.NotContains(t, exported, "gin_request_duration_seconds")
	assert.NotContains(t, exported, "gin_request_size_bytes")
	assert.NotContains(t, exported, "gin_response_size_bytes")
}
