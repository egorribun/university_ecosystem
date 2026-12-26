// ssr-proxy bridges pod-local SSR HTTP to the backend's SPIFFE mTLS listener.
package main

import (
	"cmp"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/spiffe/go-spiffe/v2/bundle/x509bundle"
	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/spiffe/go-spiffe/v2/spiffetls/tlsconfig"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
	"github.com/spiffe/go-spiffe/v2/workloadapi"
	"github.com/university-ecosystem/services/pkg/logging"
)

const (
	defaultListenAddress   = "127.0.0.1:18000"
	defaultConnectTimeout  = 10 * time.Second
	defaultFetchTimeout    = 5 * time.Second
	defaultRefreshInterval = 250 * time.Millisecond
	defaultRefreshTimeout  = time.Second
	defaultDialTimeout     = 5 * time.Second
	defaultTLSTimeout      = 5 * time.Second
	defaultHeaderTimeout   = 15 * time.Second
	defaultRequestTimeout  = 30 * time.Second
	defaultReadHeaderTime  = 5 * time.Second
	defaultReadTimeout     = 30 * time.Second
	defaultWriteTimeout    = 30 * time.Second
	defaultIdleTimeout     = 30 * time.Second
	defaultMaxHeaderBytes  = 32 << 10
	defaultProbeTimeout    = 3 * time.Second
	// maxRefreshFailures consecutive failed reads of the identity end the requests
	// in flight: a short break of the Workload API stream says nothing about it.
	maxRefreshFailures = 3
	livePath           = "/_ssr_proxy/live"
)

var errWorkloadFetch = errors.New("workload API fetch failed")

var exitProcess = os.Exit

type workloadClient interface {
	WatchX509Context(context.Context, workloadapi.X509ContextWatcher) error
	Close() error
}

var openWorkloadClient = func(ctx context.Context, socket string) (workloadClient, error) {
	client, err := workloadapi.New(ctx, workloadapi.WithAddr(socket), workloadapi.WithBackoffStrategy(watchRetry{}),
		workloadapi.WithDialOptions(reconnect()))
	if err != nil {
		return nil, err
	}
	return client, nil
}

type proxyConfig struct {
	origin     *url.URL
	listenAddr string
	socket     string
	self       spiffeid.ID
	peer       spiffeid.ID
	drain      time.Duration
}

// The frontend has a 10 s preStop and then drains for up to 30 s; the pod's
// termination grace period is 45 s.
// Variables, so that tests do not wait that long.
var (
	frontendDrainWindow = 40 * time.Second
	shutdownGrace       = 3 * time.Second
)

// errNoResponse covers a nil response without an error, which net/http does not return.
var errNoResponse = errors.New("no response")

type checkedIdentity struct {
	source x509svid.Source
	id     spiffeid.ID
}

func (s checkedIdentity) GetX509SVID() (*x509svid.SVID, error) {
	if s.source == nil {
		return nil, errors.New("SVID source is required")
	}
	if s.id.IsZero() {
		return nil, errors.New("expected SPIFFE ID is required")
	}
	svid, err := s.source.GetX509SVID()
	if err != nil {
		return nil, err
	}
	if svid == nil {
		return nil, errors.New("SVID is nil")
	}
	if svid.ID != s.id {
		return nil, errors.New("SVID ID does not match configured SPIFFE ID")
	}
	if len(svid.Certificates) == 0 {
		return nil, errors.New("SVID certificate chain is empty")
	}
	if svid.Certificates[0] == nil {
		return nil, errors.New("SVID leaf certificate is nil")
	}
	certID, err := x509svid.IDFromCert(svid.Certificates[0])
	if err != nil || certID != s.id {
		return nil, errors.New("SVID leaf certificate SPIFFE ID does not match configured SPIFFE ID")
	}
	if _, err := certificateDeadline(svid.Certificates); err != nil {
		return nil, err
	}
	return svid, nil
}

func validatePort(portStr string) error {
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 || strconv.Itoa(port) != portStr {
		return errors.New("port must be an integer between 1 and 65535")
	}
	return nil
}

func parseOrigin(raw string) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil {
		return nil, errors.New("SSR_BACKEND_ORIGIN is not a valid URL")
	}
	if parsed.Scheme != "https" || parsed.Opaque != "" || parsed.Hostname() == "" || strings.HasSuffix(parsed.Host, ":") {
		return nil, errors.New("SSR_BACKEND_ORIGIN must be an https origin with hostname")
	}
	if parsed.User != nil {
		return nil, errors.New("SSR_BACKEND_ORIGIN must not contain userinfo")
	}
	if err := requireBareOrigin(raw, parsed); err != nil {
		return nil, err
	}
	if portStr := parsed.Port(); portStr != "" {
		if err := validatePort(portStr); err != nil {
			return nil, errors.New("SSR_BACKEND_ORIGIN port is invalid")
		}
	}
	return parsed, nil
}

func hasQueryOrFragment(raw string, parsed *url.URL) (query, fragment bool) {
	return parsed.RawQuery != "" || parsed.ForceQuery,
		parsed.Fragment != "" || parsed.RawFragment != "" || strings.Contains(raw, "#")
}

func requireBareOrigin(raw string, parsed *url.URL) error {
	query, fragment := hasQueryOrFragment(raw, parsed)
	switch {
	case query:
		return errors.New("SSR_BACKEND_ORIGIN must not contain a query string")
	case fragment:
		return errors.New("SSR_BACKEND_ORIGIN must not contain a fragment")
	case parsed.RawPath != "" || (parsed.Path != "" && parsed.Path != "/"):
		return errors.New("SSR_BACKEND_ORIGIN must not contain a path")
	}
	return nil
}

func parseListenAddress(value string) (string, error) {
	host, portStr, err := net.SplitHostPort(value)
	if err != nil {
		return "", errors.New("SSR_PROXY_LISTEN_ADDR must be a host:port loopback address")
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return "", errors.New("SSR_PROXY_LISTEN_ADDR must use a loopback IP literal")
	}
	if err := validatePort(portStr); err != nil {
		return "", errors.New("SSR_PROXY_LISTEN_ADDR port is invalid")
	}
	return value, nil
}

func listenAddress(getenv func(string) string) (string, error) {
	value := getenv("SSR_PROXY_LISTEN_ADDR")
	if value == "" {
		value = defaultListenAddress
	}
	return parseListenAddress(value)
}

func validSocket(value string) bool {
	parsed, err := url.Parse(value)
	if err != nil {
		return false
	}
	if parsed.Scheme != "unix" || parsed.Opaque != "" || parsed.Host != "" || parsed.User != nil {
		return false
	}
	if !strings.HasPrefix(parsed.Path, "/") || parsed.Path == "/" || parsed.RawPath != "" {
		return false
	}
	if query, fragment := hasQueryOrFragment(value, parsed); query || fragment {
		return false
	}
	for _, segment := range strings.Split(parsed.Path, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}
	return true
}

func readConfig(getenv func(string) string) (proxyConfig, error) {
	if getenv == nil {
		return proxyConfig{}, errors.New("environment reader is required")
	}
	if getenv("SSR_MTLS_ENABLED") != "true" {
		return proxyConfig{}, errors.New("SSR_MTLS_ENABLED must be true")
	}
	origin, err := parseOrigin(getenv("SSR_BACKEND_ORIGIN"))
	if err != nil {
		return proxyConfig{}, err
	}
	listenAddr, err := listenAddress(getenv)
	if err != nil {
		return proxyConfig{}, err
	}
	socket := getenv("SPIFFE_ENDPOINT_SOCKET")
	if !validSocket(socket) {
		return proxyConfig{}, errors.New("SPIFFE_ENDPOINT_SOCKET must be a valid unix socket URI")
	}
	td, err := spiffeid.TrustDomainFromString(getenv("SSR_SPIFFE_TRUST_DOMAIN"))
	if err != nil {
		return proxyConfig{}, errors.New("SSR_SPIFFE_TRUST_DOMAIN is invalid")
	}
	self, err := spiffeid.FromString(getenv("SSR_SPIFFE_ID"))
	if err != nil || self.TrustDomain() != td || self.Path() == "" {
		return proxyConfig{}, errors.New("SSR_SPIFFE_ID is invalid for configured trust domain")
	}
	peer, err := spiffeid.FromString(getenv("SSR_BACKEND_SPIFFE_ID"))
	if err != nil || peer.TrustDomain() != td || peer.Path() == "" || peer == self {
		return proxyConfig{}, errors.New("SSR_BACKEND_SPIFFE_ID is invalid for configured trust domain")
	}
	return proxyConfig{
		origin:     origin,
		listenAddr: listenAddr,
		socket:     socket,
		self:       self,
		peer:       peer,
		drain:      frontendDrainWindow,
	}, nil
}

func certificateDeadline(certs []*x509.Certificate) (time.Time, error) {
	if len(certs) == 0 {
		return time.Time{}, errors.New("certificate list is empty")
	}
	now := time.Now()
	var deadline time.Time
	for _, cert := range certs {
		if cert == nil {
			return time.Time{}, errors.New("certificate is nil")
		}
		if now.Before(cert.NotBefore) || !now.Before(cert.NotAfter) {
			return time.Time{}, errors.New("certificate is not currently valid")
		}
		if deadline.IsZero() || cert.NotAfter.Before(deadline) {
			deadline = cert.NotAfter
		}
	}
	return deadline, nil
}

type fetchContext func(context.Context) (*workloadapi.X509Context, error)

func snapshot(ctx context.Context, cfg proxyConfig, fetch fetchContext) (*x509svid.SVID, *x509bundle.Bundle, time.Time, error) {
	if fetch == nil {
		return nil, nil, time.Time{}, errors.New("workload fetch function is required")
	}
	fetchCtx, cancel := context.WithTimeout(ctx, defaultFetchTimeout)
	defer cancel()
	x509Ctx, err := fetch(fetchCtx)
	if err != nil {
		return nil, nil, time.Time{}, fmt.Errorf("%w: %w", errWorkloadFetch, err)
	}
	if x509Ctx == nil || len(x509Ctx.SVIDs) == 0 || x509Ctx.Bundles == nil {
		return nil, nil, time.Time{}, errors.New("workload X509 context is incomplete")
	}
	defaultSVID := x509Ctx.DefaultSVID()
	if defaultSVID == nil {
		return nil, nil, time.Time{}, errors.New("workload default SVID is nil")
	}
	svid, err := (checkedIdentity{source: defaultSVID, id: cfg.self}).GetX509SVID()
	if err != nil {
		return nil, nil, time.Time{}, err
	}
	bundle, err := x509Ctx.Bundles.GetX509BundleForTrustDomain(cfg.self.TrustDomain())
	if err != nil || bundle == nil {
		return nil, nil, time.Time{}, errors.New("local trust domain bundle is unavailable")
	}
	authorities := bundle.X509Authorities()
	if len(authorities) == 0 {
		return nil, nil, time.Time{}, errors.New("local trust domain bundle is empty")
	}
	allCerts := make([]*x509.Certificate, 0, len(svid.Certificates)+len(authorities))
	allCerts = append(allCerts, svid.Certificates...)
	allCerts = append(allCerts, authorities...)
	deadline, err := certificateDeadline(allCerts)
	if err != nil {
		return nil, nil, time.Time{}, err
	}
	raw := make([][]byte, 0, len(svid.Certificates))
	for _, cert := range svid.Certificates {
		raw = append(raw, cert.Raw)
	}
	// The leaf's SPIFFE ID already matches; this proves the bundle signed it.
	if _, _, err := x509svid.ParseAndVerify(raw, bundle); err != nil {
		return nil, nil, time.Time{}, err
	}
	return svid, bundle, deadline, nil
}

func generationFingerprint(svid *x509svid.SVID, bundle *x509bundle.Bundle) [sha256.Size]byte {
	hasher := sha256.New()
	writeCertList(hasher, svid.Certificates)
	writeCertList(hasher, bundle.X509Authorities())
	var sum [sha256.Size]byte
	hasher.Sum(sum[:0])
	return sum
}

func writeCertList(hasher hash.Hash, certs []*x509.Certificate) {
	var lenBuf [8]byte
	binary.BigEndian.PutUint64(lenBuf[:], uint64(len(certs)))
	_, _ = hasher.Write(lenBuf[:])
	for _, cert := range certs {
		binary.BigEndian.PutUint64(lenBuf[:], uint64(len(cert.Raw)))
		_, _ = hasher.Write(lenBuf[:])
		_, _ = hasher.Write(cert.Raw)
	}
}

func watchGeneration(
	parent context.Context,
	cfg proxyConfig,
	fetch fetchContext,
	fingerprint [sha256.Size]byte,
) (context.Context, func()) {
	ctx, cancel := context.WithCancelCause(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(defaultRefreshInterval)
		defer ticker.Stop()
		failures := 0
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				refreshCtx, cancelRefresh := context.WithTimeout(ctx, defaultRefreshTimeout)
				svid, bundle, _, err := snapshot(refreshCtx, cfg, fetch)
				cancelRefresh()
				switch {
				case errors.Is(err, errWorkloadFetch):
					failures++
					if failures < maxRefreshFailures {
						continue
					}
					cancel(err)
				case err != nil:
					cancel(err)
				case generationFingerprint(svid, bundle) != fingerprint:
					cancel(errors.New("workload identity or trust bundle was replaced"))
				default:
					failures = 0
					continue
				}
				return
			}
		}
	}()
	return ctx, func() {
		cancel(nil)
		<-done
	}
}

func peerDeadline(
	ctx context.Context,
	cancel context.CancelFunc,
	deadline time.Time,
) (func(tls.ConnectionState) error, func()) {
	var mu sync.Mutex
	stopped := false
	currentDeadline := deadline
	timer := time.AfterFunc(time.Until(deadline), cancel)

	verify := func(state tls.ConnectionState) error {
		peerExpiry, err := certificateDeadline(state.PeerCertificates)
		if err != nil {
			cancel()
			return err
		}
		mu.Lock()
		defer mu.Unlock()
		if stopped || ctx.Err() != nil {
			cancel()
			return errors.New("request context expired before peer verification")
		}
		if peerExpiry.Before(currentDeadline) {
			currentDeadline = peerExpiry
			timer.Stop()
			timer = time.AfterFunc(time.Until(peerExpiry), cancel)
		}
		return nil
	}

	stop := func() {
		mu.Lock()
		stopped = true
		timer.Stop()
		mu.Unlock()
	}

	return verify, stop
}

type cancelBody struct {
	io.ReadCloser
	ctx    context.Context
	cancel func()
}

// Read lets no answer end cleanly once the request was given up: a backend can
// send its last chunk because the proxy is closing the connection, and the
// client would take the cut-off answer for a complete one.
func (b *cancelBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if errors.Is(err, io.EOF) && b.ctx.Err() != nil {
		err = fmt.Errorf("%w: %w", io.ErrUnexpectedEOF, context.Cause(b.ctx))
	}
	return n, err
}

func (b *cancelBody) Close() error {
	b.cancel()
	return b.ReadCloser.Close()
}

type liveTransport struct {
	cfg   proxyConfig
	fetch fetchContext
}

func (t liveTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	svid, bundle, deadline, err := snapshot(request.Context(), t.cfg, t.fetch)
	if err != nil {
		return nil, err
	}
	reqCtx, cancelReq := context.WithCancel(request.Context())
	watchCtx, stopWatch := watchGeneration(reqCtx, t.cfg, t.fetch, generationFingerprint(svid, bundle))
	verifyPeer, stopTimer := peerDeadline(watchCtx, cancelReq, deadline)
	cleanup := func() {
		stopTimer()
		cancelReq()
		stopWatch()
	}

	tlsConfig := tlsconfig.MTLSClientConfig(
		checkedIdentity{source: svid, id: t.cfg.self},
		bundle,
		tlsconfig.AuthorizeID(t.cfg.peer),
	)
	tlsConfig.MinVersion = tls.VersionTLS13
	tlsConfig.SessionTicketsDisabled = true
	tlsConfig.VerifyConnection = verifyPeer

	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: defaultDialTimeout}).DialContext,
		TLSClientConfig:       tlsConfig,
		TLSHandshakeTimeout:   defaultTLSTimeout,
		ResponseHeaderTimeout: defaultHeaderTimeout,
		DisableKeepAlives:     true,
		ForceAttemptHTTP2:     false,
		TLSNextProto:          make(map[string]func(string, *tls.Conn) http.RoundTripper),
	}

	response, err := transport.RoundTrip(request.Clone(watchCtx))
	if err != nil || response == nil {
		err = cmp.Or(err, errNoResponse)
		// Say why the watcher ended the request: "context canceled" does not.
		if cause := context.Cause(watchCtx); cause != nil && !errors.Is(cause, context.Canceled) {
			err = fmt.Errorf("%w: %w", cause, err)
		}
		cleanup()
		return nil, err
	}
	response.Body = &cancelBody{
		ReadCloser: response.Body,
		ctx:        watchCtx,
		cancel:     cleanup,
	}
	return response, nil
}

func stripUntrustedHeaders(headers http.Header) {
	for key := range headers {
		lower := strings.ToLower(key)
		if lower == "forwarded" ||
			lower == "x-real-ip" ||
			strings.HasPrefix(lower, "x-forwarded-") ||
			strings.HasPrefix(lower, "x-internal-") {
			delete(headers, key)
		}
	}
}

func hasNonEmptyHeader(headers http.Header, name string) bool {
	for key, values := range headers {
		if strings.EqualFold(key, name) {
			for _, value := range values {
				if value != "" {
					return true
				}
			}
		}
	}
	return false
}

func newProxy(cfg proxyConfig, fetch fetchContext) http.Handler {
	proxy := &httputil.ReverseProxy{
		Transport: liveTransport{cfg: cfg, fetch: fetch},
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(cfg.origin)
			r.Out.Host = cfg.origin.Host
			r.Out.URL.User = nil
			stripUntrustedHeaders(r.Out.Header)
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			slog.ErrorContext(r.Context(), "backend request failed", "error", err.Error())
			http.Error(w, "backend transport unavailable", http.StatusBadGateway)
		},
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(r.Method, http.MethodConnect) ||
			strings.EqualFold(r.Method, http.MethodTrace) ||
			hasNonEmptyHeader(r.Header, "upgrade") {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if r.URL.Path == livePath {
			w.WriteHeader(http.StatusOK)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), defaultRequestTimeout)
		defer cancel()
		proxy.ServeHTTP(w, r.WithContext(ctx))
	})
}

// serve answers until ctx ends, then stays for drain, because the frontend keeps
// rendering while it shuts down, and finally gives running requests grace to end.
func serve(ctx context.Context, listener net.Listener, handler http.Handler, drain, grace time.Duration) error {
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: defaultReadHeaderTime,
		ReadTimeout:       defaultReadTimeout,
		WriteTimeout:      defaultWriteTimeout,
		IdleTimeout:       defaultIdleTimeout,
		MaxHeaderBytes:    defaultMaxHeaderBytes,
	}
	serveDone := make(chan struct{})
	var closeErr error
	var closeDone sync.WaitGroup
	closeDone.Add(1)
	go func() {
		defer closeDone.Done()
		select {
		case <-ctx.Done():
		case <-serveDone:
			return
		}
		select {
		case <-time.After(drain):
		case <-serveDone:
			return
		}
		graceCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), grace)
		defer cancel()
		if err := server.Shutdown(graceCtx); err != nil {
			closeErr = errors.Join(err, server.Close())
		}
	}()
	err := server.Serve(listener)
	close(serveDone)
	closeDone.Wait()
	if errors.Is(err, http.ErrServerClosed) {
		return closeErr
	}
	return err
}

func run(ctx context.Context, cfg proxyConfig) (runErr error) {
	if !validSocket(cfg.socket) {
		return errors.New("SPIFFE_ENDPOINT_SOCKET must be a valid unix socket URI")
	}
	listenAddr := cfg.listenAddr
	if listenAddr == "" {
		listenAddr = defaultListenAddress
	}
	listenAddr, err := parseListenAddress(listenAddr)
	if err != nil {
		return err
	}
	initCtx, cancel := context.WithTimeout(ctx, defaultConnectTimeout)
	defer cancel()
	client, err := openWorkloadClient(initCtx, cfg.socket)
	if err != nil {
		return err
	}
	defer func() {
		runErr = errors.Join(runErr, client.Close())
	}()
	source := watchIdentity(ctx, client)
	defer source.close()
	// Every request reads the source itself. Exiting here would make the Pod
	// unready, static pages included, until SPIRE has registered it.
	if _, _, _, err := snapshot(initCtx, cfg, source.fetch); err != nil {
		slog.Warn("no usable workload identity yet; backend requests fail until there is one", "error", err)
	}
	cancel()
	network := "tcp4"
	if strings.HasPrefix(listenAddr, "[") {
		network = "tcp"
	}
	listener, err := (&net.ListenConfig{}).Listen(ctx, network, listenAddr)
	if err != nil {
		return err
	}
	return serve(ctx, listener, newProxy(cfg, source.fetch), cfg.drain, shutdownGrace)
}

func probe(ctx context.Context, endpoint string) (probeErr error) {
	transport := &http.Transport{Proxy: nil}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport,
		Timeout:   defaultProbeTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	response, err := client.Do(request)
	if err != nil || response == nil {
		return cmp.Or(err, errNoResponse)
	}
	defer func() {
		probeErr = errors.Join(probeErr, response.Body.Close())
	}()
	if response.StatusCode != http.StatusOK {
		return errors.New("probe returned unexpected status")
	}
	return nil
}

func execute(ctx context.Context, args []string, getenv func(string) string) error {
	if len(args) == 1 && args[0] == "live" {
		listenAddr, err := listenAddress(getenv)
		if err != nil {
			return err
		}
		return probe(ctx, "http://"+listenAddr+livePath)
	}
	if len(args) != 0 {
		return errors.New("usage: ssr-proxy [live]")
	}
	cfg, err := readConfig(getenv)
	if err != nil {
		return err
	}
	return run(ctx, cfg)
}

func main() {
	slog.SetDefault(logging.NewJSONLogger(os.Stderr, nil))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	err := execute(ctx, os.Args[1:], os.Getenv)
	stop()
	if err != nil {
		slog.Error("ssr-proxy exited with error", "error", err.Error())
		exitProcess(1)
	}
}
