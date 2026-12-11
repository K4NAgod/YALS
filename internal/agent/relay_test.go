package agent

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"YALS/internal/config"
	"YALS/internal/proto"

	"google.golang.org/grpc"
)

// fakeStream records what the server sends to the agent.
type fakeStream struct {
	grpc.ServerStream
	mu   sync.Mutex
	sent []*proto.CommandMessage
}

func (f *fakeStream) Send(m *proto.CommandMessage) error {
	f.mu.Lock()
	f.sent = append(f.sent, m)
	f.mu.Unlock()
	return nil
}

func (f *fakeStream) Recv() (*proto.CommandMessage, error) { select {} }

func (f *fakeStream) types() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, len(f.sent))
	for i, m := range f.sent {
		out[i] = m.Type
	}
	return out
}

func newTestManager(t *testing.T) (*Manager, *Agent, *fakeStream) {
	t.Helper()
	m := NewManager()
	m.RegisterAgent(AgentRegistration{
		UUID:     "u1",
		Name:     "node1",
		Commands: []config.CommandInfo{{Name: "ping", Template: "ping -c 4"}},
	}, nil)
	stream := &fakeStream{}
	a, err := m.RegisterAgentStream("u1", stream)
	if err != nil {
		t.Fatal(err)
	}
	return m, a, stream
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met in time")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestRunCommandCompletes(t *testing.T) {
	m, _, stream := newTestManager(t)
	var mu sync.Mutex
	var got []OutputEvent
	done := make(chan error, 1)
	go func() {
		_, err := m.RunCommand(context.Background(), RunRequest{AgentName: "node1", CommandName: "ping", Target: "1.1.1.1", CommandID: "c1"}, nil, func(ev OutputEvent) {
			mu.Lock()
			got = append(got, ev)
			mu.Unlock()
		})
		done <- err
	}()
	waitFor(t, func() bool { return len(stream.types()) == 1 })

	m.handleCommandOutputProto(&proto.CommandMessage{CommandID: "c1", Output: "line1"})
	m.handleCommandOutputProto(&proto.CommandMessage{CommandID: "c1", Output: "line1\nline2"})
	m.handleCommandOutputProto(&proto.CommandMessage{CommandID: "c1", IsComplete: true})

	if err := <-done; err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(got) == 0 || got[len(got)-1].Snapshot != "line1\nline2" {
		t.Fatalf("final snapshot not delivered: %+v", got)
	}
	// Late output for a finished command must be ignored, not panic.
	m.handleCommandOutputProto(&proto.CommandMessage{CommandID: "c1", Output: "late"})
}

func TestRunCommandStop(t *testing.T) {
	m, _, stream := newTestManager(t)
	stop := make(chan struct{})
	done := make(chan bool, 1)
	go func() {
		stopped, _ := m.RunCommand(context.Background(), RunRequest{AgentName: "node1", CommandName: "ping", CommandID: "c2"}, stop, func(OutputEvent) {})
		done <- stopped
	}()
	waitFor(t, func() bool { return len(stream.types()) == 1 })
	close(stop)
	if !<-done {
		t.Fatal("expected stopped=true")
	}
	if ts := stream.types(); ts[len(ts)-1] != "stop_command" {
		t.Fatalf("agent was not told to stop: %v", ts)
	}
}

func TestRunCommandClientGone(t *testing.T) {
	m, _, stream := newTestManager(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := m.RunCommand(ctx, RunRequest{AgentName: "node1", CommandName: "ping", CommandID: "c3"}, nil, func(OutputEvent) {})
		done <- err
	}()
	waitFor(t, func() bool { return len(stream.types()) == 1 })
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if ts := stream.types(); ts[len(ts)-1] != "stop_command" {
		t.Fatalf("agent was not told to stop: %v", ts)
	}
}

func TestRunCommandAgentDisconnect(t *testing.T) {
	m, a, stream := newTestManager(t)
	done := make(chan error, 1)
	go func() {
		_, err := m.RunCommand(context.Background(), RunRequest{AgentName: "node1", CommandName: "ping", CommandID: "c4"}, nil, func(OutputEvent) {})
		done <- err
	}()
	waitFor(t, func() bool { return len(stream.types()) == 1 })
	m.UnregisterAgentStream(a, stream)
	select {
	case err := <-done:
		if !errors.Is(err, ErrAgentDisconnected) {
			t.Fatalf("expected ErrAgentDisconnected, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RunCommand hung after the agent disconnected")
	}
}

func TestRunCommandDuplicateID(t *testing.T) {
	m, _, stream := newTestManager(t)
	stop := make(chan struct{})
	go func() {
		_, _ = m.RunCommand(context.Background(), RunRequest{AgentName: "node1", CommandName: "ping", CommandID: "dup"}, stop, func(OutputEvent) {})
	}()
	waitFor(t, func() bool { return len(stream.types()) == 1 })
	_, err := m.RunCommand(context.Background(), RunRequest{AgentName: "node1", CommandName: "ping", CommandID: "dup"}, nil, func(OutputEvent) {})
	if err == nil || !strings.Contains(err.Error(), "already running") {
		t.Fatalf("expected duplicate rejection, got %v", err)
	}
	close(stop)
}

func TestSinkNeverBlocks(t *testing.T) {
	s := newCommandSink()
	finished := make(chan struct{})
	go func() {
		for i := 0; i < 10000; i++ {
			s.push(&proto.CommandMessage{Output: strings.Repeat("x", i%50+1)})
		}
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(2 * time.Second):
		t.Fatal("push blocked without a consumer")
	}
}

func TestOutputBuffer(t *testing.T) {
	overflowed := false
	b := &outputBuffer{limit: 32, overflow: func() { overflowed = true }}
	_, _ = b.Write([]byte("hello\r\nwor"))
	if out, _ := b.snapshot(); out != "hello\nwor" {
		t.Fatalf("snapshot = %q", out)
	}
	_, _ = b.Write([]byte("ld\n"))
	if out, _ := b.snapshot(); out != "hello\nworld" {
		t.Fatalf("snapshot = %q", out)
	}
	n, err := b.Write([]byte(strings.Repeat("y", 100)))
	if n != 100 || err != nil {
		t.Fatalf("Write must report the full length, got %d %v", n, err)
	}
	if !overflowed || !b.isTruncated() {
		t.Fatal("expected overflow")
	}
}
