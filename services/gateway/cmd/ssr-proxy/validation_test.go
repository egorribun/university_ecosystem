package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"testing"
	"time"

	"github.com/spiffe/go-spiffe/v2/bundle/x509bundle"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
	"github.com/spiffe/go-spiffe/v2/workloadapi"
	"github.com/stretchr/testify/require"
)

type stubSVIDSource struct {
	svid *x509svid.SVID
	err  error
}

func (s stubSVIDSource) GetX509SVID() (*x509svid.SVID, error) {
	return s.svid, s.err
}

func TestProxyIdentityAndCertificateFailures(t *testing.T) {
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	valid := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	wrongID := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/other", now.Add(-time.Hour), now.Add(time.Hour))
	notYetValid := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(time.Hour), now.Add(2*time.Hour))
	expired := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-2*time.Hour), now.Add(-time.Hour))
	earlyEnd := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(15*time.Minute))
	lateEnd := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(45*time.Minute))

	t.Run("checkedIdentity returns matching valid SVID", func(t *testing.T) {
		got, err := checkedIdentity{source: stubSVIDSource{svid: valid}, id: valid.ID}.GetX509SVID()
		require.NoError(t, err)
		require.Same(t, valid, got)
	})

	identityCases := []struct {
		name   string
		source x509svid.Source
	}{
		{
			name:   "failing source",
			source: stubSVIDSource{err: errors.New("source boom")},
		},
		{
			name:   "nil SVID",
			source: stubSVIDSource{svid: nil},
		},
		{
			name:   "empty SVID",
			source: stubSVIDSource{svid: &x509svid.SVID{}},
		},
		{
			name: "wrong ID SVID",
			source: stubSVIDSource{
				svid: wrongID,
			},
		},
		{
			name: "missing cert SVID",
			source: stubSVIDSource{
				svid: &x509svid.SVID{
					ID:         valid.ID,
					PrivateKey: valid.PrivateKey,
				},
			},
		},
		{
			name: "nil cert element SVID",
			source: stubSVIDSource{
				svid: &x509svid.SVID{
					ID:           valid.ID,
					Certificates: []*x509.Certificate{nil},
					PrivateKey:   valid.PrivateKey,
				},
			},
		},
		{
			name:   "not-yet-valid cert SVID",
			source: stubSVIDSource{svid: notYetValid},
		},
		{
			name:   "expired cert SVID",
			source: stubSVIDSource{svid: expired},
		},
	}

	for _, tc := range identityCases {
		t.Run("checkedIdentity "+tc.name, func(t *testing.T) {
			_, err := checkedIdentity{source: tc.source, id: valid.ID}.GetX509SVID()
			require.Error(t, err)
			require.NotContains(t, err.Error(), "not implemented")
		})
	}

	deadlineCases := []struct {
		name  string
		certs []*x509.Certificate
	}{
		{name: "nil slice", certs: nil},
		{name: "empty slice", certs: []*x509.Certificate{}},
		{name: "nil cert", certs: []*x509.Certificate{lateEnd.Certificates[0], nil}},
		{name: "not-yet-valid cert", certs: notYetValid.Certificates},
		{name: "expired cert", certs: expired.Certificates},
	}

	for _, tc := range deadlineCases {
		t.Run("certificateDeadline "+tc.name, func(t *testing.T) {
			_, err := certificateDeadline(tc.certs)
			require.Error(t, err)
			require.NotContains(t, err.Error(), "not implemented")
		})
	}

	t.Run("certificateDeadline selects earliest expiry", func(t *testing.T) {
		expected := earlyEnd.Certificates[0].NotAfter

		first, err := certificateDeadline([]*x509.Certificate{lateEnd.Certificates[0], earlyEnd.Certificates[0]})
		require.NoError(t, err)
		require.Equal(t, expected, first)

		second, err := certificateDeadline([]*x509.Certificate{earlyEnd.Certificates[0], lateEnd.Certificates[0]})
		require.NoError(t, err)
		require.Equal(t, expected, second)
	})
}

func TestProxySnapshotRejectsUnavailableOrInvalidMaterial(t *testing.T) {
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	expiredCA := tlsFixtureCA(t, "university.ecosystem", now.Add(-2*time.Hour), now.Add(-time.Hour))
	foreignCA := tlsFixtureCA(t, "other.example", now.Add(-time.Hour), now.Add(time.Hour))
	self := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	emptyBundle := x509bundle.New(ca.td)
	cfg := testProxyConfig(t, "https://backend:8000", defaultListenAddress)

	t.Run("valid snapshot succeeds", func(t *testing.T) {
		validCtx := tlsFixtureContext(self, ca.bundle())
		svid, bundle, deadline, err := snapshot(t.Context(), cfg, func(context.Context) (*workloadapi.X509Context, error) {
			return validCtx, nil
		})
		require.NoError(t, err)
		require.Same(t, self, svid)
		require.NotNil(t, bundle)
		require.True(t, deadline.After(now))
	})

	cases := []struct {
		name  string
		fetch fetchContext
	}{
		{
			name: "nil context",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return nil, nil
			},
		},
		{
			name: "empty context",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return &workloadapi.X509Context{}, nil
			},
		},
		{
			name: "missing bundle",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return &workloadapi.X509Context{SVIDs: []*x509svid.SVID{self}}, nil
			},
		},
		{
			name: "nil SVID",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return &workloadapi.X509Context{
					SVIDs:   []*x509svid.SVID{nil},
					Bundles: x509bundle.NewSet(ca.bundle()),
				}, nil
			},
		},
		{
			name: "empty bundle set",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return tlsFixtureContext(self), nil
			},
		},
		{
			name: "empty trust domain bundle",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return tlsFixtureContext(self, emptyBundle), nil
			},
		},
		{
			name: "expired CA root",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return tlsFixtureContext(self, expiredCA.bundle()), nil
			},
		},
		{
			name: "untrusted foreign CA",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return tlsFixtureContext(self, foreignCA.bundle()), nil
			},
		},
		{
			name: "fetch error",
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return nil, errors.New("workload fetch failed")
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, _, err := snapshot(t.Context(), cfg, tc.fetch)
			require.Error(t, err)
			require.NotContains(t, err.Error(), "not implemented")
		})
	}
}

func TestProxyPeerDeadlineCoversHandshakeWait(t *testing.T) {
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))

	t.Run("empty peer certs returns error", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		verify, stop := peerDeadline(ctx, cancel, now.Add(time.Minute))
		defer stop()

		err := verify(tls.ConnectionState{})
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
	})

	t.Run("near-expiry peer cert cancels context within 1s", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		verify, stop := peerDeadline(ctx, cancel, time.Now().Add(time.Minute))
		defer stop()

		require.NoError(t, verify(tls.ConnectionState{PeerCertificates: []*x509.Certificate{{
			NotBefore: time.Now().Add(-time.Hour),
			NotAfter:  time.Now().Add(50 * time.Millisecond),
		}}}))

		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
			t.Fatal("expected peer deadline to cancel context within 1s")
		}
	})

	t.Run("late verify call after cancel returns error", func(t *testing.T) {
		valid := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/backend", now.Add(-time.Minute), now.Add(time.Hour))
		ctx, cancel := context.WithCancel(t.Context())

		verify, stop := peerDeadline(ctx, cancel, now.Add(time.Minute))
		defer stop()

		cancel()

		err := verify(tls.ConnectionState{PeerCertificates: valid.Certificates})
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
	})
}
