package agent

import (
	"encoding/json"
	"fmt"
	"sort"
	"sync"
	"time"

	"YALS/internal/config"
	"YALS/internal/plugin"
	"YALS/internal/proto"
	"YALS/internal/validator"
)

// Status represents the connection status of an agent
type Status int

const (
	StatusDisconnected Status = iota
	StatusConnecting
	StatusConnected
)

// Agent represents a registered agent and, when online, its live stream.
//
// Lock order: Manager.agentsLock → Agent.sendMu → Agent.statusLock.
type Agent struct {
	UUID              string
	Name              string
	Group             string
	Details           config.AgentDetails
	status            Status
	lastCheck         time.Time
	lastConnected     time.Time
	firstSeen         time.Time
	statusLock        sync.RWMutex
	availableCommands []config.CommandInfo
	commandsLock      sync.RWMutex
	runningCommands   map[string]int
	runningLock       sync.Mutex

	// sendMu guards stream and streamDone and serializes server→agent writes
	// (command dispatch, reload, disconnect and probe-config push are issued
	// from different goroutines, and a gRPC stream is not safe for concurrent
	// Send). streamDone is closed when the current stream detaches, which lets
	// commands relayed over it fail fast instead of waiting forever.
	sendMu     sync.Mutex
	stream     proto.AgentService_StreamCommandsServer
	streamDone chan struct{}
}

// sendLocked writes msg on the agent's current stream.
func (a *Agent) sendLocked(msg *proto.CommandMessage) error {
	a.sendMu.Lock()
	defer a.sendMu.Unlock()
	if a.stream == nil {
		return fmt.Errorf("agent stream unavailable")
	}
	return a.stream.Send(msg)
}

// attachStream makes stream the agent's live stream. A previous stream (the
// agent reconnected before the old one was torn down) is detached first, so
// commands still waiting on it are released.
func (a *Agent) attachStream(stream proto.AgentService_StreamCommandsServer) {
	a.sendMu.Lock()
	if a.streamDone != nil {
		close(a.streamDone)
	}
	a.stream = stream
	a.streamDone = make(chan struct{})
	a.sendMu.Unlock()

	now := time.Now()
	a.statusLock.Lock()
	a.status = StatusConnected
	a.lastConnected = now
	a.lastCheck = now
	a.statusLock.Unlock()
}

// detachStream marks the agent offline if stream is still its current stream.
// A reload or quick reconnect can attach a newer stream before the old
// connection's cleanup runs; that newer stream must be left alone.
func (a *Agent) detachStream(stream proto.AgentService_StreamCommandsServer) {
	a.sendMu.Lock()
	if a.stream != stream {
		a.sendMu.Unlock()
		return
	}
	a.stream = nil
	if a.streamDone != nil {
		close(a.streamDone)
		a.streamDone = nil
	}
	a.sendMu.Unlock()

	a.statusLock.Lock()
	a.status = StatusDisconnected
	a.lastConnected = time.Now()
	a.statusLock.Unlock()
}

// streamDoneChan returns the channel closed when the current stream detaches,
// or nil when the agent has no stream.
func (a *Agent) streamDoneChan() <-chan struct{} {
	a.sendMu.Lock()
	defer a.sendMu.Unlock()
	if a.streamDone == nil {
		return nil
	}
	return a.streamDone
}

// commandConfig returns the agent's configuration for one command.
func (a *Agent) commandConfig(name string) (config.CommandInfo, bool) {
	a.commandsLock.RLock()
	defer a.commandsLock.RUnlock()
	for _, cmd := range a.availableCommands {
		if cmd.Name == name {
			return cmd, true
		}
	}
	return config.CommandInfo{}, false
}

// EffectiveIgnoreTarget reports whether cmd runs without a target. A plugin can
// force ignore_target regardless of the command's own flag.
func EffectiveIgnoreTarget(cmd config.CommandInfo) bool {
	if cmd.UsePlugin != "" {
		if hasOverride, pluginIgnore := plugin.GetPluginIgnoreTarget(cmd.UsePlugin); hasOverride {
			return pluginIgnore
		}
	}
	return cmd.IgnoreTarget
}

// AgentRegistration contains server-side metadata used when attaching a live stream.
type AgentRegistration struct {
	UUID     string
	Name     string
	Group    string
	Details  config.AgentDetails
	Commands []config.CommandInfo
}

// Manager manages multiple agents
type Manager struct {
	agents       map[string]*Agent
	agentsByUUID map[string]*Agent
	agentsLock   sync.RWMutex
	// order is the operator-defined display order (UUID -> rank) set from the
	// control panel's drag-and-drop; guarded by agentsLock. Agents missing from
	// it sort after the ranked ones, by name.
	order              map[string]int
	outputHandlers     map[string]*commandSink
	outputHandlersLock sync.RWMutex

	// Monitoring report sinks, wired by the HTTP handler to the store.
	metricsHandler func(uuid string, m proto.SystemMetrics)
	probeHandler   func(uuid string, batch proto.ProbeBatch)
}

// NewManager creates a new agent manager
func NewManager() *Manager {
	return &Manager{
		agents:         make(map[string]*Agent),
		agentsByUUID:   make(map[string]*Agent),
		outputHandlers: make(map[string]*commandSink),
	}
}

// SetReportHandlers registers sinks for agent metrics and probe reports.
func (m *Manager) SetReportHandlers(metrics func(uuid string, m proto.SystemMetrics), probe func(uuid string, batch proto.ProbeBatch)) {
	m.metricsHandler = metrics
	m.probeHandler = probe
}

// HandleAgentConnection handles a new agent gRPC stream connection for uuid.
func (m *Manager) HandleAgentConnection(uuid string, stream proto.AgentService_StreamCommandsServer) error {
	for {
		msg, err := stream.Recv()
		if err != nil {
			return err
		}

		switch msg.Type {
		case "command_output":
			m.handleCommandOutputProto(msg)
		case "metrics_report":
			if m.metricsHandler != nil && len(msg.Data) > 0 {
				var sm proto.SystemMetrics
				if err := json.Unmarshal(msg.Data, &sm); err == nil {
					m.metricsHandler(uuid, sm)
				}
			}
		case "probe_report":
			if m.probeHandler != nil && len(msg.Data) > 0 {
				var batch proto.ProbeBatch
				if err := json.Unmarshal(msg.Data, &batch); err == nil {
					m.probeHandler(uuid, batch)
				}
			}
		}
	}
}

// SendToAgent sends a message on a connected agent's stream.
func (m *Manager) SendToAgent(uuid string, msg *proto.CommandMessage) error {
	m.agentsLock.RLock()
	agent, exists := m.agentsByUUID[uuid]
	m.agentsLock.RUnlock()
	if !exists || agent == nil {
		return fmt.Errorf("agent not connected: %s", uuid)
	}
	return agent.sendLocked(msg)
}

// OnlineAgentUUIDs returns the UUIDs of all currently connected agents.
func (m *Manager) OnlineAgentUUIDs() []string {
	m.agentsLock.RLock()
	defer m.agentsLock.RUnlock()
	uuids := make([]string, 0, len(m.agentsByUUID))
	for uuid, agent := range m.agentsByUUID {
		if agent.Status() == StatusConnected {
			uuids = append(uuids, uuid)
		}
	}
	return uuids
}

// NameByUUID returns an agent's display name for the given UUID.
func (m *Manager) NameByUUID(uuid string) string {
	m.agentsLock.RLock()
	defer m.agentsLock.RUnlock()
	if agent, ok := m.agentsByUUID[uuid]; ok {
		return agent.Name
	}
	return ""
}

// RegisterAgent registers or updates agent metadata from server persistence.
func (m *Manager) RegisterAgent(reg AgentRegistration, stream proto.AgentService_StreamCommandsServer) {
	m.agentsLock.Lock()
	defer m.agentsLock.Unlock()

	agent, exists := m.agentsByUUID[reg.UUID]
	if exists {
		if agent.Name != reg.Name {
			delete(m.agents, agent.Name)
		}
		agent.UUID = reg.UUID
		agent.Name = reg.Name
		agent.Group = reg.Group
		agent.Details = reg.Details
		agent.commandsLock.Lock()
		agent.availableCommands = cloneCommands(reg.Commands)
		agent.commandsLock.Unlock()
		// Metadata/command refreshes (the handshake and the control-panel "save
		// agent" flow) pass a nil stream and MUST NOT disturb the agent's live
		// stream: nil-ing it here breaks the connected agent so the immediately
		// following reload_config push — and every later command — fails with
		// "agent stream unavailable". Stream lifecycle is owned solely by
		// Register/UnregisterAgentStream.
		if stream != nil {
			agent.attachStream(stream)
		}
		m.agents[agent.Name] = agent
		return
	}

	now := time.Now()
	agent = &Agent{
		UUID:              reg.UUID,
		Name:              reg.Name,
		Group:             reg.Group,
		Details:           reg.Details,
		status:            StatusDisconnected,
		lastCheck:         now,
		lastConnected:     now,
		firstSeen:         now,
		availableCommands: cloneCommands(reg.Commands),
		runningCommands:   make(map[string]int),
	}
	if stream != nil {
		agent.attachStream(stream)
	}

	m.agents[agent.Name] = agent
	m.agentsByUUID[agent.UUID] = agent
}

// ReloadAgent requests an online agent to reconnect and fetch fresh config.
func (m *Manager) ReloadAgent(uuid string) error {
	m.agentsLock.RLock()
	agent, exists := m.agentsByUUID[uuid]
	m.agentsLock.RUnlock()
	if !exists || agent == nil || agent.Status() != StatusConnected {
		return nil
	}
	return agent.sendLocked(&proto.CommandMessage{Type: "reload_config"})
}

// DisconnectAgent forces an online agent to disconnect and removes it from memory.
func (m *Manager) DisconnectAgent(uuid string) error {
	m.agentsLock.Lock()
	agent, exists := m.agentsByUUID[uuid]
	if !exists {
		m.agentsLock.Unlock()
		return nil
	}

	name := agent.Name
	delete(m.agentsByUUID, uuid)
	delete(m.agents, name)
	m.agentsLock.Unlock()

	// Best effort: an offline agent simply has no stream to receive it.
	_ = agent.sendLocked(&proto.CommandMessage{Type: "disconnect"})

	return nil
}

// RemoveAgent removes an agent from in-memory manager state.
func (m *Manager) RemoveAgent(uuid string) {
	m.agentsLock.Lock()
	defer m.agentsLock.Unlock()

	agent, exists := m.agentsByUUID[uuid]
	if !exists {
		return
	}

	delete(m.agentsByUUID, uuid)
	delete(m.agents, agent.Name)
}

// RegisterAgentStream attaches an active stream for the specified UUID.
func (m *Manager) RegisterAgentStream(uuid string, stream proto.AgentService_StreamCommandsServer) (*Agent, error) {
	m.agentsLock.Lock()
	defer m.agentsLock.Unlock()

	agent, exists := m.agentsByUUID[uuid]
	if !exists {
		return nil, fmt.Errorf("agent not registered: %s", uuid)
	}

	agent.attachStream(stream)
	m.agents[agent.Name] = agent

	return agent, nil
}

// UnregisterAgentStream marks agent as disconnected if stream is still its live
// stream. It takes the agent pointer returned by RegisterAgentStream rather than
// looking the UUID up again, so cleanup still runs (and releases commands
// waiting on the stream) when the agent was deleted from the manager while
// connected.
func (m *Manager) UnregisterAgentStream(agent *Agent, stream proto.AgentService_StreamCommandsServer) {
	if agent == nil {
		return
	}
	agent.detachStream(stream)
}

// Status returns the current status of the agent
func (a *Agent) Status() Status {
	a.statusLock.RLock()
	defer a.statusLock.RUnlock()
	return a.status
}

// reserveCommandSlot enforces a command's server-side concurrency limit
// (maximum_queue; a plugin may override it).
func (a *Agent) reserveCommandSlot(commandName string, maximumQueue int, pluginName string) error {
	if pluginName != "" {
		if hasOverride, overrideQueue := plugin.GetPluginMaximumQueue(pluginName); hasOverride {
			maximumQueue = overrideQueue
		}
	}
	if maximumQueue <= 0 {
		return nil
	}

	a.runningLock.Lock()
	defer a.runningLock.Unlock()
	if a.runningCommands == nil {
		a.runningCommands = make(map[string]int)
	}
	current := a.runningCommands[commandName]
	if current >= maximumQueue {
		return fmt.Errorf("execution limit reached for command '%s' (%d/%d)", commandName, current, maximumQueue)
	}
	a.runningCommands[commandName] = current + 1
	return nil
}

func (a *Agent) releaseCommandSlot(commandName string) {
	a.runningLock.Lock()
	defer a.runningLock.Unlock()
	current, ok := a.runningCommands[commandName]
	if !ok {
		return
	}
	if current <= 1 {
		delete(a.runningCommands, commandName)
		return
	}
	a.runningCommands[commandName] = current - 1
}

// GetAgents returns a list of all agents with their status and details.
func (m *Manager) GetAgents() []map[string]any {
	names, agents := m.getSortedAgents()
	result := make([]map[string]any, len(names))
	for i := range names {
		result[i] = agents[i]
	}
	return result
}

// GetAgentGroups returns all agents organized by groups.
func (m *Manager) GetAgentGroups() []map[string]any {
	names, agents := m.getSortedAgents()
	// Groups appear in the order of their first agent, so dragging an agent to
	// the top also moves its group up.
	groups := make(map[string][]map[string]any)
	groupNames := make([]string, 0)
	for i := range names {
		agentInfo := agents[i]
		groupName, _ := agentInfo["details"].(map[string]any)["group"].(string)
		if groupName == "" {
			groupName = "Default"
		}
		if _, seen := groups[groupName]; !seen {
			groupNames = append(groupNames, groupName)
		}
		groups[groupName] = append(groups[groupName], agentInfo)
	}

	result := make([]map[string]any, 0, len(groupNames))
	for _, groupName := range groupNames {
		result = append(result, map[string]any{
			"name":   groupName,
			"agents": groups[groupName],
		})
	}
	return result
}

// GetAgentCommands returns the available commands for a specific agent.
func (m *Manager) GetAgentCommands(agentName string) []validator.CommandDetail {
	m.agentsLock.RLock()
	agent, exists := m.agents[agentName]
	m.agentsLock.RUnlock()
	if !exists {
		return []validator.CommandDetail{}
	}

	agent.commandsLock.RLock()
	defer agent.commandsLock.RUnlock()

	commands := make([]validator.CommandDetail, len(agent.availableCommands))
	for i, cmd := range agent.availableCommands {
		commands[i] = validator.CommandDetail{
			Name:         cmd.Name,
			IgnoreTarget: cmd.IgnoreTarget,
		}
	}
	return commands
}

// AgentStatusLite is the minimal per-agent status used by the Status page.
type AgentStatusLite struct {
	UUID   string
	Name   string
	Group  string
	Online bool
}

// GetAgentStatusList returns a lightweight status row per agent. It avoids the
// full per-agent map (command arrays, formatted timestamps, etc.) that GetAgents
// builds, which matters when the Status page polls every few seconds at scale.
func (m *Manager) GetAgentStatusList() []AgentStatusLite {
	m.agentsLock.RLock()
	defer m.agentsLock.RUnlock()

	names := make([]string, 0, len(m.agents))
	for name := range m.agents {
		names = append(names, name)
	}
	m.sortNamesLocked(names)

	list := make([]AgentStatusLite, 0, len(names))
	for _, name := range names {
		agent := m.agents[name]
		list = append(list, AgentStatusLite{
			UUID:   agent.UUID,
			Name:   name,
			Group:  agent.Group,
			Online: agent.Status() == StatusConnected,
		})
	}
	return list
}

// GetAgentStats returns statistics about agents.
func (m *Manager) GetAgentStats() map[string]any {
	m.agentsLock.RLock()
	defer m.agentsLock.RUnlock()

	online := 0
	offline := 0
	for _, agent := range m.agents {
		if agent.Status() == StatusConnected {
			online++
		} else {
			offline++
		}
	}

	return map[string]any{
		"total":   len(m.agents),
		"online":  online,
		"offline": offline,
	}
}

// GetCommandConfigInternal returns the command configuration for a specific agent and command.
func (m *Manager) GetCommandConfigInternal(agentName, commandName string) (config.CommandInfo, bool) {
	return m.getCommandConfig(agentName, commandName)
}

func (m *Manager) buildAgentInfo(name string, agent *Agent) map[string]any {
	frontendStatus := 0
	if agent.Status() == StatusConnected {
		frontendStatus = 1
	}

	agent.commandsLock.RLock()
	commands := make([]map[string]any, len(agent.availableCommands))
	for i, cmd := range agent.availableCommands {
		// This is served to anonymous visitors, so it deliberately omits the
		// command template: the agent's command lines (paths, flags, internal
		// tooling) are operator configuration, not public information. The
		// EFFECTIVE ignore_target is reported so the frontend gates the target
		// input correctly.
		commands[i] = map[string]any{
			"name":          cmd.Name,
			"ignore_target": EffectiveIgnoreTarget(cmd),
		}
	}
	agent.commandsLock.RUnlock()

	return map[string]any{
		"uuid":     agent.UUID,
		"name":     name,
		"status":   frontendStatus,
		"commands": commands,
		"details": map[string]any{
			"location":    agent.Details.Location,
			"datacenter":  agent.Details.Datacenter,
			"test_ip":     agent.Details.TestIP,
			"description": agent.Details.Description,
			"group":       agent.Group,
		},
		"connection_info": m.connectionInfo(agent),
	}
}

func (m *Manager) connectionInfo(agent *Agent) map[string]any {
	agent.statusLock.RLock()
	firstSeen, lastConnected := agent.firstSeen, agent.lastConnected
	agent.statusLock.RUnlock()
	return map[string]any{
		"first_seen":       firstSeen.Format("2006-01-02 15:04:05"),
		"last_connected":   lastConnected.Format("2006-01-02 15:04:05"),
		"offline_duration": m.calculateOfflineDuration(agent, lastConnected),
	}
}

func (m *Manager) calculateOfflineDuration(agent *Agent, lastConnected time.Time) string {
	if agent.Status() == StatusConnected {
		return ""
	}

	duration := time.Since(lastConnected)
	switch {
	case duration < time.Minute:
		return "Just offline"
	case duration < time.Hour:
		return fmt.Sprintf("Offline %d minutes ago", int(duration.Minutes()))
	case duration < 24*time.Hour:
		return fmt.Sprintf("Offline %d hours ago", int(duration.Hours()))
	default:
		return fmt.Sprintf("Offline %d days ago", int(duration.Hours()/24))
	}
}

func (m *Manager) getSortedAgents() ([]string, []map[string]any) {
	m.agentsLock.RLock()
	defer m.agentsLock.RUnlock()

	names := make([]string, 0, len(m.agents))
	for name := range m.agents {
		names = append(names, name)
	}
	m.sortNamesLocked(names)

	agents := make([]map[string]any, 0, len(names))
	for i, name := range names {
		if agent, exists := m.agents[name]; exists {
			info := m.buildAgentInfo(name, agent)
			info["sort_index"] = i
			agents = append(agents, info)
		}
	}

	return names, agents
}

// SetAgentOrder replaces the display order with the given UUIDs (first = top).
// Every agent list the manager serves (looking-glass nodes, status, probes)
// follows it.
func (m *Manager) SetAgentOrder(uuids []string) {
	order := make(map[string]int, len(uuids))
	for i, uuid := range uuids {
		if _, dup := order[uuid]; !dup {
			order[uuid] = i
		}
	}
	m.agentsLock.Lock()
	m.order = order
	m.agentsLock.Unlock()
}

// rankLocked returns an agent's position in the operator-defined order, or a
// value after every ranked agent when it has none. Callers hold agentsLock.
func (m *Manager) rankLocked(agent *Agent) int {
	if agent != nil {
		if r, ok := m.order[agent.UUID]; ok {
			return r
		}
	}
	return len(m.order)
}

// sortNamesLocked sorts agent names by display order, then by name. Callers
// hold agentsLock.
func (m *Manager) sortNamesLocked(names []string) {
	sort.SliceStable(names, func(i, j int) bool {
		ri, rj := m.rankLocked(m.agents[names[i]]), m.rankLocked(m.agents[names[j]])
		if ri != rj {
			return ri < rj
		}
		return names[i] < names[j]
	})
}

func (m *Manager) handleCommandOutputProto(msg *proto.CommandMessage) {
	if msg.CommandID == "" {
		return
	}
	m.outputHandlersLock.RLock()
	sink, exists := m.outputHandlers[msg.CommandID]
	m.outputHandlersLock.RUnlock()
	if !exists {
		return // nobody is waiting (stopped, client gone, or a stale command)
	}
	sink.push(msg) // never blocks the agent's receive loop
}

func (m *Manager) getCommandConfig(agentName, commandName string) (config.CommandInfo, bool) {
	agent := m.getAgent(agentName)
	if agent == nil {
		return config.CommandInfo{}, false
	}
	return agent.commandConfig(commandName)
}

func (m *Manager) getAgent(name string) *Agent {
	m.agentsLock.RLock()
	defer m.agentsLock.RUnlock()
	return m.agents[name]
}

func cloneCommands(commands []config.CommandInfo) []config.CommandInfo {
	result := make([]config.CommandInfo, len(commands))
	copy(result, commands)
	return result
}

// AgentState reports whether an agent with this name is registered and whether
// it currently has a live stream. It is the cheap check used before dispatching
// a command (GetAgents builds the full per-agent document).
func (m *Manager) AgentState(name string) (found, online bool) {
	agent := m.getAgent(name)
	if agent == nil {
		return false, false
	}
	return true, agent.Status() == StatusConnected
}
