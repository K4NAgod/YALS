package handler

import (
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Request body limits. Every JSON endpoint reads through http.MaxBytesReader so
// a client cannot make the server buffer an arbitrarily large body.
const (
	maxSmallBodyBytes   = 16 << 10 // exec / stop / login
	maxControlBodyBytes = 1 << 20  // control-plane payloads (agents, targets)
)

// limitBody caps the request body at n bytes.
func limitBody(w http.ResponseWriter, r *http.Request, n int64) {
	r.Body = http.MaxBytesReader(w, r.Body, n)
}

// passwordsEqual compares two secrets in constant time. Both sides are hashed
// first so the comparison does not leak the configured password's length.
func passwordsEqual(given, want string) bool {
	a := sha256.Sum256([]byte(given))
	b := sha256.Sum256([]byte(want))
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}

// ---- Control-panel login throttling ----

const (
	loginMaxFailures = 5
	loginFailWindow  = 15 * time.Minute
	loginLockout     = 15 * time.Minute
)

type loginRecord struct {
	failures    int
	firstFail   time.Time
	lockedUntil time.Time
}

// loginLimiter throttles control-panel password guessing per client IP: after
// loginMaxFailures failed attempts within loginFailWindow, that IP is locked out
// for loginLockout. A successful login clears the record.
type loginLimiter struct {
	mu      sync.Mutex
	records map[string]*loginRecord
}

func newLoginLimiter() *loginLimiter {
	return &loginLimiter{records: make(map[string]*loginRecord)}
}

// blocked reports whether ip is currently locked out and for how long.
func (l *loginLimiter) blocked(ip string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rec, ok := l.records[ip]
	if !ok {
		return false, 0
	}
	if wait := time.Until(rec.lockedUntil); wait > 0 {
		return true, wait
	}
	return false, 0
}

// fail records a failed attempt for ip.
func (l *loginLimiter) fail(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	rec, ok := l.records[ip]
	if !ok || now.Sub(rec.firstFail) > loginFailWindow {
		rec = &loginRecord{firstFail: now}
		l.records[ip] = rec
	}
	rec.failures++
	if rec.failures >= loginMaxFailures {
		rec.lockedUntil = now.Add(loginLockout)
		rec.failures = 0
		rec.firstFail = now
	}
}

// success clears ip's failure history.
func (l *loginLimiter) success(ip string) {
	l.mu.Lock()
	delete(l.records, ip)
	l.mu.Unlock()
}

// prune drops records that are neither locked nor inside the failure window.
func (l *loginLimiter) prune() {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	for ip, rec := range l.records {
		if now.After(rec.lockedUntil) && now.Sub(rec.firstFail) > loginFailWindow {
			delete(l.records, ip)
		}
	}
}

// ---- Response security headers ----

// contentSecurityPolicy allows only same-origin scripts and connections. Inline
// styles are permitted because React components set style attributes; images may
// come from https URLs because the logo/favicon are operator-configurable.
const contentSecurityPolicy = "default-src 'self'; " +
	"script-src 'self'; " +
	"style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: https:; " +
	"font-src 'self' data:; " +
	"connect-src 'self'; " +
	"object-src 'none'; " +
	"base-uri 'self'; " +
	"form-action 'self'; " +
	"frame-ancestors 'none'"

// SecurityHeaders wraps the web (non-gRPC) handler and sets defensive headers
// on every response.
func SecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			h.Set("Content-Security-Policy", contentSecurityPolicy)
		}
		next.ServeHTTP(w, r)
	})
}

// ---- Periodic cleanup ----

const janitorInterval = time.Minute

// runJanitor periodically drops expired control sessions, idle rate-limiter keys
// and stale login-throttle records, all of which would otherwise grow without
// bound over the life of the process.
func (h *Handler) runJanitor() {
	ticker := time.NewTicker(janitorInterval)
	defer ticker.Stop()
	for range ticker.C {
		now := time.Now()
		h.controlSessions.Range(func(key, value any) bool {
			if expiresAt, ok := value.(time.Time); !ok || now.After(expiresAt) {
				h.controlSessions.Delete(key)
			}
			return true
		})
		h.rateLimiter.Prune()
		h.loginLimiter.prune()
	}
}
