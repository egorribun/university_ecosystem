package middleware

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"time"

	"github.com/redis/go-redis/v9"
)

// ReconnectPolicy shapes the retry delays after a failed startup connection.
type ReconnectPolicy struct {
	Base time.Duration
	Max  time.Duration
}

// DefaultReconnectPolicy retries after 1 s and backs off to 30 s, the same
// envelope the revocation listener uses after a lost subscription.
var DefaultReconnectPolicy = ReconnectPolicy{Base: time.Second, Max: 30 * time.Second}

// delay returns the jittered wait before the given attempt (1-based).
func (p ReconnectPolicy) delay(attempt int) time.Duration {
	delay := math.Min(float64(p.Base)*math.Pow(2, float64(attempt-1)), float64(p.Max))
	// 75%-125% of the computed delay, so replicas do not retry in lockstep.
	return time.Duration(delay * (0.75 + secureRandomFloat64()*0.5))
}

// ReconnectRedis calls dial until it succeeds or ctx ends, waiting between
// attempts, and then hands the connected client to install. A gateway that
// started while a Redis it depends on was down would otherwise stay degraded
// until someone restarted it. The call blocks; run it in a goroutine the owner
// tracks. A client that connects after ctx ended is closed, never installed.
func ReconnectRedis(
	ctx context.Context,
	logger *slog.Logger,
	name string,
	policy ReconnectPolicy,
	dial func(context.Context) (*redis.Client, error),
	install func(*redis.Client),
) {
	for attempt := 1; ; attempt++ {
		wait := policy.delay(attempt)
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}

		client, err := dial(ctx)
		if err != nil {
			logger.WarnContext(ctx, "Redis still unavailable; retrying",
				"redis", name, "attempt", attempt, "error_type", fmt.Sprintf("%T", err))
			continue
		}
		if ctx.Err() != nil {
			if closeErr := client.Close(); closeErr != nil {
				logger.WarnContext(ctx, "failed to close Redis client opened during shutdown",
					"redis", name, "error_type", fmt.Sprintf("%T", closeErr))
			}
			return
		}
		install(client)
		logger.InfoContext(ctx, "Redis connection established after startup failure",
			"redis", name, "attempt", attempt)
		return
	}
}
