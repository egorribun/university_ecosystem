package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"syscall"
	"testing"
)

type syntheticTimeout struct{}

func (syntheticTimeout) Error() string   { return "synthetic private detail" }
func (syntheticTimeout) Timeout() bool   { return true }
func (syntheticTimeout) Temporary() bool { return true }

func TestProxyErrorReason(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"nil", nil, "other"},
		{"unknown", errors.New("synthetic private detail"), "other"},
		{"canceled", &net.OpError{Op: "dial", Err: context.Canceled}, "canceled"},
		{"dns", &net.OpError{Op: "dial", Err: &net.DNSError{Err: "synthetic", Name: "example.invalid"}}, "dns"},
		{"dns timeout", &net.OpError{Op: "dial", Err: &net.DNSError{Err: "synthetic", IsTimeout: true}}, "dns"},
		{"deadline", fmt.Errorf("synthetic: %w", context.DeadlineExceeded), "timeout"},
		{"network timeout", &net.OpError{Op: "read", Err: syntheticTimeout{}}, "timeout"},
		{"connection", &net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}, "connect"},
		{"other network failure", &net.OpError{Op: "read", Err: syscall.ECONNRESET}, "other"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := proxyErrorReason(tc.err); got != tc.want {
				t.Fatalf("reason = %q, want %q", got, tc.want)
			}
		})
	}
}
