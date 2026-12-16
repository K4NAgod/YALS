package agent

import (
	"YALS/internal/plugin"
	"context"
	"fmt"
	"math"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// MTRPlugin implements the MTR network diagnostic plugin
type MTRPlugin struct{}

// GetName returns the plugin name
func (p *MTRPlugin) GetName() string {
	return "mtr"
}

// GetDescription returns the plugin description (fallback, actual description comes from config)
func (p *MTRPlugin) GetDescription() string {
	return "MTR network diagnostic tool"
}

// GetIgnoreTarget returns false: mtr always needs a target, so the control UI
// forbids configuring ignore_target for it (matching tcping/udping).
func (p *MTRPlugin) GetIgnoreTarget() bool {
	return false
}

// GetMaximumQueue returns the per-command concurrency cap enforced for mtr.
func (p *MTRPlugin) GetMaximumQueue() int {
	return 10
}

// MTRHop represents a single hop in the MTR trace
type MTRHop struct {
	TTL      int
	IP       string
	Hostname string
	Sent     int
	Received int
	Lost     int
	LossRate float64
	Times    []float64
	Last     float64
	Avg      float64
	Best     float64
	Worst    float64
	StdDev   float64
}

// MTRResult represents the complete MTR trace result
type MTRResult struct {
	Target string
	Hops   map[int]*MTRHop
	mutex  sync.RWMutex
}

// Execute runs the MTR command and returns formatted output
func (p *MTRPlugin) Execute(target string) (string, error) {
	// Use streaming implementation with buffer to maintain consistency
	var output strings.Builder
	mutex := sync.Mutex{}

	err := p.ExecuteStreaming(target, func(data string, isError bool, isComplete bool) {
		mutex.Lock()
		defer mutex.Unlock()
		// Each update is a full table; keep only the final one.
		if !isError && isComplete {
			output.Reset()
			output.WriteString(data)
		}
	})

	if err != nil {
		return "", err
	}

	return output.String(), nil
}

// ExecuteStreaming runs the MTR command with streaming output
func (p *MTRPlugin) ExecuteStreaming(target string, callback plugin.StreamingCallback) error {
	// Create a context that can be cancelled for consistency with ExecuteStreamingWithID
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	return p.runStreamingMTR(target, callback, ctx)
}

// ExecuteStreamingWithID runs the MTR command with command ID for stop functionality
func (p *MTRPlugin) ExecuteStreamingWithID(target, commandID string, callback plugin.StreamingCallback) error {
	// Create a context that can be cancelled
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Create MTR command with consistent parameters
	cmd := exec.CommandContext(ctx, "mtr", "--raw", "-c", "10", target)

	// Register command for stop functionality
	manager := plugin.GetManager()
	manager.RegisterActiveCommand(commandID, cmd)
	defer manager.UnregisterActiveCommand(commandID)

	return p.runStreamingMTRWithContext(ctx, cmd, target, callback)
}

// runStreamingMTR runs MTR with streaming output
func (p *MTRPlugin) runStreamingMTR(target string, callback plugin.StreamingCallback, ctx context.Context) error {
	// Sanitize target to prevent command injection
	target = plugin.SanitizeTarget(target)
	if target == "" {
		callback("Invalid target", true, true)
		return fmt.Errorf("invalid target")
	}

	// Check if mtr command is available
	if !plugin.IsCommandAvailable("mtr") {
		callback("MTR command not found on system", true, true)
		return fmt.Errorf("mtr command not found on system")
	}

	// Use consistent packet count (10) for all streaming executions
	cmd := exec.CommandContext(ctx, "mtr", "--raw", "-c", "10", target)
	return p.runStreamingMTRWithContext(ctx, cmd, target, callback)
}

// mtrUpdateInterval throttles intermediate table updates: mtr prints a raw
// line per probe, and re-sending the whole table for each one is wasteful.
const mtrUpdateInterval = 150 * time.Millisecond

// runStreamingMTRWithContext runs MTR with context and streams results.
//
// The raw output is fed through a plugin.LineWriter set as cmd.Stdout, so
// cmd.Wait() returns only after every line has been parsed. (Reading a
// StdoutPipe in a goroutine while Wait runs lets Wait close the pipe before the
// last lines are read, which cut the final table short.) All callbacks happen
// before the final one; nothing is reported after completion.
func (p *MTRPlugin) runStreamingMTRWithContext(ctx context.Context, cmd *exec.Cmd, target string, callback plugin.StreamingCallback) error {
	result := &MTRResult{
		Target: target,
		Hops:   make(map[int]*MTRHop),
	}

	var mu sync.Mutex
	finished := false
	var lastUpdate time.Time
	lines := plugin.NewLineWriter(func(line string) {
		mu.Lock()
		defer mu.Unlock()
		if finished {
			return
		}
		p.processRawLine(result, line)
		if now := time.Now(); now.Sub(lastUpdate) >= mtrUpdateInterval {
			lastUpdate = now
			callback(p.formatMTRResult(result), false, false)
		}
	})
	cmd.Stdout = lines
	// If a child process keeps stdout open after mtr exits, stop waiting for it
	// after a short grace period.
	cmd.WaitDelay = 2 * time.Second

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to start mtr command: %v", err)
	}
	waitErr := cmd.Wait() // returns after all output was written to lines
	lines.Flush()

	mu.Lock()
	finished = true
	output := p.formatMTRResult(result)
	mu.Unlock()

	if ctx.Err() != nil {
		callback("MTR execution cancelled", false, true)
		return nil
	}
	if waitErr != nil {
		return fmt.Errorf("mtr command failed: %v", waitErr)
	}
	callback(output, false, true)
	return nil
}

// processRawLine processes a single line of MTR raw output
func (p *MTRPlugin) processRawLine(result *MTRResult, line string) {
	line = strings.TrimSpace(line)
	if line == "" {
		return
	}

	parts := strings.Fields(line)
	if len(parts) < 2 {
		return
	}

	result.mutex.Lock()
	defer result.mutex.Unlock()

	// MTR raw output format based on actual output:
	// x <ttl> <sequence>               - send probe
	// h <ttl> <ip>                     - host discovery
	// p <ttl> <rtt_microseconds> <sequence> - ping response
	// d <ttl> <ip>                     - packet drop

	switch parts[0] {
	case "x": // Send probe: x <ttl> <sequence>
		if len(parts) >= 2 {
			ttl, err := strconv.Atoi(parts[1])
			if err != nil {
				return
			}

			if _, exists := result.Hops[ttl]; !exists {
				result.Hops[ttl] = &MTRHop{
					TTL:   ttl,
					Times: make([]float64, 0),
				}
			}
			result.Hops[ttl].Sent++
		}
	case "h": // Host line: h <ttl> <ip>
		if len(parts) >= 3 {
			ttl, err := strconv.Atoi(parts[1])
			if err != nil {
				return
			}
			ip := parts[2]

			if _, exists := result.Hops[ttl]; !exists {
				result.Hops[ttl] = &MTRHop{
					TTL:   ttl,
					Times: make([]float64, 0),
				}
			}
			result.Hops[ttl].IP = ip
			result.Hops[ttl].Hostname = ip
		}
	case "p": // Ping response: p <ttl> <rtt_microseconds> <sequence>
		if len(parts) >= 3 {
			ttl, err := strconv.Atoi(parts[1])
			if err != nil {
				return
			}
			rttMicros, err := strconv.ParseFloat(parts[2], 64)
			if err != nil {
				return
			}

			rttMs := rttMicros / 1000.0 // Convert microseconds to milliseconds

			if _, exists := result.Hops[ttl]; !exists {
				result.Hops[ttl] = &MTRHop{
					TTL:   ttl,
					Times: make([]float64, 0),
				}
			}

			hop := result.Hops[ttl]
			hop.Received++
			hop.Times = append(hop.Times, rttMs)
			hop.Last = rttMs
			p.updateHopStats(hop)
		}
	case "d": // Drop/timeout line: d <ttl> <ip>
		if len(parts) >= 3 {
			ttl, err := strconv.Atoi(parts[1])
			if err != nil {
				return
			}
			ip := parts[2]

			if _, exists := result.Hops[ttl]; !exists {
				result.Hops[ttl] = &MTRHop{
					TTL:   ttl,
					Times: make([]float64, 0),
				}
			}

			hop := result.Hops[ttl]
			if hop.IP == "" {
				hop.IP = ip
				hop.Hostname = ip
			}
			// 'd' lines in MTR raw output don't necessarily mean packet loss
			// They appear to be related to timeouts or other events
			// We'll calculate loss based on Sent vs Received counts
			p.updateHopStats(hop)
		}
	}
}

// updateHopStats updates statistics for a hop
func (p *MTRPlugin) updateHopStats(hop *MTRHop) {
	// Calculate loss rate: (Sent - Received) / Sent * 100
	if hop.Sent > 0 {
		hop.LossRate = float64(hop.Sent-hop.Received) / float64(hop.Sent) * 100
	}

	if len(hop.Times) == 0 {
		return
	}

	// Calculate average
	sum := 0.0
	for _, t := range hop.Times {
		sum += t
	}
	hop.Avg = sum / float64(len(hop.Times))

	// Find best and worst
	hop.Best = hop.Times[0]
	hop.Worst = hop.Times[0]
	for _, t := range hop.Times {
		if t < hop.Best {
			hop.Best = t
		}
		if t > hop.Worst {
			hop.Worst = t
		}
	}

	// Calculate standard deviation
	if len(hop.Times) > 1 {
		variance := 0.0
		for _, t := range hop.Times {
			variance += math.Pow(t-hop.Avg, 2)
		}
		variance /= float64(len(hop.Times) - 1)
		hop.StdDev = math.Sqrt(variance)
	}
}

// formatMTRResult formats the MTR result for display
func (p *MTRPlugin) formatMTRResult(result *MTRResult) string {
	if result == nil || len(result.Hops) == 0 {
		return "No route data available"
	}

	result.mutex.RLock()
	defer result.mutex.RUnlock()

	var output strings.Builder

	// Header
	output.WriteString("Hop  Host                        Loss%  Snt    Last   Avg    Best   Wrst   StDev\n")

	// Get sorted TTL list
	ttls := make([]int, 0, len(result.Hops))
	for ttl := range result.Hops {
		ttls = append(ttls, ttl)
	}
	sort.Ints(ttls)

	// Used to record the last valid IP address
	var lastValidIP string

	// Format each hop
	for _, ttl := range ttls {
		hop := result.Hops[ttl]

		// [New Logic] Detect duplicate IPs
		// If the IP of the current Hop exists and is the same as the IP of the previous Hop,
		// this means the target has been reached and is continuously echoing, so the output is terminated directly.
		if hop.IP != "" && hop.IP == lastValidIP {
			break
		}

		// Update lastValidIP (only if the current IP is valid).
		if hop.IP != "" {
			lastValidIP = hop.IP
		}

		// Hop number
		output.WriteString(fmt.Sprintf("%-4d ", ttl))

		// Hostname/IP (truncate if too long)
		hostname := hop.Hostname
		if hostname == "" {
			hostname = hop.IP
		}
		if hostname == "" {
			hostname = "(waiting for reply)"
		}

		if len(hostname) > 26 {
			hostname = hostname[:23] + "..."
		}
		output.WriteString(fmt.Sprintf("%-26s ", hostname))

		// If we have no sent packets for this hop, show waiting message
		if hop.Sent == 0 {
			output.WriteString("\n")
			continue
		}

		// Loss percentage
		output.WriteString(fmt.Sprintf("%5.1f%% ", hop.LossRate))

		// Sent count
		output.WriteString(fmt.Sprintf("%3d  ", hop.Sent))

		if hop.Received > 0 {
			// Last, Avg, Best, Worst, StdDev
			output.WriteString(fmt.Sprintf("%6.1f %6.1f %6.1f %6.1f %6.1f",
				hop.Last, hop.Avg, hop.Best, hop.Worst, hop.StdDev))
		} else {
			output.WriteString("   ???    ???    ???    ???    ???")
		}

		output.WriteString("\n")
	}

	return output.String()
}

// init function to auto-register the MTR plugin
func init() {
	plugin.RegisterAgentPlugin("mtr", func() plugin.Plugin {
		return &MTRPlugin{}
	})
}
