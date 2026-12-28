package middleware

import (
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/prometheus/client_golang/prometheus"
)

// Metric and label names of the HTTP metrics the gateway has always exported
// (subsystem "gin"), so that queries on them keep working.
var (
	httpRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
		Subsystem: "gin",
		Name:      "requests_total",
		Help:      "How many HTTP requests processed, partitioned by status code and HTTP method.",
	}, []string{"code", "method", "handler", "host", "url"})
	httpRequestDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Subsystem: "gin",
		Name:      "request_duration_seconds",
		Help:      "The HTTP request latencies in seconds.",
	}, []string{"code", "method", "url"})
	httpRequestSize = prometheus.NewSummary(prometheus.SummaryOpts{
		Subsystem: "gin",
		Name:      "request_size_bytes",
		Help:      "The HTTP request sizes in bytes.",
	})
	httpResponseSize = prometheus.NewSummary(prometheus.SummaryOpts{
		Subsystem: "gin",
		Name:      "response_size_bytes",
		Help:      "The HTTP response sizes in bytes.",
	})
	registerHTTPMetrics sync.Once
)

// Label values for what the gateway does not define itself: a client chooses the
// host, the method and the path freely, and each new value would be a new series.
const (
	otherLabel     = "other"
	unmatchedRoute = "unmatched"
)

// The declared length is added to the size sum up to this: a client chooses the
// number and need not send the bytes, and it must not overflow the sum.
const maxMeasuredBodyBytes = 64 << 20

// RequestMetrics counts requests and measures their duration and sizes. It runs
// before sign-in, so it never reads a request body: an unsigned request must not
// cost memory in proportion to it. Every label comes from a set the gateway
// defines: its route patterns, the hosts of the allowed browser origins and the
// standard methods.
func RequestMetrics(allowedOrigins []string) gin.HandlerFunc {
	registerHTTPMetrics.Do(func() {
		prometheus.MustRegister(httpRequests, httpRequestDuration, httpRequestSize, httpResponseSize)
	})
	hosts := originHosts(allowedOrigins)
	return func(c *gin.Context) {
		started := time.Now()
		size := requestHeadSize(c.Request)
		// A body of undeclared length is counted while the handlers read it.
		var streamed *countingBody
		if c.Request.ContentLength < 0 {
			streamed = &countingBody{ReadCloser: c.Request.Body}
			c.Request.Body = streamed
		} else {
			size += min(c.Request.ContentLength, maxMeasuredBodyBytes)
		}

		c.Next()

		if streamed != nil {
			size += streamed.count.Load()
		}
		code := strconv.Itoa(c.Writer.Status())
		method := methodLabel(c.Request.Method)
		route := c.FullPath()
		if route == "" {
			route = unmatchedRoute
		}
		host := strings.ToLower(c.Request.Host)
		if !hosts[host] {
			host = otherLabel
		}
		httpRequestDuration.WithLabelValues(code, method, route).Observe(time.Since(started).Seconds())
		httpRequests.WithLabelValues(code, method, c.HandlerName(), host, route).Inc()
		httpRequestSize.Observe(float64(size))
		// The size is -1 when nothing was written.
		httpResponseSize.Observe(float64(max(c.Writer.Size(), 0)))
	}
}

// originHosts returns the host, with its port, of each origin, in lower case.
func originHosts(origins []string) map[string]bool {
	hosts := make(map[string]bool, len(origins))
	for _, origin := range origins {
		if parsed, err := url.Parse(strings.TrimSpace(origin)); err == nil && parsed.Host != "" {
			hosts[strings.ToLower(parsed.Host)] = true
		}
	}
	return hosts
}

func methodLabel(method string) string {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch,
		http.MethodDelete, http.MethodConnect, http.MethodOptions, http.MethodTrace:
		return method
	default:
		return otherLabel
	}
}

// requestHeadSize approximates the bytes of the request line and the headers.
func requestHeadSize(r *http.Request) int64 {
	size := len(r.Method) + len(r.URL.Path) + len(r.Proto) + len(r.Host)
	for name, values := range r.Header {
		size += len(name)
		for _, value := range values {
			size += len(value)
		}
	}
	return int64(size)
}

// countingBody counts what is read of a body. The proxy reads it on a goroutine
// of its own, hence the atomic.
type countingBody struct {
	io.ReadCloser
	count atomic.Int64
}

func (b *countingBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.count.Add(int64(n))
	return n, err
}
