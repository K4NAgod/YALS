import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Agent, AgentCommand, AgentConfigPayload, AgentConfigRecord, CommandResponse, CommandType, AgentGroupData, CommandConfig, ControlSessionResponse, IPVersion, RuntimeSettings, PluginInfo, StatusItem, ProbeRow, ProbeSeriesPoint, ProbeConfigPayload } from '../types/yals';

interface UseYalsClientOptions {
  maxReconnectAttempts?: number;
  reconnectDelay?: number;
  // How often the looking glass refreshes the node list (online/offline).
  nodeRefreshInterval?: number;
}

// CommandError carries the output produced before a command failed, so the UI
// can keep showing it alongside the error.
export class CommandError extends Error {
  output: string;
  constructor(message: string, output: string) {
    super(message);
    this.name = 'CommandError';
    this.output = output;
  }
}

// SessionExpiredError is thrown by control-plane calls when the server rejects
// the session token (expired, logged out elsewhere, or the server restarted).
export class SessionExpiredError extends Error {
  constructor() {
    super('Your session has expired. Please sign in again.');
    this.name = 'SessionExpiredError';
  }
}

// createSessionId generates a session id entirely on the client. The session id
// is just a per-tab correlation token (used to build command ids and to target
// stop requests), so there is no need for a server round-trip to mint it. Uses
// the CSPRNG-backed crypto.randomUUID when available, with a getRandomValues
// fallback for non-secure-context dev environments.
const createSessionId = (): string => {
  const uuid = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  return `session_${uuid}`;
};

const SESSION_KEY = 'yals_session_id';
const CONTROL_TOKEN_KEY = 'yals_control_token';

const readSession = (key: string): string | null => {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
};

const writeSession = (key: string, value: string | null) => {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // sessionStorage unavailable (privacy mode); in-memory state still works.
  }
};

// getSessionId returns this tab's session id, creating it on first use.
const getSessionId = (): string => {
  let sid = readSession(SESSION_KEY);
  if (!sid) {
    sid = createSessionId();
    writeSession(SESSION_KEY, sid);
  }
  return sid;
};

// buildCommandId mirrors the server's command id (command-target-agent-session)
// so the UI can address one running execution for Stop.
export const buildCommandId = (command: string, target: string, agent: string) =>
  `${command}-${target}-${agent}-${getSessionId()}`;

// How long Stop waits for the server to confirm before abandoning the stream.
const STOP_FALLBACK_MS = 4000;

const readErrorText = async (response: Response, fallback: string): Promise<string> => {
  try {
    const text = (await response.text()).trim();
    return text || fallback;
  } catch {
    return fallback;
  }
};

const defaultRuntimeSettings: RuntimeSettings = {
  grpc: {
    ping_interval: 30,
    pong_wait: 60
  },
  rate_limit: {
    enabled: true,
    max_commands: 10,
    time_window: 60
  }
};

export const useYalsClient = (options: UseYalsClientOptions = {}) => {
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [groups, setGroups] = useState<AgentGroupData>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  const [appConfig, setAppConfig] = useState<{ version: string; config: Record<string, string> } | null>(null);
  const [activeCommands, setActiveCommands] = useState<Set<string>>(new Set());
  const [streamingOutputs, setStreamingOutputs] = useState<Map<string, string>>(new Map());
  const [controlToken, setControlToken] = useState<string | null>(() => readSession(CONTROL_TOKEN_KEY));
  const [isControlAuthenticated, setIsControlAuthenticated] = useState<boolean>(() => !!readSession(CONTROL_TOKEN_KEY));
  const [managedAgents, setManagedAgents] = useState<AgentConfigRecord[]>([]);
  const [availablePlugins, setAvailablePlugins] = useState<PluginInfo[]>([]);
  const [nodeStatuses, setNodeStatuses] = useState<Map<string, boolean>>(new Map());
  const [runtimeSettings, setRuntimeSettings] = useState<RuntimeSettings>(defaultRuntimeSettings);

  const reconnectAttemptsRef = useRef(0);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const stopRequestedRef = useRef<Set<string>>(new Set());

  const {
    maxReconnectAttempts = 10,
    reconnectDelay = 1000,
    nodeRefreshInterval = 30000
  } = options;

  const isControlPage = window.location.pathname === '/control.html' || window.location.pathname === '/control';

  // The command list is derived from the selected agent rather than mirrored
  // into separate state, so it can never drift out of sync.
  const commands = useMemo<CommandConfig[]>(() => {
    const agent = agents.find((item) => item.name === selectedAgent);
    const agentCommands = (agent?.commands as AgentCommand[] | undefined) || [];
    return agentCommands.map((cmd) => ({
      name: cmd.name,
      template: '',
      use_plugin: cmd.use_plugin,
      ignore_target: cmd.ignore_target || false,
      maxmium_queue: cmd.maxmium_queue
    }));
  }, [agents, selectedAgent]);

  const fetchNodesData = useCallback(async () => {
    const params = new URLSearchParams({ session_id: getSessionId() });
    const response = await fetch(`/api/node?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch nodes: ${response.status}`);
    }

    const data = await response.json();
    setAppConfig({
      version: data.version,
      config: {
        agents_total: String(data.total_nodes ?? 0),
        agents_online: String(data.online_nodes ?? 0),
        agents_offline: String(data.offline_nodes ?? 0)
      }
    });

    setGroups(data.groups || []);

    const allAgents: Agent[] = [];
    if (Array.isArray(data.groups)) {
      data.groups.forEach((group: { agents?: Agent[] }) => {
        if (Array.isArray(group.agents)) {
          allAgents.push(...group.agents);
        }
      });
    }
    setAgents(allAgents);

    // Select a node on first load, and re-select if the chosen node vanished
    // (deleted or renamed in the control panel).
    setSelectedAgent((current) => {
      if (current && allAgents.some((agent) => agent.name === current)) return current;
      const preferred = allAgents.find((agent) => agent.status === 1) || allAgents[0];
      return preferred ? preferred.name : null;
    });
  }, []);

  const connect = useCallback(async (): Promise<void> => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    setIsConnecting(true);
    try {
      await fetchNodesData();
      setIsConnected(true);
      setConnectionError(null);
      reconnectAttemptsRef.current = 0;
    } catch (error) {
      console.error('YALS: Connection error:', error);
      setIsConnected(false);
      setConnectionError('Unable to reach the server. Retrying…');
      if (reconnectAttemptsRef.current < maxReconnectAttempts) {
        reconnectAttemptsRef.current++;
        const delay = Math.min(30000, reconnectDelay * Math.pow(1.5, reconnectAttemptsRef.current - 1));
        reconnectTimeoutRef.current = setTimeout(() => { void connect(); }, delay);
      } else {
        setConnectionError('Unable to reach the server. Please reload the page.');
      }
    } finally {
      setIsConnecting(false);
    }
  }, [fetchNodesData, maxReconnectAttempts, reconnectDelay]);

  useEffect(() => () => {
    if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
  }, []);

  // Keep the node list fresh (online/offline changes) while the page is
  // visible; refresh immediately when the tab becomes visible again.
  useEffect(() => {
    if (!isConnected) return;
    const refresh = () => {
      if (document.visibilityState === 'visible') {
        fetchNodesData().catch(() => {
          // Transient failure: keep the last known list.
        });
      }
    };
    const id = setInterval(refresh, nodeRefreshInterval);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [fetchNodesData, isConnected, nodeRefreshInterval]);

  const clearAllStreamingOutputs = useCallback(() => {
    setStreamingOutputs(new Map());
  }, []);

  const finishCommand = useCallback((commandId: string) => {
    abortControllersRef.current.delete(commandId);
    stopRequestedRef.current.delete(commandId);
    setActiveCommands((prev) => {
      if (!prev.has(commandId)) return prev;
      const next = new Set(prev);
      next.delete(commandId);
      return next;
    });
  }, []);

  // stopCommand asks the server to stop the command. The server then completes
  // the output stream with a "stopped" event, which settles executeCommand. If
  // that confirmation does not arrive (network trouble), the stream is aborted.
  const stopCommand = useCallback(async (commandId: string) => {
    stopRequestedRef.current.add(commandId);
    // Capture this run's controller: a re-run with the same id must not be
    // aborted by this stop's fallback timer.
    const controller = abortControllersRef.current.get(commandId);
    const params = new URLSearchParams({ session_id: getSessionId() });
    try {
      await fetch(`/api/stop?${params.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command_id: commandId })
      });
    } catch (error) {
      console.error('Failed to stop command:', error);
    }
    setTimeout(() => controller?.abort(), STOP_FALLBACK_MS);
  }, []);

  const executeCommand = useCallback(async (command: CommandType, target: string, ipVersion: IPVersion = 'auto'): Promise<{ response: CommandResponse; realCommandId: string }> => {
    if (!isConnected) {
      throw new Error('Not connected to server');
    }
    if (!selectedAgent) {
      throw new Error('No node selected');
    }

    const commandConfig = commands.find((cmd) => cmd.name === command);
    const requiresTarget = !commandConfig?.ignore_target;
    const trimmedTarget = requiresTarget ? target.trim() : '';
    if (requiresTarget && !trimmedTarget) {
      throw new Error('Target cannot be empty');
    }

    const agentName = selectedAgent;
    const commandId = buildCommandId(command, trimmedTarget, agentName);
    if (abortControllersRef.current.has(commandId)) {
      throw new Error('This command is already running');
    }

    const abortController = new AbortController();
    abortControllersRef.current.set(commandId, abortController);
    setActiveCommands((prev) => new Set(prev).add(commandId));
    setStreamingOutputs((prev) => new Map(prev).set(commandId, ''));

    let output = '';
    const publish = () => setStreamingOutputs((prev) => new Map(prev).set(commandId, output));
    const buildResponse = (success: boolean, stopped: boolean, error?: string): CommandResponse => ({
      success,
      command,
      target: trimmedTarget,
      agent: agentName,
      output,
      error,
      timestamp: Date.now(),
      stopped,
      ip_version: ipVersion
    });

    try {
      const params = new URLSearchParams({ session_id: getSessionId() });
      const response = await fetch(`/api/exec?${params.toString()}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream'
        },
        body: JSON.stringify({
          agent: agentName,
          command,
          target: trimmedTarget,
          ip_version: ipVersion
        }),
        signal: abortController.signal
      });

      if (!response.ok) {
        throw new CommandError(await readErrorText(response, `Request failed (HTTP ${response.status})`), output);
      }
      if (!response.body) {
        throw new CommandError('The server returned an empty response', output);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;

        // Accumulate into a buffer and only process complete lines. A single
        // reader.read() may split an SSE frame across chunk boundaries, so the
        // trailing partial line is kept until the next read completes it.
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        let changed = false;
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue; // blank lines and ": keepalive" comments
          let message: { type?: string; output?: string; error?: string; success?: boolean; stopped?: boolean };
          try {
            message = JSON.parse(line.substring(6));
          } catch (error) {
            console.error('Failed to parse SSE message:', error);
            continue;
          }
          switch (message.type) {
            case 'output':
              output = message.output || '';
              changed = true;
              break;
            case 'append':
              output += message.output || '';
              changed = true;
              break;
            case 'error':
              if (message.error) {
                output += (output && !output.endsWith('\n') ? '\n' : '') + message.error;
                changed = true;
              }
              break;
            case 'complete': {
              if (changed) publish();
              if (message.success || message.stopped) {
                return { response: buildResponse(true, !!message.stopped), realCommandId: commandId };
              }
              throw new CommandError(message.error || 'Command execution failed', output);
            }
          }
        }
        if (changed) publish();
      }

      // The stream ended without a completion event (server restarted, proxy
      // cut the connection, ...).
      if (stopRequestedRef.current.has(commandId)) {
        return { response: buildResponse(true, true), realCommandId: commandId };
      }
      throw new CommandError('Connection to the server was lost before the command finished', output);
    } catch (error) {
      if (abortController.signal.aborted && stopRequestedRef.current.has(commandId)) {
        return { response: buildResponse(true, true), realCommandId: commandId };
      }
      if (error instanceof CommandError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new CommandError(message || 'Command execution failed', output);
    } finally {
      finishCommand(commandId);
    }
  }, [commands, finishCommand, isConnected, selectedAgent]);

  // ---- Control plane ----

  const logoutControl = useCallback(() => {
    const token = controlToken || readSession(CONTROL_TOKEN_KEY);
    writeSession(CONTROL_TOKEN_KEY, null);
    setControlToken(null);
    setIsControlAuthenticated(false);
    if (token) {
      // Invalidate the session server-side too; best effort.
      fetch('/api/control/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      }).catch(() => {});
    }
  }, [controlToken]);

  // controlFetch performs an authenticated control-plane request. A 401 means
  // the session is gone: the local session is cleared (which returns the UI to
  // the login screen) and SessionExpiredError is thrown.
  const controlFetch = useCallback(async (path: string, init: RequestInit = {}): Promise<Response> => {
    const token = controlToken || readSession(CONTROL_TOKEN_KEY);
    const headers = new Headers(init.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    const response = await fetch(path, { ...init, headers, cache: 'no-store' });
    if (response.status === 401) {
      writeSession(CONTROL_TOKEN_KEY, null);
      setControlToken(null);
      setIsControlAuthenticated(false);
      throw new SessionExpiredError();
    }
    return response;
  }, [controlToken]);

  const loginControl = useCallback(async (password: string) => {
    const response = await fetch('/api/control/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });

    if (!response.ok) {
      if (response.status === 401) throw new Error('Incorrect password');
      throw new Error(await readErrorText(response, 'Sign-in failed'));
    }

    const data = await response.json() as ControlSessionResponse;
    if (!data.token) {
      throw new Error('Sign-in failed');
    }

    writeSession(CONTROL_TOKEN_KEY, data.token);
    setControlToken(data.token);
    setIsControlAuthenticated(true);
    return data;
  }, []);

  const validateControlSession = useCallback(async () => {
    const token = controlToken || readSession(CONTROL_TOKEN_KEY);
    if (!token) {
      setIsControlAuthenticated(false);
      return false;
    }
    try {
      const response = await controlFetch('/api/control/session');
      if (!response.ok) throw new Error(String(response.status));
      setIsControlAuthenticated(true);
      return true;
    } catch {
      writeSession(CONTROL_TOKEN_KEY, null);
      setControlToken(null);
      setIsControlAuthenticated(false);
      return false;
    }
  }, [controlFetch, controlToken]);

  const listManagedAgents = useCallback(async () => {
    const response = await controlFetch('/api/control/agents');
    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to load agents'));
    }
    const data = await response.json() as AgentConfigRecord[];
    setManagedAgents(data);
    return data;
  }, [controlFetch]);

  const listPlugins = useCallback(async () => {
    const response = await controlFetch('/api/control/plugins');
    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to load plugins'));
    }
    const data = await response.json() as PluginInfo[];
    setAvailablePlugins(data);
    return data;
  }, [controlFetch]);

  // Best-effort live online status for the control panel agent table. Reuses the
  // public node endpoint and maps agent name -> online. On any failure the map is
  // left as is and the table simply shows an unknown status.
  const fetchAgentStatuses = useCallback(async () => {
    const params = new URLSearchParams({ session_id: getSessionId() });
    const response = await fetch(`/api/node?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch node statuses: ${response.status}`);
    }

    const data = await response.json();
    const statuses = new Map<string, boolean>();
    if (Array.isArray(data.groups)) {
      data.groups.forEach((group: { agents?: Agent[] }) => {
        (group.agents || []).forEach((agent) => {
          statuses.set(agent.name, agent.status === 1);
        });
      });
    }
    setNodeStatuses(statuses);
    return statuses;
  }, []);

  const publicGet = useCallback(async <T,>(path: string, extra: Record<string, string> = {}, what = 'data'): Promise<T> => {
    const params = new URLSearchParams({ session_id: getSessionId(), ...extra });
    const response = await fetch(`${path}?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${what} (HTTP ${response.status})`);
    }
    return await response.json() as T;
  }, []);

  const fetchStatus = useCallback(
    () => publicGet<StatusItem[]>('/api/status', {}, 'status'),
    [publicGet]
  );

  const fetchProbesMeta = useCallback(
    () => publicGet<{ agents: string[] }>('/api/probes/meta', {}, 'probe agents'),
    [publicGet]
  );

  const fetchProbes = useCallback(
    (agent: string, window: string) => publicGet<{ agent: string; rows: ProbeRow[] }>('/api/probes', { agent, window }, 'probes'),
    [publicGet]
  );

  const fetchProbeSeries = useCallback(
    (agent: string, target: string, window: string) => publicGet<{ points: ProbeSeriesPoint[] }>('/api/probes/series', { agent, target, window }, 'probe series'),
    [publicGet]
  );

  const fetchProbeTargets = useCallback(async (): Promise<ProbeConfigPayload> => {
    const response = await controlFetch('/api/control/targets');
    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to load probe targets'));
    }
    return await response.json() as ProbeConfigPayload;
  }, [controlFetch]);

  const saveProbeTargets = useCallback(async (payload: ProbeConfigPayload): Promise<ProbeConfigPayload> => {
    const response = await controlFetch('/api/control/targets', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to save probe targets'));
    }
    return await response.json() as ProbeConfigPayload;
  }, [controlFetch]);

  const fetchRuntimeSettings = useCallback(async () => {
    const response = await controlFetch('/api/control/runtime');
    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to load runtime settings'));
    }
    const data = await response.json() as RuntimeSettings;
    setRuntimeSettings(data);
    return data;
  }, [controlFetch]);

  const saveRuntimeSettings = useCallback(async (payload: RuntimeSettings) => {
    const response = await controlFetch('/api/control/runtime', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to save runtime settings'));
    }
    const data = await response.json() as RuntimeSettings;
    setRuntimeSettings(data);
    return data;
  }, [controlFetch]);

  const saveManagedAgent = useCallback(async (payload: AgentConfigPayload) => {
    const isUpdate = !!payload.uuid;
    const url = isUpdate
      ? `/api/control/agents/${encodeURIComponent(payload.uuid!)}`
      : '/api/control/agents';

    const response = await controlFetch(url, {
      method: isUpdate ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to save agent'));
    }

    const data = await response.json() as AgentConfigRecord;
    await listManagedAgents();
    return data;
  }, [controlFetch, listManagedAgents]);

  const saveAgentOrder = useCallback(async (order: string[]) => {
    const response = await controlFetch('/api/control/agents/order', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order })
    });
    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to save order'));
    }
    await listManagedAgents();
  }, [controlFetch, listManagedAgents]);

  const deleteManagedAgent = useCallback(async (uuid: string) => {
    const response = await controlFetch(`/api/control/agents/${encodeURIComponent(uuid)}`, {
      method: 'DELETE'
    });
    if (!response.ok) {
      throw new Error(await readErrorText(response, 'Failed to delete agent'));
    }
    await listManagedAgents();
  }, [controlFetch, listManagedAgents]);

  useEffect(() => {
    // Only validate a stored control session here. Loading the control-plane
    // data is the ControlPanel's job once isControlAuthenticated flips true.
    // The state updates happen once /api/control/session answers (or, with no
    // stored token, confirm the initial signed-out state), so this does not
    // cause a cascading render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (isControlPage) void validateControlSession();
    // Validate once on mount; later 401s are handled by controlFetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    isConnected,
    isConnecting,
    connectionError,
    groups,
    agents,
    selectedAgent,
    activeCommands,
    streamingOutputs,
    appConfig,
    commands,
    connect,
    executeCommand,
    setSelectedAgent,
    clearAllStreamingOutputs,
    stopCommand,
    isControlAuthenticated,
    managedAgents,
    availablePlugins,
    nodeStatuses,
    runtimeSettings,
    loginControl,
    logoutControl,
    validateControlSession,
    listManagedAgents,
    listPlugins,
    fetchAgentStatuses,
    fetchStatus,
    fetchProbes,
    fetchProbeSeries,
    fetchProbesMeta,
    fetchProbeTargets,
    saveProbeTargets,
    fetchRuntimeSettings,
    saveRuntimeSettings,
    saveManagedAgent,
    saveAgentOrder,
    deleteManagedAgent
  };
};
