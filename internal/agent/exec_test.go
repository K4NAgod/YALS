//go:build !windows

package agent

import (
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"testing"

	"YALS/internal/proto"

	"google.golang.org/grpc"
)

// fakeClientStream records what the agent sends to the server.
type fakeClientStream struct {
	grpc.ClientStream
	mu   sync.Mutex
	sent []*proto.CommandMessage
}

func (f *fakeClientStream) Send(m *proto.CommandMessage) error {
	f.mu.Lock()
	f.sent = append(f.sent, m)
	f.mu.Unlock()
	return nil
}

func (f *fakeClientStream) Recv() (*proto.CommandMessage, error) { select {} }

// A command that writes a burst of output (including a last line without a
// newline, on both stdout and stderr) and exits at once must have all of it in
// the final message: the last snapshot the agent sends is what the user sees.
func TestShellCommandFinalOutputIsComplete(t *testing.T) {
	const lines = 5000
	script := fmt.Sprintf(`i=1; while [ $i -le %d ]; do echo "line $i"; i=$((i+1)); done; echo "to stderr" >&2; printf "tail-no-newline"`, lines)
	for run := 0; run < 100; run++ {
		c := &Client{}
		stream := &fakeClientStream{}
		cmd := exec.Command("sh", "-c", script)
		if err := c.runCommandWithStreamingGRPC(stream, "cmd", cmd, &ActiveCommand{}); err != nil {
			t.Fatal(err)
		}
		stream.mu.Lock()
		if len(stream.sent) == 0 {
			t.Fatalf("run %d: nothing sent", run)
		}
		final := stream.sent[len(stream.sent)-1].Output
		stream.mu.Unlock()
		for _, want := range []string{"line 1\n", fmt.Sprintf("line %d\n", lines), "to stderr\n"} {
			if !strings.Contains(final, want) {
				t.Fatalf("run %d: final output missing %q", run, want)
			}
		}
		if !strings.HasSuffix(final, "tail-no-newline") {
			t.Fatalf("run %d: final output truncated: ...%q", run, final[max(0, len(final)-40):])
		}
	}
}
