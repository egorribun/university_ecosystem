package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// redisConnectPolicy bounds how long, and how often, the initial connection to
// a Redis is retried. Compose and Kubernetes do not order container start, so a
// Redis that is still starting must delay the hub, not disable it for the life
// of the process.
type redisConnectPolicy struct {
	// Base is the wait after the first failed attempt; it doubles up to Max.
	Base time.Duration
	// Max caps a single wait, including its jitter.
	Max time.Duration
	// Budget is the time within which attempts are made. The last wait is cut to
	// the time left, so one final attempt happens exactly at the budget.
	Budget time.Duration
	// PingTimeout bounds one attempt.
	PingTimeout time.Duration
}

var (
	// appRedisConnectPolicy covers the optional L2 cache Redis. Exhausting it
	// does not stop the hub: it keeps the client, whose pool dials again on the
	// next command, and readiness reports the dependency until it answers.
	appRedisConnectPolicy = redisConnectPolicy{
		Base:        time.Second,
		Max:         8 * time.Second,
		Budget:      20 * time.Second,
		PingTimeout: 3 * time.Second,
	}
	// revocationRedisConnectPolicy covers the security store the hub cannot
	// start without. The Helm startup probe tolerates 150 s without a listener;
	// together with the policy above this stays well inside that bound, and an
	// exhausted budget still fails the start so the orchestrator restarts it.
	revocationRedisConnectPolicy = redisConnectPolicy{
		Base:        time.Second,
		Max:         8 * time.Second,
		Budget:      60 * time.Second,
		PingTimeout: 5 * time.Second,
	}

	// Clock, wait and client seams keep the backoff schedule deterministic and
	// let tests dial an in-memory server instead of a real port.
	redisRetryNow      = time.Now
	redisRetrySleep    = sleepWithContext
	newRedisClientFunc = redis.NewClient
	// cryptoRandReadFunc supplies jitter without the weak PRNG flagged by SAST.
	cryptoRandReadFunc = rand.Read
)

// errRedisRejected marks a startup failure that no retry can fix: the server
// answered, but refused the configured credentials or their permissions.
var errRedisRejected = errors.New("redis rejected the configured credentials")

// isPermanentRedisError reports a server reply that stays the same on every
// attempt. Waiting out the budget for it would only delay the failure.
func isPermanentRedisError(err error) bool {
	if redis.IsAuthError(err) || redis.IsPermissionError(err) {
		return true
	}
	var reply redis.Error
	if !errors.As(err, &reply) {
		return false
	}
	// Older servers and a password given to a server without one answer with a
	// plain ERR reply instead of WRONGPASS or NOAUTH.
	message := reply.Error()
	return strings.HasPrefix(message, "ERR invalid password") ||
		strings.HasPrefix(message, "ERR AUTH <password> called without") ||
		strings.HasPrefix(message, "ERR Client sent AUTH")
}

// delay returns the jittered wait after the given failed attempt (1-based):
// exponential growth from Base, spread over 75%-125% so replicas that started
// together do not retry in lockstep, and never above Max.
func (p redisConnectPolicy) delay(attempt int) time.Duration {
	wait := p.Base
	for step := 1; step < attempt && wait < p.Max; step++ {
		wait *= 2
	}
	wait = min(wait, p.Max)
	return min(time.Duration(float64(wait)*(0.75+redisJitter()*0.5)), p.Max)
}

// redisJitter returns a value in [0, 1). Jitter is not a security token; the
// midpoint fallback only keeps the schedule bounded if the OS entropy source is
// unavailable.
func redisJitter() float64 {
	var randomBytes [8]byte
	if _, err := cryptoRandReadFunc(randomBytes[:]); err != nil {
		return 0.5
	}
	const mantissaBits = 53
	const mantissaScale = float64(uint64(1) << mantissaBits)
	return float64(binary.BigEndian.Uint64(randomBytes[:])>>(64-mantissaBits)) / mantissaScale
}

func sleepWithContext(ctx context.Context, wait time.Duration) error {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func pingRedis(ctx context.Context, client *redis.Client, timeout time.Duration) error {
	pingCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return client.Ping(pingCtx).Err()
}

// connectRedis pings client until it answers, waiting between attempts with
// bounded exponential backoff and jitter. It returns an error when the budget
// is spent, when ctx ends, or at once when the server rejects the credentials
// (errRedisRejected); it never closes the client. The call blocks, so bootstrap
// decides what a failure means for the dependency.
func connectRedis(ctx context.Context, logger *slog.Logger, name string, client *redis.Client, policy redisConnectPolicy) error {
	deadline := redisRetryNow().Add(policy.Budget)
	for attempt := 1; ; attempt++ {
		err := pingRedis(ctx, client, policy.PingTimeout)
		if err == nil {
			if attempt > 1 {
				logger.InfoContext(ctx, "Redis reachable after startup retries", "redis", name, "attempts", attempt)
			}
			return nil
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return fmt.Errorf("startup interrupted after %d attempts: %w", attempt, ctxErr)
		}
		if isPermanentRedisError(err) {
			return fmt.Errorf("%w after %d attempts: %w", errRedisRejected, attempt, err)
		}
		remaining := deadline.Sub(redisRetryNow())
		if remaining <= 0 {
			return fmt.Errorf("%d attempts: %w", attempt, err)
		}
		wait := min(policy.delay(attempt), remaining)
		logger.WarnContext(ctx, "Redis not reachable yet; retrying",
			"redis", name, "attempt", attempt, "retry_in", wait.String(), "err", err)
		if sleepErr := redisRetrySleep(ctx, wait); sleepErr != nil {
			return fmt.Errorf("startup interrupted after %d attempts: %w", attempt, sleepErr)
		}
	}
}
