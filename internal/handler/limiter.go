package handler

import (
	"sync"
	"time"

	"YALS/internal/config"
)

// RateLimiter is a per-key (client IP) sliding-window limiter for command
// execution. Idle keys are dropped by Prune so the map cannot grow without bound
// under traffic from many distinct addresses.
type RateLimiter struct {
	enabled     bool
	maxCommands int
	timeWindow  time.Duration
	sessions    map[string]*SessionRateLimit
	mu          sync.Mutex
}

// SessionRateLimit tracks command execution timestamps (oldest first) for a key.
type SessionRateLimit struct {
	timestamps []time.Time
}

// NewRateLimiter creates a limiter from runtime settings.
func NewRateLimiter(settings config.RuntimeSettings) *RateLimiter {
	config.NormalizeRuntimeSettings(&settings)
	return &RateLimiter{
		enabled:     settings.RateLimit.Enabled,
		maxCommands: settings.RateLimit.MaxCommands,
		timeWindow:  time.Duration(settings.RateLimit.TimeWindow) * time.Second,
		sessions:    make(map[string]*SessionRateLimit),
	}
}

// Update applies hot runtime settings to the limiter.
func (rl *RateLimiter) Update(settings config.RuntimeSettings) {
	config.NormalizeRuntimeSettings(&settings)
	rl.mu.Lock()
	defer rl.mu.Unlock()
	rl.enabled = settings.RateLimit.Enabled
	rl.maxCommands = settings.RateLimit.MaxCommands
	rl.timeWindow = time.Duration(settings.RateLimit.TimeWindow) * time.Second
}

// expire drops timestamps that have left the window. Caller holds rl.mu.
func (rl *RateLimiter) expire(s *SessionRateLimit, now time.Time) {
	i := 0
	for i < len(s.timestamps) && now.Sub(s.timestamps[i]) >= rl.timeWindow {
		i++
	}
	if i > 0 {
		s.timestamps = append(s.timestamps[:0], s.timestamps[i:]...)
	}
}

// allow records an execution for key and reports whether it is permitted. When
// it is not, it also returns how long until the oldest execution leaves the
// window (the earliest moment a retry can succeed).
func (rl *RateLimiter) allow(key string) (bool, time.Duration) {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	if !rl.enabled {
		return true, 0
	}

	now := time.Now()
	s, ok := rl.sessions[key]
	if !ok {
		s = &SessionRateLimit{}
		rl.sessions[key] = s
	}
	rl.expire(s, now)

	if len(s.timestamps) >= rl.maxCommands {
		wait := rl.timeWindow - now.Sub(s.timestamps[0])
		if wait < 0 {
			wait = 0
		}
		return false, wait
	}

	s.timestamps = append(s.timestamps, now)
	return true, 0
}

// checkRateLimit reports whether key may execute another command now.
func (rl *RateLimiter) checkRateLimit(key string) bool {
	ok, _ := rl.allow(key)
	return ok
}

// Prune removes keys whose executions have all left the window.
func (rl *RateLimiter) Prune() {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	now := time.Now()
	for key, s := range rl.sessions {
		rl.expire(s, now)
		if len(s.timestamps) == 0 {
			delete(rl.sessions, key)
		}
	}
}
