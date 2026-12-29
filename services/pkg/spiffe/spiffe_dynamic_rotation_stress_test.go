package spiffe

import (
	"context"
	"crypto/tls"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestGoSPIFFE_DynamicSVIDRotationUnderConcurrency tests Go mTLS connection stability when SVID certificates are updated during active handshakes.
func TestGoSPIFFE_DynamicSVIDRotationUnderConcurrency(t *testing.T) {
	const (
		serverID       = "spiffe://university.ecosystem/ns/default/sa/server"
		clientID       = "spiffe://university.ecosystem/ns/default/sa/client"
		unauthorizedID = "spiffe://university.ecosystem/ns/default/sa/unauthorized"
	)

	ca := newTestSPIFFECA(t, "university.ecosystem")
	serverSVID1, err := ca.issueSVID(serverID)
	if err != nil {
		t.Fatalf("failed to issue initial server SVID: %v", err)
	}
	clientSVID1, err := ca.issueSVID(clientID)
	if err != nil {
		t.Fatalf("failed to issue initial client SVID: %v", err)
	}

	serverSource := newFakeX509Source(serverSVID1, ca.bundle)
	clientSource := newFakeX509Source(clientSVID1, ca.bundle)

	serverClient := &Client{source: serverSource, trustDomain: ca.trustDomain}
	clientClient := &Client{source: clientSource, trustDomain: ca.trustDomain}

	serverTLSConfig, err := serverClient.ServerTLSConfig(clientID)
	if err != nil {
		t.Fatalf("ServerTLSConfig failed: %v", err)
	}
	serverTLSConfig.MinVersion = tls.VersionTLS13

	clientTLSConfig, err := clientClient.ClientTLSConfig(serverID)
	if err != nil {
		t.Fatalf("ClientTLSConfig failed: %v", err)
	}
	clientTLSConfig.MinVersion = tls.VersionTLS13

	listener, err := tls.Listen("tcp", "127.0.0.1:0", serverTLSConfig)
	if err != nil {
		t.Fatalf("failed to listen: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())

	var acceptWG sync.WaitGroup
	var connWG sync.WaitGroup
	acceptWG.Add(1)
	go func() {
		defer acceptWG.Done()
		for {
			conn, acceptErr := listener.Accept()
			if acceptErr != nil {
				select {
				case <-ctx.Done():
					return
				default:
					continue
				}
			}
			connWG.Add(1)
			go func(c net.Conn) {
				defer connWG.Done()
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(2 * time.Second))
				buf := make([]byte, 64)
				n, readErr := c.Read(buf)
				if readErr == nil && n > 0 {
					_, _ = c.Write([]byte("ACK:" + string(buf[:n])))
				}
			}(conn)
		}
	}()

	var rotationCount atomic.Int64
	var rotationErr atomic.Pointer[error]
	firstRotated := make(chan struct{})
	var firstRotateOnce sync.Once
	rotateNow := make(chan struct{}, 16)
	stopRotator := make(chan struct{})
	rotatorDone := make(chan struct{})
	var rotatorWG sync.WaitGroup
	rotatorWG.Add(1)
	go func() {
		defer rotatorWG.Done()
		defer close(rotatorDone)
		rotate := func() bool {
			newServerSVID, err1 := ca.issueSVID(serverID)
			if err1 != nil {
				rotationErr.CompareAndSwap(nil, &err1)
				return false
			}
			newClientSVID, err2 := ca.issueSVID(clientID)
			if err2 != nil {
				rotationErr.CompareAndSwap(nil, &err2)
				return false
			}
			serverSource.svid.Store(newServerSVID)
			clientSource.svid.Store(newClientSVID)
			rotationCount.Add(1)
			firstRotateOnce.Do(func() { close(firstRotated) })
			return true
		}

		for {
			select {
			case <-stopRotator:
				return
			case <-rotateNow:
				if !rotate() {
					return
				}
			}
		}
	}()

	// Trigger an immediate rotation while concurrent handshakes are in flight.
	rotateNow <- struct{}{}

	var wg sync.WaitGroup
	var successes int64
	var failures int64

	numClients := 100
	requestsPerClient := 5

	wg.Add(numClients)

	for i := 0; i < numClients; i++ {
		go func(clientIdx int) {
			defer wg.Done()
			for req := 0; req < requestsPerClient; req++ {
				if clientIdx%10 == 0 && req == 1 {
					select {
					case rotateNow <- struct{}{}:
					default:
					}
				}
				conn, dialErr := tls.Dial("tcp", listener.Addr().String(), clientTLSConfig)
				if dialErr != nil {
					atomic.AddInt64(&failures, 1)
					continue
				}

				_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
				msg := "STRESS_PING"
				_, writeErr := conn.Write([]byte(msg))
				if writeErr != nil {
					_ = conn.Close()
					atomic.AddInt64(&failures, 1)
					continue
				}

				buf := make([]byte, 64)
				n, readErr := conn.Read(buf)
				_ = conn.Close()

				if readErr == nil && string(buf[:n]) == "ACK:"+msg {
					atomic.AddInt64(&successes, 1)
				} else {
					atomic.AddInt64(&failures, 1)
				}
			}
		}(i)
	}

	select {
	case <-firstRotated:
	case <-rotatorDone:
		if errPtr := rotationErr.Load(); errPtr != nil {
			t.Fatalf("SVID rotation failed: %v", *errPtr)
		}
		t.Fatal("rotator exited before completing any rotation")
	}

	wg.Wait()
	close(stopRotator)
	rotatorWG.Wait()
	cancel()
	_ = listener.Close()
	acceptWG.Wait()
	connWG.Wait()

	if errPtr := rotationErr.Load(); errPtr != nil {
		t.Fatalf("SVID rotation failed: %v", *errPtr)
	}
	rotations := rotationCount.Load()
	gotSuccesses := atomic.LoadInt64(&successes)
	gotFailures := atomic.LoadInt64(&failures)
	t.Logf("Go SPIFFE Dynamic SVID Stress Results: Rotations=%d, Successes=%d, Failures=%d",
		rotations, gotSuccesses, gotFailures)

	if rotations < 1 {
		t.Fatalf("expected at least 1 SVID rotation, got %d", rotations)
	}
	if serverSource.svid.Load().Certificates[0].SerialNumber.Cmp(serverSVID1.Certificates[0].SerialNumber) == 0 {
		t.Fatal("expected server SVID serial number to change after rotation")
	}
	if clientSource.svid.Load().Certificates[0].SerialNumber.Cmp(clientSVID1.Certificates[0].SerialNumber) == 0 {
		t.Fatal("expected client SVID serial number to change after rotation")
	}

	expectedTotal := int64(numClients * requestsPerClient)
	if gotSuccesses != expectedTotal {
		t.Errorf("Expected %d total successful handshakes, got %d (failures: %d)", expectedTotal, gotSuccesses, gotFailures)
	}

	unauthorizedSVID, err := ca.issueSVID(unauthorizedID)
	if err != nil {
		t.Fatalf("failed to issue unauthorized SVID: %v", err)
	}
	unauthorizedClient := &Client{source: newFakeX509Source(unauthorizedSVID, ca.bundle), trustDomain: ca.trustDomain}
	unauthorizedTLSConfig, err := unauthorizedClient.ClientTLSConfig(serverID)
	if err != nil {
		t.Fatalf("ClientTLSConfig for unauthorized client failed: %v", err)
	}
	unauthorizedTLSConfig.MinVersion = tls.VersionTLS13
	assertUnauthorizedClientRejected(t, serverTLSConfig, unauthorizedTLSConfig)
}
