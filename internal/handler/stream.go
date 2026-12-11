package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"YALS/internal/agent"
	"YALS/internal/logger"
	"YALS/internal/validator"
)

// sseKeepaliveInterval keeps long-running, quiet commands (e.g. a traceroute
// waiting on timeouts) from being cut by proxies that close idle responses.
const sseKeepaliveInterval = 15 * time.Second

// sseWriter serializes writes to one Server-Sent Events response; the command
// relay and the keepalive ticker write from different goroutines.
type sseWriter struct {
	mu      sync.Mutex
	w       http.ResponseWriter
	flusher http.Flusher
	closed  bool
}

func (s *sseWriter) send(data map[string]any) {
	payload, err := json.Marshal(data)
	if err != nil {
		logger.Errorf("Failed to marshal SSE message: %v", err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	fmt.Fprintf(s.w, "data: %s\n\n", payload)
	s.flusher.Flush()
}

func (s *sseWriter) keepalive() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	fmt.Fprint(s.w, ": keepalive\n\n")
	s.flusher.Flush()
}

// close stops further writes; the handler must not touch the ResponseWriter
// after it returns.
func (s *sseWriter) close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
}

func (s *sseWriter) fail(msg string) {
	s.send(map[string]any{"type": "complete", "success": false, "error": msg})
}

// outputRelay turns the agent's full-output snapshots into incremental SSE
// events: when a snapshot extends what the browser already has, only the new
// tail is sent ("append"); otherwise (e.g. a plugin redrawing a table) the whole
// snapshot replaces it ("output"). This keeps a long command's traffic linear
// instead of re-sending the entire output on every line.
type outputRelay struct {
	sse  *sseWriter
	sent string
}

func (o *outputRelay) handle(ev agent.OutputEvent) {
	if ev.HasSnapshot {
		switch {
		case ev.Snapshot == o.sent:
		case o.sent != "" && strings.HasPrefix(ev.Snapshot, o.sent):
			o.sse.send(map[string]any{"type": "append", "output": ev.Snapshot[len(o.sent):]})
		default:
			o.sse.send(map[string]any{"type": "output", "output": ev.Snapshot})
		}
		o.sent = ev.Snapshot
	}
	if ev.Error != "" {
		o.sse.send(map[string]any{"type": "error", "error": ev.Error})
	}
}

// handleExecCommand handles POST /api/exec: it validates the request, runs the
// command on the agent and streams its output back as Server-Sent Events.
func (h *Handler) handleExecCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	sessionID := r.URL.Query().Get("session_id")
	if !h.validateSessionID(sessionID) {
		http.Error(w, "Invalid or missing session_id", http.StatusUnauthorized)
		return
	}

	limitBody(w, r, maxSmallBodyBytes)
	var req ExecRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "Streaming not supported", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Expires", "0")

	sse := &sseWriter{w: w, flusher: flusher}
	defer sse.close()

	clientIP := h.getRealIP(r)

	found, online := h.agentManager.AgentState(req.Agent)
	if !found {
		sse.fail("Agent not found")
		return
	}
	if !online {
		sse.fail("Agent is not connected")
		return
	}

	cmdConfig, exists := h.getCommandConfig(req.Agent, req.Command)
	if !exists {
		sse.fail("Invalid command")
		return
	}

	// Canonicalize the target once and use that exact value everywhere (command
	// id, logs, the agent request) so nothing downstream ever sees untrimmed
	// input.
	target := strings.TrimSpace(req.Target)
	if agent.EffectiveIgnoreTarget(cmdConfig) {
		target = ""
	} else if validator.ValidateInput(target) == validator.InvalidInput {
		sse.fail("Invalid target: must be an IP address or domain name (optionally with :port), at most 256 characters")
		return
	}

	// Rate limit on the real client IP rather than the session id: the session id
	// is a client-generated correlation token (not authentication), so a session
	// key would be trivially bypassable.
	if allowed, wait := h.rateLimiter.allow(clientIP); !allowed {
		sse.fail(fmt.Sprintf("Rate limit exceeded. Please wait %d seconds before trying again.", int(wait.Seconds())+1))
		logger.Warnf("Client [%s] rate limit exceeded", clientIP)
		return
	}

	commandID := h.generateCommandID(req.Command, target, req.Agent, sessionID)
	stop, claimed := h.claimActiveCommand(commandID)
	if !claimed {
		sse.fail("This command is already running in this session")
		return
	}
	defer h.releaseActiveCommand(commandID, stop)

	logger.Infof("Client [%s] executing command: %s", clientIP, commandID)

	// Open the stream immediately so the browser knows the command started.
	sse.keepalive()
	keepaliveDone := make(chan struct{})
	defer close(keepaliveDone)
	go func() {
		ticker := time.NewTicker(sseKeepaliveInterval)
		defer ticker.Stop()
		for {
			select {
			case <-keepaliveDone:
				return
			case <-ticker.C:
				sse.keepalive()
			}
		}
	}()

	relay := &outputRelay{sse: sse}
	stopped, err := h.agentManager.RunCommand(r.Context(), agent.RunRequest{
		AgentName:   req.Agent,
		CommandName: req.Command,
		Target:      target,
		CommandID:   commandID,
		IPVersion:   req.IPVersion,
	}, stop, relay.handle)

	switch {
	case stopped:
		logger.Infof("Client [%s] stopped command: %s", clientIP, commandID)
		sse.send(map[string]any{"type": "complete", "success": true, "stopped": true})
	case err != nil:
		if r.Context().Err() != nil {
			logger.Infof("Client [%s] disconnected; stopped command: %s", clientIP, commandID)
			return
		}
		if !errors.Is(err, agent.ErrAgentDisconnected) {
			logger.Warnf("Command %s failed: %v", commandID, err)
		}
		sse.fail(err.Error())
	default:
		sse.send(map[string]any{"type": "complete", "success": true})
	}
}

// handleStopCommand handles POST /api/stop - stops a running command
func (h *Handler) handleStopCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	sessionID := r.URL.Query().Get("session_id")
	if !h.validateSessionID(sessionID) {
		http.Error(w, "Invalid or missing session_id", http.StatusUnauthorized)
		return
	}

	limitBody(w, r, maxSmallBodyBytes)
	var req StopRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}

	if req.CommandID == "" {
		http.Error(w, "Missing command_id", http.StatusBadRequest)
		return
	}

	// Command ids end with the session id that started them; a caller may only
	// stop its own commands.
	if !strings.HasSuffix(req.CommandID, "-"+sessionID) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	stopped := h.stopActiveCommand(req.CommandID)

	w.Header().Set("Content-Type", "application/json")
	h.setNoCacheHeaders(w)
	_ = json.NewEncoder(w).Encode(map[string]any{"success": stopped})
}
