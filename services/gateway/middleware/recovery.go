package middleware

import (
	"log/slog"
	"net/http"
	"runtime/debug"

	"github.com/gin-gonic/gin"

	"github.com/university-ecosystem/services/pkg/logging"
)

// Recovery logs a panic of a handler and answers 500. It writes nothing that a
// client or a backend chose: no header, cookie, query value, body or address,
// and not the words of the panic, which can quote any of them.
//
// http.ErrAbortHandler goes on to the server, which breaks the connection off.
// The reverse proxy panics with it when a body stops half way, and a handler
// that returns normally would hand the client that half as a complete answer.
func Recovery(logger *slog.Logger) gin.HandlerFunc {
	if logger == nil {
		logger = slog.Default()
	}
	return func(c *gin.Context) {
		defer func() {
			recovered := recover()
			if recovered == nil {
				return
			}
			if recovered == http.ErrAbortHandler {
				panic(recovered)
			}
			logger.ErrorContext(c.Request.Context(), "Panic recovered",
				"panic", logging.PanicSummary(recovered),
				"method", c.Request.Method,
				"route", c.FullPath(),
				"stack", string(debug.Stack()))
			if c.Writer.Written() {
				// A part of the answer is out: only breaking it off says it failed.
				panic(http.ErrAbortHandler)
			}
			c.AbortWithStatus(http.StatusInternalServerError)
		}()
		c.Next()
	}
}
