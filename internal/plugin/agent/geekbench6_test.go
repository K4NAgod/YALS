package agent

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// After stop returns, the spinner must never call back again: a late frame
// would overwrite the final result shown to the user.
func TestSpinnerStopIsFinal(t *testing.T) {
	p := &GeekBench6Plugin{}
	for run := 0; run < 20; run++ {
		var stopped atomic.Bool
		var late atomic.Int32
		var mu sync.Mutex
		stop := p.startSpinner(func(string, bool, bool) {
			mu.Lock()
			defer mu.Unlock()
			if stopped.Load() {
				late.Add(1)
			}
		}, nil)
		time.Sleep(time.Duration(190+run) * time.Millisecond) // land near a tick
		stop()
		stopped.Store(true)
		stop() // idempotent
		time.Sleep(250 * time.Millisecond)
		if n := late.Load(); n != 0 {
			t.Fatalf("run %d: %d frames after stop", run, n)
		}
	}
}
