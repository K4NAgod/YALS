package agent

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

// installFakeMTR puts an "mtr" on PATH that prints a complete raw trace for
// `hops` hops in one burst and exits immediately: the worst case for a reader
// racing the process exit.
func installFakeMTR(t *testing.T, hops int) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake")
	}
	dir := t.TempDir()
	var sb strings.Builder
	sb.WriteString("#!/bin/sh\ncat <<'EOF'\n")
	for i := 0; i < hops; i++ {
		fmt.Fprintf(&sb, "x %d 1\nh %d 10.0.%d.%d\np %d %d 1\n", i, i, i/250, i%250, i, 1000+i)
	}
	sb.WriteString("EOF\n")
	if err := os.WriteFile(filepath.Join(dir, "mtr"), []byte(sb.String()), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// The final (isComplete) result must always include every hop the process
// printed, and nothing may be reported after it.
func TestMTRFinalOutputIsComplete(t *testing.T) {
	const hops = 400
	installFakeMTR(t, hops)
	lastIP := fmt.Sprintf("10.0.%d.%d", (hops-1)/250, (hops-1)%250)
	p := &MTRPlugin{}

	for run := 0; run < 50; run++ {
		var mu sync.Mutex
		var final string
		completes, afterComplete := 0, 0
		err := p.ExecuteStreamingWithID("127.0.0.1", fmt.Sprintf("t%d", run), func(out string, isError, isComplete bool) {
			mu.Lock()
			defer mu.Unlock()
			if completes > 0 {
				afterComplete++
			}
			if isComplete {
				completes++
				final = out
			}
		})
		if err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		mu.Lock()
		if completes != 1 || afterComplete != 0 {
			t.Fatalf("run %d: %d completions, %d callbacks after completion", run, completes, afterComplete)
		}
		if !strings.Contains(final, lastIP) {
			t.Fatalf("run %d: final output is missing the last hop %s (truncated)", run, lastIP)
		}
		mu.Unlock()
	}
}
