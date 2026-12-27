package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httputil"

	"github.com/university-ecosystem/gateway/internal/handlers"
)

// reportCutOffAnswers logs, at error level, an answer that the upstream breaks
// off after its status line: the error handler of the proxy does not see it any
// more, and the error tracker drops the abort that follows. A client that leaves
// cancels the request and is not reported. The error text can quote the answer,
// so only its type and class are logged.
func reportCutOffAnswers(proxy *httputil.ReverseProxy, logger *slog.Logger, message string) {
	proxy.ModifyResponse = func(response *http.Response) error {
		// An upgraded connection is not a body: the proxy needs it as it is.
		if response.StatusCode == http.StatusSwitchingProtocols {
			return nil
		}
		ctx := response.Request.Context()
		response.Body = &reportingBody{ReadCloser: response.Body, report: func(err error) {
			if errors.Is(ctx.Err(), context.Canceled) {
				return
			}
			logger.ErrorContext(ctx, message,
				"request_id", response.Request.Header.Get("X-Request-ID"),
				"route", handlers.ProxiedRoute(ctx),
				"status", response.StatusCode,
				"error_type", fmt.Sprintf("%T", err),
				"error_reason", proxyErrorReason(err))
		}}
		return nil
	}
}

type reportingBody struct {
	io.ReadCloser
	report func(error)
}

func (b *reportingBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		b.report(err)
	}
	return n, err
}
