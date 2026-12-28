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

// The request metrics run in front of sign-in. A request nobody signed must not
// have its body read there, and what a client writes as method, path or Host
// must not become metric series of its own.
func TestRouterMetricsNeitherReadAnUnsignedBodyNorLetTheClientNameSeries(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// With a body: for an empty 404 gin would add its own page to the answer.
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
		require.NoError(t, response.Body.Close())
	}

	scrape := httptest.NewRecorder()
	promhttp.HandlerFor(prometheus.DefaultGatherer, promhttp.HandlerOpts{}).ServeHTTP(scrape, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/metrics", nil))
	require.Equal(t, http.StatusOK, scrape.Code)
	exported := scrape.Body.String()
	assert.NotContains(t, exported, "probe-path")
	assert.NotContains(t, exported, "probe-host")
	assert.NotContains(t, exported, "PROBE")
	assert.Regexp(t, `gin_requests_total\{code="401",handler="[^"]+",host="other",method="POST",url="/api/v1/\*path"\}`, exported)
	assert.Regexp(t, `gin_requests_total\{code="404",handler="[^"]+",host="other",method="other",url="unmatched"\}`, exported)
	assert.Contains(t, exported, "gin_request_size_bytes_sum")
	assert.Contains(t, exported, `gin_request_duration_seconds_count{code="404",method="other",url="unmatched"}`)
}
