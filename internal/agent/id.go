package agent

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"YALS/internal/proto"
)

// ErrAgentDisconnected is returned by RunCommand when the agent's stream drops
// (or is replaced by a reconnect) before the command completes.
var ErrAgentDisconnected = errors.New("agent disconnected while the command was running")

// maxQueuedErrors bounds the standalone error lines buffered for one command
// between two reads by the consumer.
const maxQueuedErrors = 256

// OutputEvent is one update of a running command relayed to the HTTP layer.
//
// Agents report command output as full snapshots (each message carries all of
// the output so far), so HasSnapshot/Snapshot replace whatever was shown before.
// Error carries a standalone error line (from the agent's error path) that is
// appended rather than replacing the output.
type OutputEvent struct {
	Snapshot    string
	HasSnapshot bool
	// Failed marks a snapshot sent by an agent as the failing final output
	// (legacy agents fold the exit status into it).
	Failed bool
	Error  string
}

// commandSink collects agent output for one running command. The agent's
// receive loop only ever writes into it under a short mutex and signals with a
// non-blocking notify, so a slow HTTP client can never stall the agent stream
// (which also carries metrics, probes and other commands' output). Because
// output is snapshot-based, intermediate snapshots may be coalesced safely.
type commandSink struct {
	mu          sync.Mutex
	snapshot    string
	hasSnapshot bool
	snapFailed  bool
	errs        []string
	complete    bool

	notify chan struct{}
}

func newCommandSink() *commandSink {
	return &commandSink{notify: make(chan struct{}, 1)}
}

func (s *commandSink) push(msg *proto.CommandMessage) {
	s.mu.Lock()
	switch {
	case msg.Error != "":
		if len(s.errs) < maxQueuedErrors {
			s.errs = append(s.errs, msg.Error)
		}
	case msg.Output != "":
		s.snapshot = msg.Output
		s.hasSnapshot = true
		s.snapFailed = msg.IsError
	}
	if msg.IsComplete {
		s.complete = true
	}
	s.mu.Unlock()

	select {
	case s.notify <- struct{}{}:
	default:
	}
}

// drain returns everything received since the previous drain.
func (s *commandSink) drain() (events []OutputEvent, complete bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.hasSnapshot {
		events = append(events, OutputEvent{Snapshot: s.snapshot, HasSnapshot: true, Failed: s.snapFailed})
		s.hasSnapshot = false
	}
	for _, e := range s.errs {
		events = append(events, OutputEvent{Error: e})
	}
	s.errs = nil
	return events, s.complete
}

// RunRequest describes one command execution dispatched to an agent.
type RunRequest struct {
	AgentName   string
	CommandName string
	Target      string
	CommandID   string
	IPVersion   string
}

// RunCommand dispatches a command to an agent and relays its output to onOutput
// until it completes. It returns early when:
//   - stop is closed: the agent is told to stop the command; stopped is true;
//   - ctx is done (the HTTP client went away): the agent is told to stop;
//   - the agent's stream drops: ErrAgentDisconnected.
//
// The caller is expected to have validated the command and target already.
func (m *Manager) RunCommand(ctx context.Context, req RunRequest, stop <-chan struct{}, onOutput func(OutputEvent)) (stopped bool, err error) {
	agent := m.getAgent(req.AgentName)
	if agent == nil {
		return false, fmt.Errorf("agent not found: %s", req.AgentName)
	}
	if agent.Status() != StatusConnected {
		return false, fmt.Errorf("agent is not connected: %s", req.AgentName)
	}
	streamDone := agent.streamDoneChan()
	if streamDone == nil {
		return false, fmt.Errorf("agent stream unavailable: %s", req.AgentName)
	}

	cmdConfig, ok := agent.commandConfig(req.CommandName)
	if !ok {
		return false, fmt.Errorf("command not found: %s", req.CommandName)
	}

	if err := agent.reserveCommandSlot(req.CommandName, cmdConfig.MaximumQueue, cmdConfig.UsePlugin); err != nil {
		return false, err
	}
	defer agent.releaseCommandSlot(req.CommandName)

	sink := newCommandSink()
	if !m.registerSink(req.CommandID, sink) {
		return false, fmt.Errorf("this command is already running")
	}
	defer m.unregisterSink(req.CommandID, sink)

	ipVersion := req.IPVersion
	switch ipVersion {
	case "ipv4", "ipv6":
	default:
		ipVersion = "auto"
	}

	if err := agent.sendLocked(&proto.CommandMessage{
		Type:        "execute_command",
		CommandName: req.CommandName,
		Target:      req.Target,
		CommandID:   req.CommandID,
		IPVersion:   ipVersion,
	}); err != nil {
		return false, fmt.Errorf("failed to send command: %w", err)
	}

	sendStop := func() {
		_ = agent.sendLocked(&proto.CommandMessage{Type: "stop_command", CommandID: req.CommandID})
	}

	for {
		select {
		case <-stop:
			sendStop()
			return true, nil
		case <-ctx.Done():
			sendStop()
			return false, ctx.Err()
		case <-streamDone:
			// Deliver anything that arrived just before the drop.
			events, _ := sink.drain()
			for _, ev := range events {
				onOutput(ev)
			}
			return false, ErrAgentDisconnected
		case <-sink.notify:
			events, complete := sink.drain()
			for _, ev := range events {
				onOutput(ev)
			}
			if complete {
				return false, nil
			}
		}
	}
}

// registerSink attaches sink to commandID; it fails if the id is in use.
func (m *Manager) registerSink(commandID string, sink *commandSink) bool {
	m.outputHandlersLock.Lock()
	defer m.outputHandlersLock.Unlock()
	if _, exists := m.outputHandlers[commandID]; exists {
		return false
	}
	m.outputHandlers[commandID] = sink
	return true
}

// unregisterSink detaches sink from commandID if it is still the registered one.
func (m *Manager) unregisterSink(commandID string, sink *commandSink) {
	m.outputHandlersLock.Lock()
	if cur, ok := m.outputHandlers[commandID]; ok && cur == sink {
		delete(m.outputHandlers, commandID)
	}
	m.outputHandlersLock.Unlock()
}
