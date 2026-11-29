package main

import (
	"context"
	"errors"
	"net"
)

// proxyErrorReason classifies common upstream failures without retaining error text.
func proxyErrorReason(err error) string {
	if errors.Is(err, context.Canceled) {
		return "canceled"
	}
	var dnsError *net.DNSError
	if errors.As(err, &dnsError) {
		return "dns"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	var networkError net.Error
	if errors.As(err, &networkError) && networkError.Timeout() {
		return "timeout"
	}
	var operationError *net.OpError
	if errors.As(err, &operationError) && operationError.Op == "dial" {
		return "connect"
	}
	return "other"
}
