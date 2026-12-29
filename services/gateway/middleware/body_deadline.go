package middleware

import (
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
)

// BodyReadPolicy bounds how long the gateway waits for a request body. The
// http.Server read timeout covers the whole request, so a single fixed value
// either cuts off slow uploads or leaves every other request exposed to slow
// bodies. The policy instead scales the deadline with the declared body size.
type BodyReadPolicy struct {
	// Base is the allowance for a body of undeclared length, and what every
	// declared length starts from.
	Base time.Duration
	// MinBytesPerSecond is the slowest sustained upload rate that still gets
	// through; each started second of this rate adds one second to Base.
	MinBytesPerSecond int64
	// Max caps the deadline whatever the declared length is.
	Max time.Duration
}

// DefaultBodyReadPolicy keeps the previous 15 s for small requests. Chat
// attachments allow 15 MB per file and 30 MB per request, so a 64 KiB/s floor
// (about 0.5 Mbit/s) lets them finish on a weak mobile link, and five minutes
// bounds how long one connection can be held.
var DefaultBodyReadPolicy = BodyReadPolicy{
	Base:              15 * time.Second,
	MinBytesPerSecond: 64 * 1024,
	Max:               5 * time.Minute,
}

// Timeout returns the body read allowance for a declared Content-Length. A
// negative length (chunked, undeclared) or zero gets only the base allowance:
// the application does not accept unbounded streamed uploads, so a longer hold
// is never useful there.
func (p BodyReadPolicy) Timeout(contentLength int64) time.Duration {
	if contentLength <= 0 || p.MinBytesPerSecond <= 0 {
		return min(p.Base, p.Max)
	}
	// Work in whole seconds first: a hostile Content-Length near the int64
	// limit must not overflow time.Duration.
	extra := contentLength/p.MinBytesPerSecond + 1
	if extra >= int64(p.Max/time.Second) {
		return p.Max
	}
	return min(p.Base+time.Duration(extra)*time.Second, p.Max)
}

// BodyReadDeadline sets the connection read deadline of each request that has a
// body, from its declared size. It replaces http.Server.ReadTimeout, which must
// stay zero so one value does not bound uploads and ordinary requests alike;
// ReadHeaderTimeout still protects the header phase.
//
// A request without a body must get no deadline. There is nothing to wait for,
// and net/http is then already reading the connection, to notice a client that
// leaves. A deadline ends that read, which cancels the context of the whole
// connection: the answer under way is cut, and every later request on the same
// connection fails. The declared length tells whether there is a body; the body
// itself does not, because an earlier middleware may have wrapped it.
func BodyReadDeadline(policy BodyReadPolicy, logger *slog.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.Request.ContentLength == 0 {
			c.Next()
			return
		}
		deadline := time.Now().Add(policy.Timeout(c.Request.ContentLength))
		if err := http.NewResponseController(c.Writer).SetReadDeadline(deadline); err != nil {
			// Only a wrapper that hides the connection fails here; the
			// listener's own writer always supports deadlines.
			logger.WarnContext(c.Request.Context(), "request body read deadline unavailable", "error_type", fmt.Sprintf("%T", err))
		}
		c.Next()
	}
}
