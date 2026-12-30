package handlers

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httputil"
	"strings"
	"time"

	"log/slog"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/gateway/middleware"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	grpc_health_v1 "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

// ProxyHandler creates a Gin handler that proxies requests to the backend.
//
// When internalSecret is non-empty, it HMAC-SHA256 signs the
// X-User-ID and X-Session-ID headers and forwards the digest as
// X-Internal-Signature. The backend verifies this signature before trusting
// the headers, preventing impersonation via path smuggling or SSRF.
func ProxyHandler(proxy *httputil.ReverseProxy, internalSecret []byte) gin.HandlerFunc {
	return func(c *gin.Context) {
		// Add request ID header if absent or malformed.
		// Use crypto-random UUID instead of timestamp prefix.
		// validate client-supplied ID against UUID format to prevent
		// log injection — a non-UUID value is silently replaced with a fresh ID.
		requestID := c.GetHeader("X-Request-ID")
		if !middleware.ValidRequestID(requestID) {
			requestID = uuid.New().String()
		}
		c.Request.Header.Set("X-Request-ID", requestID)

		// RZ: Drop any internal auth headers from the client before proxying.
		// This ensures zero-trust between client and backend — only gateway-issued
		// headers (verified below) are forwarded.
		c.Request.Header.Del("X-User-ID")
		c.Request.Header.Del("X-Session-ID")
		c.Request.Header.Del("X-Tenant-ID")
		c.Request.Header.Del("X-Internal-Signature") // prevent client forgery

		// Inject verified identity headers from validated JWT claims.
		userIDVal, hasUser := c.Get("user_id")
		sessionIDVal, hasSession := c.Get("session_id")
		tenantIDVal, _ := c.Get("tenant_id")

		// Use two-value type assertion to avoid panic on non-string ctx values.
		userID, userOK := userIDVal.(string)
		sessionID, sessionOK := sessionIDVal.(string)
		tenantID, _ := tenantIDVal.(string)
		if hasUser && userOK {
			c.Request.Header.Set("X-User-ID", userID)
		}
		if hasSession && sessionOK {
			c.Request.Header.Set("X-Session-ID", sessionID)
		}
		if tenantID != "" {
			c.Request.Header.Set("X-Tenant-ID", tenantID)
		}

		// Sign identity headers with HMAC-SHA256 so the backend can
		// cryptographically verify that this request passed through the gateway.
		// Signature covers "{user_id}:{session_id}:{tenant_id}" (or "{user_id}:{session_id}").
		if len(internalSecret) > 0 && userID != "" && sessionID != "" {
			mac := hmac.New(sha256.New, internalSecret)
			if tenantID != "" {
				mac.Write([]byte(userID + ":" + sessionID + ":" + tenantID))
			} else {
				mac.Write([]byte(userID + ":" + sessionID))
			}
			c.Request.Header.Set("X-Internal-Signature", hex.EncodeToString(mac.Sum(nil)))
		}

		// The hooks of the proxy see only the request, not the gin route.
		proxy.ServeHTTP(c.Writer, c.Request.WithContext(context.WithValue(c.Request.Context(), proxiedRoute{}, c.FullPath())))
	}
}

type proxiedRoute struct{}

// ProxiedRoute returns the route pattern of a request that ProxyHandler passed
// on, and "" for any other.
func ProxiedRoute(ctx context.Context) string {
	route, _ := ctx.Value(proxiedRoute{}).(string)
	return route
}

// HealthHandler returns a simple OK status to indicate the gateway is running.
func HealthHandler(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"status": "healthy", "service": "gateway"})
}

type fileProcessorHealthChecker interface {
	Check(context.Context, *grpc_health_v1.HealthCheckRequest, ...grpc.CallOption) (*grpc_health_v1.HealthCheckResponse, error)
}

// ReadinessCheck reports one startup dependency that can recover later. The
// gateway serves traffic while it is degraded, but a degraded gateway answers
// authenticated requests with 503 or throttles them to the in-memory fallback,
// so readiness must say so until the dependency returns.
type ReadinessCheck struct {
	Name  string
	Ready func() bool
}

// ReadinessGate answers 503 with the degraded dependencies for the route at
// path before its handler runs, and lets every other request through. Keeping
// the gate apart from ReadinessHandler leaves that handler as exactly the real
// file-processor health RPC the kind mTLS proof depends on.
func ReadinessGate(path string, checks ...ReadinessCheck) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.FullPath() != path {
			c.Next()
			return
		}
		var degraded []string
		for _, check := range checks {
			if !check.Ready() {
				degraded = append(degraded, check.Name)
			}
		}
		if len(degraded) > 0 {
			c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{"status": "not_ready", "service": "gateway", "degraded": degraded})
			return
		}
		c.Next()
	}
}

// ReadinessHandler proves that the gateway's real gRPC transport can complete
// an authenticated file-processor health RPC. The request context owns the
// bounded child context, so cancellation never leaves a probe goroutine behind.
func ReadinessHandler(client fileProcessorHealthChecker, timeout time.Duration) gin.HandlerFunc {
	return func(c *gin.Context) {
		if client == nil || timeout <= 0 {
			c.JSON(http.StatusServiceUnavailable, gin.H{"status": "not_ready", "service": "gateway"})
			return
		}
		ctx, cancel := context.WithTimeout(c.Request.Context(), timeout)
		defer cancel()
		response, err := client.Check(ctx, &grpc_health_v1.HealthCheckRequest{Service: "file_processor.v1.FileProcessingService"})
		if err != nil || response.GetStatus() != grpc_health_v1.HealthCheckResponse_SERVING {
			c.JSON(http.StatusServiceUnavailable, gin.H{"status": "not_ready", "service": "gateway"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ready", "service": "gateway"})
	}
}

// ReadinessWithoutFileProcessorHandler answers readiness for a deployment that
// runs no file processor. The readiness gates in front of the route still apply.
func ReadinessWithoutFileProcessorHandler() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ready", "service": "gateway"})
	}
}

// ProxyWithoutFileHandler refuses /v1/files/process/sync in a deployment that
// runs no file processor, so the caller gets an answer instead of waiting for a
// service that does not exist. Everything else goes to the reverse proxy.
func ProxyWithoutFileHandler(proxy *httputil.ReverseProxy, internalSecret []byte) gin.HandlerFunc {
	proxyFn := ProxyHandler(proxy, internalSecret)

	return func(c *gin.Context) {
		if isFileProcessSync(c) {
			c.JSON(http.StatusServiceUnavailable, gin.H{"error": "file_processing_disabled"})
			return
		}
		proxyFn(c)
	}
}

func isFileProcessSync(c *gin.Context) bool {
	return c.Request.Method == http.MethodPost && c.Param("path") == "/files/process/sync"
}

// ProxyOrFileHandler routes /v1/files/process/sync to gRPC file-processor,
// everything else to the reverse proxy. This avoids gin wildcard route conflict
// between /v1/files/* and /v1/*path.
func ProxyOrFileHandler(proxy *httputil.ReverseProxy, internalSecret []byte, grpcConn *grpc.ClientConn, fileClient pb.FileProcessingServiceClient, logger *slog.Logger, capabilitySecrets ...[]byte) gin.HandlerFunc {
	proxyFn := ProxyHandler(proxy, internalSecret)
	fileFn := FileProcessSyncHandler(grpcConn, fileClient, logger, capabilitySecrets...)

	return func(c *gin.Context) {
		if isFileProcessSync(c) {
			fileFn(c)
			return
		}
		proxyFn(c)
	}
}

const maxFileProcessSyncBodyBytes = 64 << 10

// fileProcessSyncRequest is the validated HTTP representation of a synchronous
// file-processing request. Keeping it named makes the request validation and
// capability binding helpers share one exact contract.
type fileProcessSyncRequest struct {
	ID        string            `json:"id" binding:"required,uuid"`
	Type      string            `json:"type" binding:"required"`
	SourceKey string            `json:"source_key" binding:"required"`
	DestKey   string            `json:"dest_key" binding:"required"`
	Options   map[string]string `json:"options"`
}

func bindFileProcessSyncRequest(c *gin.Context) (fileProcessSyncRequest, error) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxFileProcessSyncBodyBytes)
	var req fileProcessSyncRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		return fileProcessSyncRequest{}, err
	}
	return req, nil
}

// requireFileProcessCapabilityHeader rejects missing or blank capability headers
// before reading or decoding the JSON request body.
func requireFileProcessCapabilityHeader(c *gin.Context, capabilitySecrets ...[]byte) (string, []byte, bool) {
	if len(capabilitySecrets) == 0 || len(capabilitySecrets[0]) == 0 {
		return "", nil, true
	}

	values := c.Request.Header.Values(pb.ProcessingCapabilityHeader)
	if len(values) != 1 || strings.TrimSpace(values[0]) == "" {
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden"})
		return "", nil, false
	}
	return strings.TrimSpace(values[0]), capabilitySecrets[0], true
}

// verifyFileProcessCapability validates the trusted backend proof before any
// caller-controlled capability reaches the gRPC boundary. It also removes the
// bearer value from the HTTP request once verified so generic middleware and
// access logging cannot persist it.
func verifyFileProcessCapability(c *gin.Context, verifiedCapability string, req fileProcessSyncRequest, capabilitySecret []byte) (string, bool) {
	if verifiedCapability == "" {
		return "", true
	}

	userID, userOK := c.Get("user_id")
	sessionID, sessionOK := c.Get("session_id")
	user, userStringOK := userID.(string)
	session, sessionStringOK := sessionID.(string)
	tenant, _ := c.Get("tenant_id")
	tenantID, _ := tenant.(string)
	if !userOK || !sessionOK || !userStringOK || !sessionStringOK || user == "" || session == "" {
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden"})
		return "", false
	}

	claims, err := pb.VerifyProcessingCapability(verifiedCapability, capabilitySecret, time.Now().UTC())
	if err != nil || !claims.Matches(pb.ProcessingCapabilityExpectation{
		ID:        req.ID,
		Type:      req.Type,
		SourceKey: req.SourceKey,
		DestKey:   req.DestKey,
		UserID:    user,
		SessionID: session,
		TenantID:  tenantID,
	}) {
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden"})
		return "", false
	}

	c.Request.Header.Del(pb.ProcessingCapabilityHeader)
	return verifiedCapability, true
}

func fileProcessRPCContext(c *gin.Context, verifiedCapability string) (context.Context, context.CancelFunc) {
	// Use the per-request context so cancellation propagates when the client
	// disconnects.
	rpcCtx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Second)
	// Match JWTMiddleware.Validate's cookie-first selection exactly. Browser
	// requests have an HttpOnly access cookie and normally no bearer header.
	// This handler is reached only after that middleware validates the selected
	// credential; do not forward a conflicting, unselected Authorization value.
	authHeader := c.GetHeader("Authorization")
	if token, err := c.Cookie(middleware.AccessTokenCookieName); err == nil && token != "" {
		authHeader = "Bearer " + token
	}
	if authHeader != "" {
		rpcCtx = metadata.AppendToOutgoingContext(rpcCtx, "authorization", authHeader)
	}
	tenantIDVal, _ := c.Get("tenant_id")
	if tenantID, ok := tenantIDVal.(string); ok && tenantID != "" {
		rpcCtx = metadata.AppendToOutgoingContext(rpcCtx, "x-tenant-id", tenantID)
	}
	if verifiedCapability != "" {
		rpcCtx = metadata.AppendToOutgoingContext(
			rpcCtx,
			strings.ToLower(pb.ProcessingCapabilityHeader),
			verifiedCapability,
		)
	}
	return rpcCtx, cancel
}

func writeFileProcessError(ctx context.Context, c *gin.Context, logger *slog.Logger, err error) {
	// Map gRPC status codes to semantically correct HTTP codes.
	// Load balancers and monitoring treat 504 vs 500 very differently — 504
	// triggers upstream-timeout alerts and retries, 500 triggers error-rate alerts.
	code := status.Code(err)
	switch code {
	case codes.DeadlineExceeded:
		logger.WarnContext(ctx, "gRPC upstream timeout", "grpc_code", code.String())
		c.JSON(http.StatusGatewayTimeout, gin.H{"error": "upstream_timeout"})
	case codes.Unavailable:
		logger.WarnContext(ctx, "gRPC upstream unavailable", "grpc_code", code.String())
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "upstream_unavailable"})
	case codes.PermissionDenied, codes.Unauthenticated:
		logger.WarnContext(ctx, "gRPC permission denied", "grpc_code", code.String())
		c.JSON(http.StatusForbidden, gin.H{"error": "forbidden"})
	case codes.ResourceExhausted:
		logger.WarnContext(ctx, "gRPC resource exhausted", "grpc_code", code.String())
		c.JSON(http.StatusTooManyRequests, gin.H{"error": "too_many_requests"})
	case codes.InvalidArgument:
		logger.WarnContext(ctx, "gRPC invalid argument", "grpc_code", code.String())
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_argument"})
	case codes.NotFound:
		logger.WarnContext(ctx, "gRPC resource not found", "grpc_code", code.String())
		c.JSON(http.StatusNotFound, gin.H{"error": "not_found"})
	case codes.AlreadyExists:
		logger.WarnContext(ctx, "gRPC resource already exists", "grpc_code", code.String())
		c.JSON(http.StatusConflict, gin.H{"error": "already_exists"})
	case codes.Unimplemented:
		logger.WarnContext(ctx, "gRPC method unimplemented", "grpc_code", code.String())
		c.JSON(http.StatusNotImplemented, gin.H{"error": "unimplemented"})
	case codes.OK, codes.Canceled, codes.Unknown, codes.FailedPrecondition, codes.Aborted, codes.OutOfRange, codes.Internal, codes.DataLoss:
		// Fall through to the default handler for uncommon/unexpected codes.
		fallthrough
	default:
		logger.ErrorContext(ctx, "gRPC call failed", "grpc_code", code.String())
		c.JSON(http.StatusInternalServerError, gin.H{"error": "processing_failed"})
	}
}

// FileProcessSyncHandler proxies a synchronous file-processing request to the
// file-processor service over gRPC.
func FileProcessSyncHandler(grpcConn *grpc.ClientConn, fileClient pb.FileProcessingServiceClient, logger *slog.Logger, capabilitySecrets ...[]byte) gin.HandlerFunc {
	return func(c *gin.Context) {
		// grpcConn.GetState() is advisory and was
		// intentionally removed; the RPC itself reports transient failures.
		if grpcConn == nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"error": "File processor unavailable"})
			return
		}

		capabilityHeader, capabilitySecret, ok := requireFileProcessCapabilityHeader(c, capabilitySecrets...)
		if !ok {
			return
		}

		req, err := bindFileProcessSyncRequest(c)
		if err != nil {
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				c.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "request body too large"})
				return
			}
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid request payload"})
			return
		}

		verifiedCapability, ok := verifyFileProcessCapability(c, capabilityHeader, req, capabilitySecret)
		if !ok {
			return
		}

		if fileClient == nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"error": "File processor unavailable"})
			return
		}

		rpcCtx, cancel := fileProcessRPCContext(c, verifiedCapability)
		defer cancel()
		resp, err := fileClient.ProcessFile(rpcCtx, &pb.ProcessFileRequest{
			Id:        req.ID,
			Type:      req.Type,
			SourceKey: req.SourceKey,
			DestKey:   req.DestKey,
			Options:   req.Options,
		})
		if err != nil {
			writeFileProcessError(c.Request.Context(), c, logger, err)
			return
		}

		c.JSON(http.StatusOK, resp)
	}
}
