// Package certs loads the server's TLS certificate from disk and picks up
// renewed files (e.g. from certbot / acme.sh) without a restart.
package certs

import (
	"crypto/tls"
	"fmt"
	"os"
	"sync"
	"time"

	"YALS/internal/logger"
)

// checkInterval bounds how often the files are stat'ed during handshakes.
const checkInterval = 30 * time.Second

// Reloader serves a certificate/key pair and reloads it when either file's
// modification time changes. A failed reload keeps the previous certificate.
type Reloader struct {
	certPath, keyPath string

	mu          sync.Mutex
	cert        *tls.Certificate
	certMod     time.Time
	keyMod      time.Time
	lastChecked time.Time
	now         func() time.Time
}

// NewReloader loads the pair once and fails if it is unreadable or invalid, so a
// misconfiguration is caught at startup rather than on the first handshake.
func NewReloader(certPath, keyPath string) (*Reloader, error) {
	r := &Reloader{certPath: certPath, keyPath: keyPath, now: time.Now}
	certMod, keyMod, err := r.modTimes()
	if err != nil {
		return nil, err
	}
	if err := r.load(certMod, keyMod); err != nil {
		return nil, err
	}
	return r, nil
}

// GetCertificate implements tls.Config.GetCertificate.
func (r *Reloader) GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if now := r.now(); now.Sub(r.lastChecked) >= checkInterval {
		r.lastChecked = now
		certMod, keyMod, err := r.modTimes()
		switch {
		case err != nil:
			logger.Warnf("TLS certificate check failed, keeping the current certificate: %v", err)
		case !certMod.Equal(r.certMod) || !keyMod.Equal(r.keyMod):
			if err := r.load(certMod, keyMod); err != nil {
				// Typically a renewal caught half-written; retried on the next check.
				logger.Warnf("TLS certificate reload failed, keeping the current certificate: %v", err)
			} else {
				logger.Infof("Reloaded TLS certificate from %s", r.certPath)
			}
		}
	}
	return r.cert, nil
}

// TLSConfig returns a server TLS configuration backed by this reloader.
func (r *Reloader) TLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion:     tls.VersionTLS12,
		GetCertificate: r.GetCertificate,
	}
}

func (r *Reloader) modTimes() (time.Time, time.Time, error) {
	ci, err := os.Stat(r.certPath)
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("certificate: %w", err)
	}
	ki, err := os.Stat(r.keyPath)
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("private key: %w", err)
	}
	return ci.ModTime(), ki.ModTime(), nil
}

// load must be called with r.mu held (or before r is shared).
func (r *Reloader) load(certMod, keyMod time.Time) error {
	pair, err := tls.LoadX509KeyPair(r.certPath, r.keyPath)
	if err != nil {
		return fmt.Errorf("load TLS certificate %s / key %s: %w", r.certPath, r.keyPath, err)
	}
	r.cert = &pair
	r.certMod, r.keyMod = certMod, keyMod
	return nil
}
