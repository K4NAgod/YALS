package agent

import (
	"bytes"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"

	"YALS/internal/config"
	"YALS/internal/logger"
	"YALS/internal/plugin"
	"YALS/internal/proto"
	"YALS/internal/validator"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"
)

// executeCommandGRPC executes a command and streams the output via gRPC
func (c *Client) executeCommandGRPC(stream proto.AgentService_StreamCommandsClient, msg *proto.CommandMessage) {
	req := CommandRequest{
		Type:        msg.Type,
		CommandName: msg.CommandName,
		Target:      msg.Target,
		CommandID:   msg.CommandID,
		IPVersion:   msg.IPVersion,
	}

	// Always signal completion exactly once when the command finishes, no matter
	// which path it takes (validation/queue/plugin/shell error or success). The
	// client only clears the Run/Stop button on a completion, so every error path
	// must still complete.
	defer c.sendCompletionGRPC(stream, req.CommandID)

	fullCommand, cmd, cmdConfig, err := c.prepareCommand(req)
	if err != nil {
		c.sendErrorGRPC(stream, req.CommandID, err.Error())
		return
	}

	if err := c.checkCommandQueueLimit(req.CommandName, cmdConfig); err != nil {
		c.sendErrorGRPC(stream, req.CommandID, err.Error())
		return
	}

	logger.Infof("Executing command: %s", req.CommandID)

	if strings.HasPrefix(fullCommand, "plugin:") {
		c.executePluginCommandGRPC(stream, req, fullCommand, cmdConfig)
		return
	}

	active := c.storeActiveCommand(req.CommandID, cmd, fullCommand, req.CommandName)
	defer c.removeActiveCommand(req.CommandID)

	if err := c.runCommandWithStreamingGRPC(stream, req.CommandID, cmd, active); err != nil {
		c.sendErrorGRPC(stream, req.CommandID, err.Error())
		return
	}
	// completion is sent by the deferred sendCompletionGRPC above
}

// prepareCommand validates and prepares a command for execution
func (c *Client) prepareCommand(req CommandRequest) (string, *exec.Cmd, config.CommandTemplate, error) {
	if !c.config.IsCommandAllowed(req.CommandName) {
		logger.Warnf("SECURITY: Blocked unauthorized command '%s' from server", req.CommandName)
		return "", nil, config.CommandTemplate{}, fmt.Errorf("command '%s' is not allowed", req.CommandName)
	}

	cmdConfig, exists := c.config.GetCommandConfig(req.CommandName)
	if !exists {
		return "", nil, config.CommandTemplate{}, fmt.Errorf("command configuration not found: %s", req.CommandName)
	}

	// Defense in depth: the server is expected to validate the target, but the
	// agent must not trust that blindly. When a target is actually used it must
	// be a well-formed IP address or domain, never something that could smuggle
	// shell metacharacters into the command line.
	if req.Target != "" && !cmdConfig.IgnoreTarget {
		if validator.ValidateInput(req.Target) == validator.InvalidInput {
			logger.Warnf("SECURITY: Rejected invalid target for command '%s'", req.CommandName)
			return "", nil, config.CommandTemplate{}, fmt.Errorf("invalid target")
		}
	}

	resolvedTarget := req.Target
	if req.Target != "" && !cmdConfig.IgnoreTarget {
		resolvedTarget = c.resolveTargetIfNeeded(req.Target, req.IPVersion)
	}

	if cmdConfig.UsePlugin != "" {
		fullCommand, cmd, err := c.preparePluginCommand(cmdConfig, resolvedTarget)
		return fullCommand, cmd, cmdConfig, err
	}

	template := cmdConfig.Template
	if template == "" {
		return "", nil, config.CommandTemplate{}, fmt.Errorf("command template not found: %s", req.CommandName)
	}

	// Target placement: if the template contains the {target} placeholder, the
	// (already validated) target is substituted in place; otherwise it is appended
	// at the end (legacy behavior). When the command ignores the target, the
	// effective target is empty so the placeholder never leaks literally.
	effectiveTarget := ""
	if !cmdConfig.IgnoreTarget {
		effectiveTarget = resolvedTarget
	}
	fullCommand := template
	if strings.Contains(template, targetPlaceholder) {
		fullCommand = strings.ReplaceAll(template, targetPlaceholder, effectiveTarget)
	} else if effectiveTarget != "" {
		fullCommand = template + " " + effectiveTarget
	}

	cmd := c.createCommand(fullCommand)
	if cmd == nil {
		return "", nil, config.CommandTemplate{}, fmt.Errorf("empty command")
	}

	return fullCommand, cmd, cmdConfig, nil
}

func (c *Client) checkCommandQueueLimit(commandName string, cmdConfig config.CommandTemplate) error {
	maximumQueue := cmdConfig.MaximumQueue
	if cmdConfig.UsePlugin != "" {
		if hasOverride, overrideQueue := plugin.GetPluginMaximumQueue(cmdConfig.UsePlugin); hasOverride {
			maximumQueue = overrideQueue
		}
	}

	if maximumQueue <= 0 {
		return nil
	}

	c.commandsLock.RLock()
	defer c.commandsLock.RUnlock()
	count := 0
	for _, active := range c.activeCommands {
		if active != nil && active.CommandName == commandName {
			count++
		}
	}
	if count >= maximumQueue {
		return fmt.Errorf("execution limit reached for command '%s' (%d/%d)", commandName, count, maximumQueue)
	}
	return nil
}

// resolveTargetIfNeeded resolves domain name to IP if target is a domain
func (c *Client) resolveTargetIfNeeded(target, ipVersion string) string {
	host := target
	port := ""

	if strings.Contains(target, ":") {
		parts := strings.Split(target, ":")
		if len(parts) == 2 {
			host = parts[0]
			port = parts[1]
		}
	}

	inputType := validator.ValidateInput(host)
	if inputType == validator.Domain {
		var dnsIPVersion validator.IPVersion
		switch ipVersion {
		case "ipv4":
			dnsIPVersion = validator.IPVersionIPv4
		case "ipv6":
			dnsIPVersion = validator.IPVersionIPv6
		default:
			dnsIPVersion = validator.IPVersionAuto
		}

		ips, err := validator.ResolveDomainWithVersion(host, dnsIPVersion)
		if err != nil {
			logger.Warnf("Failed to resolve domain %s with IP version %s: %v, using original target", host, ipVersion, err)
			return target
		}

		if len(ips) > 0 {
			resolvedIP := ips[0].String()

			parsedIP := ips[0]
			isIPv6 := parsedIP.To4() == nil

			if port != "" {
				if isIPv6 {
					return "[" + resolvedIP + "]:" + port
				}
				return resolvedIP + ":" + port
			}

			return resolvedIP
		}
	}

	return target
}

// preparePluginCommand prepares a plugin-based command for execution
func (c *Client) preparePluginCommand(cmdConfig config.CommandTemplate, resolvedTarget string) (string, *exec.Cmd, error) {
	fullCommand := fmt.Sprintf("plugin:%s %s", cmdConfig.UsePlugin, resolvedTarget)
	return fullCommand, nil, nil
}

// createCommand creates an exec.Cmd based on command complexity
func (c *Client) createCommand(fullCommand string) *exec.Cmd {
	for _, op := range shellOperators {
		if strings.Contains(fullCommand, op) {
			return shellCommand(fullCommand)
		}
	}

	parts := strings.Fields(fullCommand)
	if len(parts) == 0 {
		return nil
	}
	return exec.Command(parts[0], parts[1:]...)
}

// storeActiveCommand stores a command for potential stopping
func (c *Client) storeActiveCommand(commandID string, cmd *exec.Cmd, fullCommand string, commandName string) *ActiveCommand {
	active := &ActiveCommand{
		Cmd:         cmd,
		FullCommand: fullCommand,
		CommandName: commandName,
	}
	c.commandsLock.Lock()
	defer c.commandsLock.Unlock()
	c.activeCommands[commandID] = active
	return active
}

// removeActiveCommand removes a command from active commands
func (c *Client) removeActiveCommand(commandID string) {
	c.commandsLock.Lock()
	defer c.commandsLock.Unlock()
	delete(c.activeCommands, commandID)
}

// Streaming limits for shell commands.
const (
	// outputFlushInterval coalesces output into periodic snapshots instead of
	// one message per line, which bounds the message rate for chatty commands.
	outputFlushInterval = 150 * time.Millisecond
	// maxCommandOutput caps the output kept (and streamed) per command; a
	// command that exceeds it is terminated.
	maxCommandOutput = 1 << 20
	// maxCommandRuntime is a safety net for commands that never exit on their
	// own (e.g. "ping" without a count) when no stop ever arrives.
	maxCommandRuntime = 30 * time.Minute
)

// outputBuffer collects a command's combined stdout/stderr in arrival order and
// converts each complete line to UTF-8 once. It is the command's Stdout and
// Stderr writer, so exec's own copy goroutines feed it and cmd.Wait only
// returns after all output has been written.
type outputBuffer struct {
	mu        sync.Mutex
	text      strings.Builder // converted, complete lines (each ends in '\n')
	pending   []byte          // bytes of the current, incomplete line
	size      int
	limit     int
	truncated bool
	version   uint64
	overflow  func()
}

func (b *outputBuffer) Write(p []byte) (int, error) {
	n := len(p)
	b.mu.Lock()
	if b.truncated {
		b.mu.Unlock()
		return n, nil // discard; the command is being terminated
	}
	overflowed := false
	if b.size+len(p) > b.limit {
		p = p[:b.limit-b.size]
		b.truncated = true
		overflowed = true
	}
	b.size += len(p)
	b.pending = append(b.pending, p...)
	for {
		i := bytes.IndexByte(b.pending, '\n')
		if i < 0 {
			break
		}
		line := strings.TrimSuffix(string(b.pending[:i]), "\r")
		b.text.WriteString(convertToUTF8(line))
		b.text.WriteByte('\n')
		b.pending = b.pending[i+1:]
	}
	if len(b.pending) == 0 {
		b.pending = nil // release the consumed backing array
	}
	b.version++
	b.mu.Unlock()

	if overflowed && b.overflow != nil {
		b.overflow()
	}
	return n, nil
}

// snapshot returns all output so far (without a trailing newline) and a version
// that changes whenever new output arrives.
func (b *outputBuffer) snapshot() (string, uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := b.text.String()
	if len(b.pending) > 0 {
		out += convertToUTF8(strings.TrimSuffix(string(b.pending), "\r"))
	}
	return strings.TrimSuffix(out, "\n"), b.version
}

func (b *outputBuffer) isTruncated() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.truncated
}

// runCommandWithStreamingGRPC executes a command and streams its output via
// gRPC as periodic full-output snapshots (the server turns them into
// incremental updates for the browser).
func (c *Client) runCommandWithStreamingGRPC(stream proto.AgentService_StreamCommandsClient, commandID string, cmd *exec.Cmd, active *ActiveCommand) error {
	buf := &outputBuffer{limit: maxCommandOutput, overflow: func() { killProcessTree(cmd) }}
	cmd.Stdout = buf
	cmd.Stderr = buf
	// If a background child keeps the output pipes open after the command
	// itself exits, stop waiting for it after a short grace period.
	cmd.WaitDelay = 2 * time.Second
	configureProcess(cmd)

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to start command: %w", err)
	}

	waitErr := make(chan error, 1)
	go func() { waitErr <- cmd.Wait() }()

	ticker := time.NewTicker(outputFlushInterval)
	defer ticker.Stop()
	deadline := time.NewTimer(maxCommandRuntime)
	defer deadline.Stop()

	var sentVersion uint64
	timedOut := false
	var cmdErr error

loop:
	for {
		select {
		case cmdErr = <-waitErr:
			break loop
		case <-deadline.C:
			timedOut = true
			killProcessTree(cmd)
		case <-ticker.C:
			out, version := buf.snapshot()
			if version == sentVersion || out == "" {
				continue
			}
			sentVersion = version
			if err := c.streamSend(stream, &proto.CommandMessage{Type: "command_output", CommandID: commandID, Output: out}); err != nil {
				// Nobody can receive the output any more; don't leave the
				// command running unattended.
				logger.Warnf("Stream lost while running %s; terminating it", commandID)
				killProcessTree(cmd)
			}
		}
	}
	// Reap anything the command left running in its process group.
	killProcessTree(cmd)

	if active.stopped.Load() {
		return nil // the server already finished this command for the client
	}

	out, _ := buf.snapshot()
	var status string
	switch {
	case buf.isTruncated():
		status = fmt.Sprintf("[Output exceeded %d KiB; command terminated]", maxCommandOutput>>10)
	case timedOut:
		status = fmt.Sprintf("[Command exceeded the maximum run time of %s and was terminated]", maxCommandRuntime)
	case cmdErr != nil:
		var exitErr *exec.ExitError
		if errors.As(cmdErr, &exitErr) && exitErr.ExitCode() >= 0 {
			status = fmt.Sprintf("Command exited with code %d", exitErr.ExitCode())
		} else {
			status = fmt.Sprintf("Command failed: %v", cmdErr)
		}
	}

	failed := status != ""
	if failed {
		if out != "" {
			out += "\n"
		}
		out += status
	}
	if out != "" {
		c.sendOutputGRPC(stream, commandID, out, failed)
	}
	return nil
}

// streamSend serializes all writes to the gRPC stream. command output, metrics
// reports and probe reports come from different goroutines, and a gRPC stream is
// not safe for concurrent Send.
func (c *Client) streamSend(stream proto.AgentService_StreamCommandsClient, msg *proto.CommandMessage) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return stream.Send(msg)
}

// sendOutputGRPC sends command output via gRPC stream
func (c *Client) sendOutputGRPC(stream proto.AgentService_StreamCommandsClient, commandID, output string, isError bool) {
	msg := &proto.CommandMessage{
		Type:      "command_output",
		CommandID: commandID,
		Output:    output,
		IsError:   isError,
	}
	if err := c.streamSend(stream, msg); err != nil {
		logger.Errorf("Failed to send output: %v", err)
	}
}

// sendErrorGRPC sends command error via gRPC stream
func (c *Client) sendErrorGRPC(stream proto.AgentService_StreamCommandsClient, commandID, errorMsg string) {
	msg := &proto.CommandMessage{
		Type:      "command_output",
		CommandID: commandID,
		Error:     errorMsg,
		IsError:   true,
	}
	if err := c.streamSend(stream, msg); err != nil {
		logger.Errorf("Failed to send error: %v", err)
	}
}

// sendCompletionGRPC sends command completion signal via gRPC stream
func (c *Client) sendCompletionGRPC(stream proto.AgentService_StreamCommandsClient, commandID string) {
	msg := &proto.CommandMessage{
		Type:       "command_output",
		CommandID:  commandID,
		IsComplete: true,
	}
	if err := c.streamSend(stream, msg); err != nil {
		logger.Errorf("Failed to send completion: %v", err)
	}
}

// stopCommand stops a running command
func (c *Client) stopCommand(commandID string) {
	c.commandsLock.RLock()
	activeCmd, exists := c.activeCommands[commandID]
	c.commandsLock.RUnlock()

	if exists && activeCmd != nil {
		activeCmd.stopped.Store(true)
	}

	if plugin.StopPluginCommand(commandID) {
		logger.Infof("Stopping plugin command: %s", commandID)
		return
	}

	if !exists || activeCmd == nil || activeCmd.Cmd == nil {
		logger.Debugf("No active command found to stop: %s", commandID)
		return
	}

	logger.Infof("Stopping command: %s", commandID)
	killProcessTree(activeCmd.Cmd)
}

// convertToUTF8 converts the input string from any encoding to UTF-8
func convertToUTF8(input string) string {
	if input == "" {
		return input
	}

	if isUTF8([]byte(input)) {
		return input
	}

	encodings := []encoding.Encoding{
		simplifiedchinese.GBK,
		traditionalchinese.Big5,
		japanese.ShiftJIS,
		japanese.EUCJP,
		korean.EUCKR,
		charmap.Windows1252,
		charmap.ISO8859_1,
		unicode.UTF16(unicode.LittleEndian, unicode.UseBOM),
		unicode.UTF16(unicode.BigEndian, unicode.UseBOM),
	}

	for _, enc := range encodings {
		decoder := enc.NewDecoder()
		output, _, err := transform.String(decoder, input)
		if err == nil && isUTF8([]byte(output)) {
			return output
		}
	}

	logger.Debugf("Failed to convert encoding, using original string")
	return input
}

// isUTF8 checks if the given bytes are valid UTF-8
func isUTF8(data []byte) bool {
	for i := 0; i < len(data); {
		if data[i] < 0x80 {
			i++
			continue
		}
		if data[i] < 0xC2 {
			return false
		}
		if data[i] < 0xE0 {
			if i+1 >= len(data) {
				return false
			}
			if data[i+1] < 0x80 || data[i+1] >= 0xC0 {
				return false
			}
			i += 2
			continue
		}
		if data[i] < 0xF0 {
			if i+2 >= len(data) {
				return false
			}
			if data[i+1] < 0x80 || data[i+1] >= 0xC0 || data[i+2] < 0x80 || data[i+2] >= 0xC0 {
				return false
			}
			i += 3
			continue
		}
		if data[i] < 0xF8 {
			if i+3 >= len(data) {
				return false
			}
			if data[i+1] < 0x80 || data[i+1] >= 0xC0 || data[i+2] < 0x80 || data[i+2] >= 0xC0 || data[i+3] < 0x80 || data[i+3] >= 0xC0 {
				return false
			}
			i += 4
			continue
		}
		return false
	}
	return true
}

// executePluginCommandGRPC executes a plugin-based command via gRPC
func (c *Client) executePluginCommandGRPC(stream proto.AgentService_StreamCommandsClient, req CommandRequest, fullCommand string, cmdConfig config.CommandTemplate) {
	parts := strings.SplitN(fullCommand, " ", 2)
	if len(parts) < 2 {
		c.sendErrorGRPC(stream, req.CommandID, "invalid plugin command format")
		return
	}

	pluginName := strings.TrimPrefix(parts[0], "plugin:")
	resolvedTarget := parts[1]

	// Plugins manage their own processes; the entry only tracks concurrency and
	// the stopped flag.
	c.storeActiveCommand(req.CommandID, nil, fullCommand, req.CommandName)
	defer c.removeActiveCommand(req.CommandID)

	// Completion is sent once by the caller (executeCommandGRPC's deferred
	// sendCompletionGRPC), so the callback here only streams output/errors.
	err := plugin.ExecutePluginCommand(pluginName, resolvedTarget, req.CommandID, func(output string, isError bool, isComplete bool) {
		if isError {
			c.sendErrorGRPC(stream, req.CommandID, output)
		} else {
			c.sendOutputGRPC(stream, req.CommandID, output, false)
		}
	})

	if err != nil {
		c.sendErrorGRPC(stream, req.CommandID, err.Error())
	}
}
