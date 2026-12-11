package handler

import (
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"YALS/internal/agent"
	"YALS/internal/config"
)

func TestRateLimiter(t *testing.T) {
	s := config.RuntimeSettings{}
	s.RateLimit.Enabled = true
	s.RateLimit.MaxCommands = 2
	s.RateLimit.TimeWindow = 60
	rl := NewRateLimiter(s)

	if !rl.checkRateLimit("a") || !rl.checkRateLimit("a") {
		t.Fatal("first two must pass")
	}
	ok, wait := rl.allow("a")
	if ok || wait <= 0 || wait > time.Minute {
		t.Fatalf("third must be limited with a wait, got ok=%v wait=%v", ok, wait)
	}
	if !rl.checkRateLimit("b") {
		t.Fatal("keys are independent")
	}

	rl.timeWindow = time.Nanosecond
	time.Sleep(time.Millisecond)
	rl.Prune()
	if len(rl.sessions) != 0 {
		t.Fatalf("prune left %d keys", len(rl.sessions))
	}
}

func TestLoginLimiter(t *testing.T) {
	l := newLoginLimiter()
	for i := 0; i < loginMaxFailures; i++ {
		if blocked, _ := l.blocked("ip"); blocked {
			t.Fatalf("blocked too early at attempt %d", i)
		}
		l.fail("ip")
	}
	if blocked, _ := l.blocked("ip"); !blocked {
		t.Fatal("expected lockout")
	}
	if blocked, _ := l.blocked("other"); blocked {
		t.Fatal("lockout must be per IP")
	}
}

func TestOutputRelayDeltas(t *testing.T) {
	rec := httptest.NewRecorder()
	relay := &outputRelay{sse: &sseWriter{w: rec, flusher: rec}}
	relay.handle(agent.OutputEvent{Snapshot: "a", HasSnapshot: true})
	relay.handle(agent.OutputEvent{Snapshot: "a\nb", HasSnapshot: true})
	relay.handle(agent.OutputEvent{Snapshot: "a\nb", HasSnapshot: true}) // unchanged: nothing sent
	relay.handle(agent.OutputEvent{Snapshot: "x", HasSnapshot: true})
	relay.handle(agent.OutputEvent{Error: "boom"})

	var got []map[string]any
	for _, line := range strings.Split(rec.Body.String(), "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line[6:]), &m); err != nil {
			t.Fatal(err)
		}
		got = append(got, m)
	}
	want := []map[string]any{
		{"type": "output", "output": "a"},
		{"type": "append", "output": "\nb"},
		{"type": "output", "output": "x"},
		{"type": "error", "error": "boom"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("relay sequence\n got: %v\nwant: %v", got, want)
	}
}

func TestPasswordsEqual(t *testing.T) {
	if !passwordsEqual("secret", "secret") || passwordsEqual("secret", "Secret") || passwordsEqual("", "x") {
		t.Fatal("passwordsEqual is wrong")
	}
}
