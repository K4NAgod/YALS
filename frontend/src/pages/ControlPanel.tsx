import { useCallback, useEffect, useRef, useState } from 'react';
import { Plus, Save, Trash2, Server, Settings, ChevronUp, ChevronDown, LogOut, Pencil, X, Activity, House, Download, Copy, Check, GripVertical, Sun, Moon, Lock, CircleExclamationPoint, CircleCheck } from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { ThemeToggle } from '../components/ThemeToggle';
import { useTheme } from '../hooks/useTheme';
import { SessionExpiredError, useYalsClient } from '../hooks/useYalsClient';
import { usePolling } from '../hooks/usePolling';
import { copyToClipboard } from '../utils/clipboard';
import { AgentCommand, AgentConfigPayload, AgentConfigRecord, RuntimeSettings, ProbeTarget } from '../types/yals';
import { getErrorMessage } from '../utils/error';

const createEmptyAgent = (): AgentConfigPayload => ({
  token: '',
  name: '',
  group: '',
  details: {
    location: '',
    datacenter: '',
    test_ip: '',
    description: ''
  },
  commands: [
    {
      name: 'ping',
      template: 'ping -c 4',
      ignore_target: false,
      maxmium_queue: 0
    }
  ]
});

// Field renders a labelled form control; the label wraps the control so the
// two are associated without needing ids.
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

// Probe target rows carry a client-only id so React keys stay stable while rows
// are added/removed (index keys made inputs swap values on removal).
type TargetRow = ProbeTarget & { _id: number };
let targetSeq = 0;
const toRows = (targets: ProbeTarget[]): TargetRow[] => targets.map((t) => ({ ...t, _id: ++targetSeq }));
const fromRows = (rows: TargetRow[]): ProbeTarget[] =>
  rows.map((t) => ({
    name: t.name.trim(),
    ip: t.ip.trim(),
    location: t.location.trim(),
    isp: t.isp.trim(),
    protocol: t.protocol,
    port: t.protocol.toUpperCase() === 'TCP' ? t.port : 0,
  }));

function Notice({ kind, children, onDismiss }: { kind: 'error' | 'success'; children: React.ReactNode; onDismiss?: () => void }) {
  const Icon = kind === 'error' ? CircleExclamationPoint : CircleCheck;
  return (
    <div className={`banner banner-compact banner-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      <Icon className="w-4 h-4" aria-hidden="true" />
      <span className="flex-1">{children}</span>
      {onDismiss && (
        <button type="button" className="row-action -my-1 -mr-1" onClick={onDismiss} aria-label="Dismiss">
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

function getCommandMode(command: AgentCommand): 'shell' | 'plugin' {
  return command.use_plugin ? 'plugin' : 'shell';
}

// validateAgentForm mirrors the server-side checks so the operator gets
// immediate, precise feedback before a save round-trip. Returns an error message
// or null when the form is valid.
function validateAgentForm(agent: AgentConfigPayload): string | null {
  if (!agent.name.trim()) return 'Agent name is required';
  if (agent.commands.length === 0) return 'At least one command is required';

  const seen = new Set<string>();
  for (let i = 0; i < agent.commands.length; i += 1) {
    const command = agent.commands[i];
    const mode = getCommandMode(command);
    // In plugin mode the command name is the plugin name (no separate name field).
    const name = (mode === 'plugin' ? (command.use_plugin || '') : command.name).trim();
    if (!name) return mode === 'plugin' ? `Command #${i + 1}: select a plugin` : `Command #${i + 1}: name is required`;
    if (seen.has(name)) return `Duplicate command name: ${name}`;
    seen.add(name);

    if (mode === 'shell') {
      const template = (command.template || '').trim();
      if (!template) return `Command "${name}": template is required`;
      if (command.ignore_target && template.includes('{target}')) {
        return `Command "${name}": template uses {target} but "Ignore Target Input" is enabled`;
      }
    }
  }
  return null;
}

// buildInstallCommand returns the one-line installer the operator runs on the
// agent host. It pulls install_agent.sh from the repo and runs it with this
// server's address (derived from the panel's own URL) plus the agent's uuid/token.
// A panel opened over plain http means the server runs with tls: false, so the
// agent must connect without TLS as well.
function buildInstallCommand(uuid: string, token: string): string {
  const secure = window.location.protocol === 'https:';
  const host = window.location.hostname || 'example.com';
  const port = window.location.port || (secure ? '443' : '80');
  const plaintext = secure ? '' : ' --plaintext';
  return `curl -fsSL https://raw.githubusercontent.com/K4NAgod/YALS/refs/heads/main/install_agent.sh | sudo bash -s -- --server-host ${host} --server-port ${port} --uuid ${uuid} --token ${token}${plaintext}`;
}

export function ControlPanel() {
  const {
    isControlAuthenticated,
    managedAgents,
    availablePlugins,
    nodeStatuses,
    runtimeSettings,
    loginControl,
    logoutControl,
    listManagedAgents,
    listPlugins,
    fetchAgentStatuses,
    fetchProbeTargets,
    saveProbeTargets,
    fetchRuntimeSettings,
    saveRuntimeSettings,
    saveManagedAgent,
    saveAgentOrder,
    deleteManagedAgent
  } = useYalsClient();

  const { resolved: themeResolved, toggle: toggleTheme } = useTheme();

  const [controlPassword, setControlPassword] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);
  const [controlMessage, setControlMessage] = useState<string | null>(null);
  const [editingAgent, setEditingAgent] = useState<AgentConfigPayload>(createEmptyAgent());
  // JSON snapshot of the agent as last loaded/saved; differs from editingAgent
  // when the drawer has unsaved changes.
  const [agentSnapshot, setAgentSnapshot] = useState('');
  const [editingRuntime, setEditingRuntime] = useState<RuntimeSettings>(runtimeSettings);
  const [controlView, setControlView] = useState<'agents' | 'settings' | 'monitoring'>('agents');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingTargets, setEditingTargets] = useState<TargetRow[]>([]);
  const [editingInterval, setEditingInterval] = useState(60);
  const [copiedUuid, setCopiedUuid] = useState<string | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const [savingTargets, setSavingTargets] = useState(false);
  const [savingRuntime, setSavingRuntime] = useState(false);
  // Local mirror of managedAgents for optimistic drag-reordering of the table.
  const [localAgents, setLocalAgents] = useState<AgentConfigRecord[]>(managedAgents);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  // Re-sync local copies when their sources change. Done during render (React's
  // "adjust state when a prop changes" pattern) instead of in an effect, so the
  // stale value is never painted.
  const [syncedAgents, setSyncedAgents] = useState(managedAgents);
  if (syncedAgents !== managedAgents) {
    setSyncedAgents(managedAgents);
    setLocalAgents(managedAgents);
  }
  const [syncedRuntime, setSyncedRuntime] = useState(runtimeSettings);
  if (syncedRuntime !== runtimeSettings) {
    setSyncedRuntime(runtimeSettings);
    setEditingRuntime(runtimeSettings);
  }
  // Leaving the authenticated state (logout or expired session) closes the
  // editor, so signing in again never resurrects a stale drawer.
  const [wasAuthenticated, setWasAuthenticated] = useState(isControlAuthenticated);
  if (wasAuthenticated !== isControlAuthenticated) {
    setWasAuthenticated(isControlAuthenticated);
    if (!isControlAuthenticated) {
      setDrawerOpen(false);
      setControlMessage(null);
    }
  }

  // reportError surfaces a failed control-plane call. An expired session has
  // already returned the UI to the login screen; explain why there.
  const reportError = useCallback((error: unknown, fallback: string) => {
    if (error instanceof SessionExpiredError) {
      setSessionNotice(error.message);
      return;
    }
    console.error(error);
    setControlMessage(null);
    setControlError(getErrorMessage(error) || fallback);
  }, []);

  const showError = (message: string) => {
    setControlMessage(null);
    setControlError(message);
  };

  const switchView = (view: typeof controlView) => {
    setControlView(view);
    setControlError(null);
    setControlMessage(null);
  };

  // Refresh online/offline badges while the agents table is visible.
  usePolling(() => {
    fetchAgentStatuses().catch(() => {});
  }, 15000, isControlAuthenticated && controlView === 'agents', false);

  // Single place that loads control-plane data once the session is
  // authenticated. editingRuntime is kept in sync from runtimeSettings above,
  // so it is intentionally not set here.
  useEffect(() => {
    if (!isControlAuthenticated) return;
    listManagedAgents().catch((error) => reportError(error, 'Failed to load agent records'));
    listPlugins().catch((error) => reportError(error, 'Failed to load plugin list'));
    // Best-effort: live online status for the table. Failure is non-fatal.
    fetchAgentStatuses().catch((error) => console.error(error));
    fetchProbeTargets()
      .then((cfg) => {
        setEditingTargets(toRows(cfg.targets || []));
        setEditingInterval(cfg.interval_sec || 60);
      })
      .catch((error) => reportError(error, 'Failed to load probe targets'));
    fetchRuntimeSettings().catch((error) => reportError(error, 'Failed to load runtime settings'));
    // Load once per sign-in; the fetchers are stable for a given session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isControlAuthenticated]);

  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const handleCopyInstall = async (uuid: string, token: string) => {
    if (await copyToClipboard(buildInstallCommand(uuid, token))) {
      setCopiedUuid(uuid);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedUuid(null), 2000);
    }
  };

  const handleControlLogin = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (loggingIn || !controlPassword) return;
    setLoggingIn(true);
    try {
      setControlError(null);
      setSessionNotice(null);
      // loginControl flips isControlAuthenticated; the load effect above then
      // fetches the agents and runtime settings, so we don't fetch them here.
      await loginControl(controlPassword);
      setControlPassword('');
    } catch (error: unknown) {
      setControlError(getErrorMessage(error) || 'Control panel login failed');
    } finally {
      setLoggingIn(false);
    }
  };

  const handleSaveRuntime = async (event: React.FormEvent) => {
    event.preventDefault();
    if (savingRuntime) return;
    const { grpc, rate_limit: rl } = editingRuntime;
    const bad = (v: number, min: number, max: number) => !Number.isInteger(v) || v < min || v > max;
    if (bad(grpc.ping_interval, 5, 3600)) return showError('Keepalive ping interval must be 5–3600 seconds');
    if (bad(grpc.pong_wait, 1, 3600)) return showError('Keepalive timeout must be 1–3600 seconds');
    if (bad(rl.max_commands, 1, 10000)) return showError('Max commands must be 1–10000');
    if (bad(rl.time_window, 1, 86400)) return showError('Rate-limit window must be 1–86400 seconds');
    setSavingRuntime(true);
    try {
      setControlError(null);
      const saved = await saveRuntimeSettings(editingRuntime);
      setEditingRuntime(saved);
      setControlMessage('Runtime settings saved. Rate-limit changes apply immediately; gRPC keepalive changes take effect after a server restart.');
    } catch (error: unknown) {
      reportError(error, 'Failed to save runtime settings');
    } finally {
      setSavingRuntime(false);
    }
  };

  const addTarget = () =>
    setEditingTargets((prev) => [...prev, { _id: ++targetSeq, ip: '', name: '', location: '', isp: '', protocol: 'ICMP', port: 0 }]);
  const updateTarget = (id: number, patch: Partial<ProbeTarget>) =>
    setEditingTargets((prev) => prev.map((t) => (t._id === id ? { ...t, ...patch } : t)));
  const removeTarget = (row: TargetRow) => {
    const name = row.name.trim();
    if (name && !window.confirm(`Remove probe target "${name}"? Its history is deleted when you save.`)) return;
    setEditingTargets((prev) => prev.filter((t) => t._id !== row._id));
  };

  const handleSaveTargets = async () => {
    if (savingTargets) return;
    if (!Number.isInteger(editingInterval) || editingInterval < 10 || editingInterval > 3600) {
      return showError('Probe interval must be a whole number between 10 and 3600 seconds');
    }
    const targets = fromRows(editingTargets);
    const names = new Set<string>();
    for (const t of targets) {
      if (!t.name) return showError('Every probe target needs a name');
      if (names.has(t.name)) return showError(`Duplicate target name: ${t.name}`);
      names.add(t.name);
      if (!t.ip) return showError(`Target "${t.name}": IP or hostname is required`);
      if (t.protocol.toUpperCase() === 'TCP' && (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535)) {
        return showError(`Target "${t.name}": TCP requires a port between 1 and 65535`);
      }
    }
    setSavingTargets(true);
    try {
      setControlError(null);
      const saved = await saveProbeTargets({ interval_sec: editingInterval, targets });
      setEditingTargets(toRows(saved.targets || []));
      setEditingInterval(saved.interval_sec || 60);
      setControlMessage('Probe targets saved and pushed to agents.');
    } catch (error: unknown) {
      reportError(error, 'Failed to save probe targets');
    } finally {
      setSavingTargets(false);
    }
  };

  const updateCommand = (index: number, patch: Partial<AgentCommand>) => {
    setEditingAgent((prev) => {
      const commandsCopy = [...prev.commands];
      commandsCopy[index] = { ...commandsCopy[index], ...patch };
      return { ...prev, commands: commandsCopy };
    });
  };

  const setCommandMode = (index: number, nextMode: 'shell' | 'plugin') => {
    setEditingAgent((prev) => {
      const commandsCopy = [...prev.commands];
      const current = commandsCopy[index];
      if (getCommandMode(current) === nextMode) return prev;
      // A shell template and a plugin name are not interchangeable, so switching
      // modes does not carry the value over. Entering plugin mode preselects the
      // first plugin and uses its name as the command name (no separate name field).
      const firstPlugin = availablePlugins[0]?.name || '';
      commandsCopy[index] = nextMode === 'plugin'
        ? { ...current, template: '', use_plugin: firstPlugin, name: firstPlugin }
        : { ...current, template: '', use_plugin: '', name: '' };
      return { ...prev, commands: commandsCopy };
    });
  };

  const updateCommandSourceValue = (index: number, value: string) => {
    setEditingAgent((prev) => {
      const commandsCopy = [...prev.commands];
      const current = commandsCopy[index];
      const mode = getCommandMode(current);
      commandsCopy[index] = {
        ...current,
        template: mode === 'shell' ? value : '',
        use_plugin: mode === 'plugin' ? value : '',
        // In plugin mode the command name is the plugin name.
        name: mode === 'plugin' ? value : current.name
      };
      return { ...prev, commands: commandsCopy };
    });
  };

  const addCommand = () => {
    setEditingAgent((prev) => ({
      ...prev,
      commands: [...prev.commands, { name: '', template: '', ignore_target: false, maxmium_queue: 0 }]
    }));
  };

  const removeCommand = (index: number) => {
    setEditingAgent((prev) => ({
      ...prev,
      commands: prev.commands.filter((_, idx) => idx !== index)
    }));
  };

  const moveCommand = (index: number, direction: -1 | 1) => {
    setEditingAgent((prev) => {
      const target = index + direction;
      if (target < 0 || target >= prev.commands.length) return prev;
      const commandsCopy = [...prev.commands];
      [commandsCopy[index], commandsCopy[target]] = [commandsCopy[target], commandsCopy[index]];
      return { ...prev, commands: commandsCopy };
    });
  };

  const openDrawer = (agent: AgentConfigPayload) => {
    setControlMessage(null);
    setControlError(null);
    setEditingAgent(agent);
    setAgentSnapshot(JSON.stringify(agent));
    setDrawerOpen(true);
  };

  const startCreateAgent = () => openDrawer(createEmptyAgent());

  const startEditAgent = (record: AgentConfigRecord) => {
    openDrawer({
      uuid: record.uuid,
      token: record.token,
      name: record.name,
      group: record.group,
      details: { ...record.details },
      commands: record.commands.map((command) => ({
        ...command,
        maxmium_queue: command.maxmium_queue ?? 0
      }))
    });
  };

  const isDirty = drawerOpen && JSON.stringify(editingAgent) !== agentSnapshot;
  const savedName = (() => {
    try {
      return (JSON.parse(agentSnapshot) as AgentConfigPayload).name || '';
    } catch {
      return '';
    }
  })();

  const closeDrawer = useCallback(() => {
    if (isDirty && !window.confirm('Discard unsaved changes to this agent?')) return;
    setDrawerOpen(false);
    setControlMessage(null);
    setControlError(null);
  }, [isDirty]);

  // While the drawer is open: Escape closes it, the page behind does not
  // scroll, focus moves into it, and returns to the opener when it closes.
  const drawerRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!drawerOpen) return;
    const opener = document.activeElement as HTMLElement | null;
    drawerRef.current?.querySelector<HTMLInputElement>('input')?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
      opener?.focus?.();
    };
  }, [drawerOpen]);
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeDrawer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen, closeDrawer]);

  // Warn before leaving the page with unsaved agent edits.
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const handleSaveAgent = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (savingAgent) return; // guard against double-submit from rapid clicks
    // Plugin commands use the plugin name as their command name (no separate
    // name field), so normalize before validating/sending.
    const payload: AgentConfigPayload = {
      ...editingAgent,
      name: editingAgent.name.trim(),
      group: editingAgent.group.trim(),
      commands: editingAgent.commands.map((c) =>
        getCommandMode(c) === 'plugin'
          ? { ...c, name: (c.use_plugin || '').trim() }
          : { ...c, name: c.name.trim(), template: (c.template || '').trim() }
      )
    };
    const validationError = validateAgentForm(payload);
    if (validationError) return showError(validationError);
    setSavingAgent(true);
    try {
      setControlError(null);
      const saved = await saveManagedAgent(payload);
      const next: AgentConfigPayload = {
        uuid: saved.uuid,
        token: saved.token,
        name: saved.name,
        group: saved.group,
        details: saved.details,
        commands: saved.commands.map((command) => ({ ...command, maxmium_queue: command.maxmium_queue ?? 0 }))
      };
      setEditingAgent(next);
      setAgentSnapshot(JSON.stringify(next));
      setControlMessage(payload.uuid ? 'Agent saved.' : 'Agent created. Run the install command below on the agent host.');
    } catch (error: unknown) {
      reportError(error, 'Failed to save agent');
    } finally {
      setSavingAgent(false);
    }
  };

  // Drag-and-drop reorder of the agents table (grab the handle). On drop the new
  // order is applied optimistically and persisted; the Status page follows it.
  const commitAgentReorder = (targetIndex: number) => {
    setDragOverIndex(null);
    if (dragIndex === null || dragIndex === targetIndex) {
      setDragIndex(null);
      return;
    }
    const next = [...localAgents];
    const [moved] = next.splice(dragIndex, 1);
    next.splice(targetIndex, 0, moved);
    setLocalAgents(next);
    setDragIndex(null);
    saveAgentOrder(next.map((a) => a.uuid)).catch((error) => {
      // Roll back the optimistic reorder.
      setLocalAgents(managedAgents);
      reportError(error, 'Failed to save order');
    });
  };

  const handleDeleteAgent = async (uuid?: string, name?: string) => {
    if (!uuid) return;
    const label = name ? `"${name}"` : 'this agent';
    if (!window.confirm(`Delete ${label}? The agent will be disconnected and its metrics and probe history removed. This cannot be undone.`)) {
      return;
    }
    try {
      setControlError(null);
      await deleteManagedAgent(uuid); // already refreshes the agent list
      if (editingAgent.uuid === uuid) {
        setEditingAgent(createEmptyAgent());
        setDrawerOpen(false);
      }
      setControlMessage(`Deleted ${label}.`);
    } catch (error: unknown) {
      reportError(error, 'Failed to delete agent');
    }
  };

  const setGrpc = (patch: Partial<RuntimeSettings['grpc']>) =>
    setEditingRuntime((prev) => ({ ...prev, grpc: { ...prev.grpc, ...patch } }));
  const setRate = (patch: Partial<RuntimeSettings['rate_limit']>) =>
    setEditingRuntime((prev) => ({ ...prev, rate_limit: { ...prev.rate_limit, ...patch } }));
  const num = (v: string) => (v === '' ? NaN : Number(v));
  const numValue = (v: number) => (Number.isFinite(v) ? v : '');

  if (!isControlAuthenticated) {
    return (
      <div className="login-shell">
        <form className="login-card" onSubmit={handleControlLogin}>
          <div className="login-head">
            <div className="flex items-center gap-3">
              <span className="brand-mark"><BrandMark /></span>
              <div>
                <h1>Control panel</h1>
                <p>Sign in to manage nodes and probes.</p>
              </div>
            </div>
            <ThemeToggle />
          </div>
          {sessionNotice && (
            <div className="banner banner-info banner-compact" role="status">
              <CircleExclamationPoint className="w-4 h-4" aria-hidden="true" />
              <span>{sessionNotice}</span>
            </div>
          )}
          <Field label="Password">
            <input
              type="password"
              value={controlPassword}
              onChange={(event) => setControlPassword(event.target.value)}
              className="input"
              placeholder="Control password"
              autoComplete="current-password"
              autoFocus
              required
            />
          </Field>
          {controlError && <Notice kind="error">{controlError}</Notice>}
          <button type="submit" className="btn btn-primary btn-block" disabled={loggingIn || !controlPassword}>
            <Lock className="w-4 h-4" aria-hidden="true" /> {loggingIn ? 'Signing in…' : 'Sign in'}
          </button>
          <a href="/" className="login-back">← Back to Looking Glass</a>
        </form>
      </div>
    );
  }

  const VIEWS = [
    { key: 'agents' as const, label: 'Agents', icon: Server, title: 'Agents', sub: 'Nodes that run commands and report metrics.' },
    { key: 'monitoring' as const, label: 'Monitoring', icon: Activity, title: 'Monitoring', sub: 'Targets every agent probes for latency and loss.' },
    { key: 'settings' as const, label: 'Settings', icon: Settings, title: 'Runtime settings', sub: 'Rate limiting and agent keepalive.' },
  ];
  const currentView = VIEWS.find((v) => v.key === controlView)!;

  return (
    <div className="control-layout">
      <aside className="control-sidebar">
        <div className="control-sidebar-brand">
          <span className="brand-mark"><BrandMark size={16} /></span>
          <div>
            YALS
            <small>Control panel</small>
          </div>
        </div>
        <nav className="control-nav" aria-label="Sections">
          {VIEWS.map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              type="button"
              className={`control-nav-item${controlView === key ? ' active' : ''}`}
              aria-current={controlView === key ? 'page' : undefined}
              onClick={() => switchView(key)}
            >
              <Icon className="w-4 h-4" aria-hidden="true" /> {label}
            </button>
          ))}
        </nav>
        <div className="control-sidebar-footer">
          <button type="button" className="control-nav-item" onClick={toggleTheme}>
            {themeResolved === 'dark' ? <><Sun className="w-4 h-4" aria-hidden="true" /> Light mode</> : <><Moon className="w-4 h-4" aria-hidden="true" /> Dark mode</>}
          </button>
          <a href="/" className="control-nav-item">
            <House className="w-4 h-4" aria-hidden="true" /> Looking Glass
          </a>
          <button type="button" className="control-nav-item" onClick={logoutControl}>
            <LogOut className="w-4 h-4" aria-hidden="true" /> Sign out
          </button>
        </div>
      </aside>

      <div className="control-content">
        <header className="control-topbar">
          <div>
            <h2>{currentView.title}</h2>
            <p>{currentView.sub}</p>
          </div>
          {controlView === 'agents' && (
            <button type="button" className="btn btn-primary" onClick={startCreateAgent}>
              <Plus className="w-4 h-4" aria-hidden="true" /> New agent
            </button>
          )}
          {controlView === 'monitoring' && (
            <div className="toolbar-group">
              <button type="button" className="btn btn-secondary" onClick={addTarget}>
                <Plus className="w-4 h-4" aria-hidden="true" /> Add target
              </button>
              <button type="button" className="btn btn-primary" onClick={handleSaveTargets} disabled={savingTargets}>
                <Save className="w-4 h-4" aria-hidden="true" /> {savingTargets ? 'Saving…' : 'Save & push'}
              </button>
            </div>
          )}
        </header>

        <div className="control-body">
          {!drawerOpen && controlError && <Notice kind="error" onDismiss={() => setControlError(null)}>{controlError}</Notice>}
          {!drawerOpen && controlMessage && <Notice kind="success" onDismiss={() => setControlMessage(null)}>{controlMessage}</Notice>}

          {controlView === 'agents' ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: '2.5rem' }}><span className="visually-hidden">Order</span></th>
                    <th>Name</th>
                    <th>Group</th>
                    <th>Status</th>
                    <th>Commands</th>
                    <th>Updated</th>
                    <th><span className="visually-hidden">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {localAgents.map((record, index) => {
                    const online = nodeStatuses.get(record.name);
                    const location = [record.details?.location, record.details?.datacenter].filter(Boolean).join(' · ');
                    return (
                      <tr
                        key={record.uuid}
                        className={`row-hover${dragOverIndex === index ? ' control-row-dragover' : ''}`}
                        onDragOver={(e) => {
                          if (dragIndex === null) return;
                          e.preventDefault();
                          if (dragOverIndex !== index) setDragOverIndex(index);
                        }}
                        onDrop={(e) => { e.preventDefault(); commitAgentReorder(index); }}
                      >
                        <td>
                          <button
                            type="button"
                            className="control-drag-handle"
                            title="Drag to reorder"
                            aria-label={`Drag to reorder ${record.name}`}
                            draggable
                            onDragStart={(e) => { setDragIndex(index); e.dataTransfer.effectAllowed = 'move'; }}
                            onDragEnd={() => { setDragIndex(null); setDragOverIndex(null); }}
                          >
                            <GripVertical className="w-4 h-4" />
                          </button>
                        </td>
                        <td>
                          <div className="agent-cell">
                            <span className="agent-cell-name">{record.name}</span>
                            {location && <span className="agent-cell-sub">{location}</span>}
                          </div>
                        </td>
                        <td>{record.group ? <span className="chip">{record.group}</span> : <span className="u-text-faint">—</span>}</td>
                        <td>
                          {online === undefined ? (
                            <span className="u-text-faint">—</span>
                          ) : (
                            <span className={`status-dot ${online ? 'online' : 'offline'}`}>{online ? 'Online' : 'Offline'}</span>
                          )}
                        </td>
                        <td className="num">{record.commands.length}</td>
                        <td className="u-text-muted tabular">{record.updated_at ? new Date(record.updated_at).toLocaleString() : '—'}</td>
                        <td>
                          <div className="control-row-actions">
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => handleCopyInstall(record.uuid, record.token)} title="Copy install command">
                              {copiedUuid === record.uuid
                                ? <><Check className="w-3.5 h-3.5" aria-hidden="true" /> Copied</>
                                : <><Download className="w-3.5 h-3.5" aria-hidden="true" /> Install</>}
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => startEditAgent(record)}>
                              <Pencil className="w-3.5 h-3.5" aria-hidden="true" /> Edit
                            </button>
                            <button type="button" className="btn btn-danger-soft btn-sm btn-icon" onClick={() => handleDeleteAgent(record.uuid, record.name)} title={`Delete ${record.name}`} aria-label={`Delete ${record.name}`}>
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {localAgents.length === 0 && (
                    <tr>
                      <td colSpan={7} className="table-empty">No agents yet. Click “New agent” to register one.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          ) : controlView === 'monitoring' ? (
            <>
              <div className="card card-body flex flex-wrap items-end gap-4">
                <div className="w-48">
                  <Field label="Probe interval (seconds)">
                    <input
                      className="input"
                      type="number"
                      min="10"
                      max="3600"
                      step="1"
                      value={numValue(editingInterval)}
                      onChange={(e) => setEditingInterval(num(e.target.value))}
                    />
                  </Field>
                </div>
                <p className="field-hint flex-1 min-w-48 pb-2">
                  How often each agent probes every target (ICMP ping or TCP connect). Changes are pushed to all agents when you save.
                </p>
              </div>

              <div className="table-wrap">
                <table className="table table-edit">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>IP / hostname</th>
                      <th>Location</th>
                      <th>ISP</th>
                      <th>Protocol</th>
                      <th>Port</th>
                      <th><span className="visually-hidden">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {editingTargets.map((t) => {
                      const isTCP = t.protocol.toUpperCase() === 'TCP';
                      return (
                        <tr key={t._id}>
                          <td><input className="input input-sm" placeholder="Name" aria-label="Name" value={t.name} onChange={(e) => updateTarget(t._id, { name: e.target.value })} /></td>
                          <td><input className="input input-sm mono" placeholder="1.1.1.1" aria-label="IP or hostname" value={t.ip} onChange={(e) => updateTarget(t._id, { ip: e.target.value })} spellCheck={false} autoCapitalize="off" /></td>
                          <td><input className="input input-sm" placeholder="Location" aria-label="Location" value={t.location} onChange={(e) => updateTarget(t._id, { location: e.target.value })} /></td>
                          <td><input className="input input-sm" placeholder="ISP" aria-label="ISP" value={t.isp} onChange={(e) => updateTarget(t._id, { isp: e.target.value })} /></td>
                          <td>
                            <select
                              className="select select-sm w-full"
                              aria-label="Protocol"
                              value={isTCP ? 'TCP' : 'ICMP'}
                              onChange={(e) => updateTarget(t._id, e.target.value === 'TCP' && (!t.port || t.port < 1)
                                ? { protocol: 'TCP', port: 443 }
                                : { protocol: e.target.value })}
                            >
                              <option value="ICMP">ICMP</option>
                              <option value="TCP">TCP</option>
                            </select>
                          </td>
                          <td>
                            <input
                              className="input input-sm"
                              style={{ width: '6rem', minWidth: '5rem' }}
                              type="number"
                              min="1"
                              max="65535"
                              placeholder={isTCP ? 'Port' : '—'}
                              aria-label="Port"
                              disabled={!isTCP}
                              value={isTCP ? (t.port || '') : ''}
                              onChange={(e) => updateTarget(t._id, { port: Number(e.target.value) || 0 })}
                            />
                          </td>
                          <td>
                            <div className="control-row-actions">
                              <button type="button" className="btn btn-danger-soft btn-sm btn-icon" onClick={() => removeTarget(t)} title="Remove target" aria-label={`Remove target ${t.name || ''}`.trim()}>
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {editingTargets.length === 0 && (
                      <tr>
                        <td colSpan={7} className="table-empty">No targets yet. Click “Add target” to add one.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <form className="card settings-card" onSubmit={handleSaveRuntime}>
              <div className="settings-section-title">Rate limiting</div>
              <label className="check-label">
                <input type="checkbox" className="checkbox" checked={editingRuntime.rate_limit.enabled} onChange={(e) => setRate({ enabled: e.target.checked })} />
                Limit how many commands a client can run
              </label>
              <div className="form-grid">
                <Field label="Max commands per window">
                  <input className="input" type="number" min="1" max="10000" placeholder="10" disabled={!editingRuntime.rate_limit.enabled} value={numValue(editingRuntime.rate_limit.max_commands)} onChange={(e) => setRate({ max_commands: num(e.target.value) })} />
                </Field>
                <Field label="Window (seconds)">
                  <input className="input" type="number" min="1" max="86400" placeholder="60" disabled={!editingRuntime.rate_limit.enabled} value={numValue(editingRuntime.rate_limit.time_window)} onChange={(e) => setRate({ time_window: num(e.target.value) })} />
                </Field>
              </div>
              <hr className="u-border" />
              <div className="settings-section-title">Agent keepalive</div>
              <div className="form-grid">
                <Field label="Ping interval (seconds)">
                  <input className="input" type="number" min="5" max="3600" placeholder="30" value={numValue(editingRuntime.grpc.ping_interval)} onChange={(e) => setGrpc({ ping_interval: num(e.target.value) })} />
                </Field>
                <Field label="Timeout (seconds)">
                  <input className="input" type="number" min="1" max="3600" placeholder="60" value={numValue(editingRuntime.grpc.pong_wait)} onChange={(e) => setGrpc({ pong_wait: num(e.target.value) })} />
                </Field>
              </div>
              <p className="field-hint">Rate-limit changes apply immediately. Keepalive changes are saved but take effect after a server restart.</p>
              <div>
                <button type="submit" className="btn btn-primary" disabled={savingRuntime}>
                  <Save className="w-4 h-4" aria-hidden="true" /> {savingRuntime ? 'Saving…' : 'Save settings'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      {drawerOpen && (
        <>
          <div className="control-drawer-backdrop" onClick={closeDrawer} />
          <form
            className="control-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="drawer-title"
            ref={drawerRef}
            onSubmit={handleSaveAgent}
          >
            <div className="control-drawer-header">
              <h3 id="drawer-title">{editingAgent.uuid ? `Edit ${savedName || 'agent'}` : 'New agent'}</h3>
              <button type="button" className="icon-button" onClick={closeDrawer} aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="control-drawer-body">
              <section className="drawer-section">
                <div className="form-grid">
                  <Field label="Name">
                    <input className="input" placeholder="e.g. HK-01" value={editingAgent.name} onChange={(e) => setEditingAgent((prev) => ({ ...prev, name: e.target.value }))} required />
                  </Field>
                  <Field label="Group">
                    <input className="input" placeholder="e.g. Asia" value={editingAgent.group} onChange={(e) => setEditingAgent((prev) => ({ ...prev, group: e.target.value }))} />
                  </Field>
                  <Field label="Location">
                    <input className="input" placeholder="e.g. Hong Kong" value={editingAgent.details.location} onChange={(e) => setEditingAgent((prev) => ({ ...prev, details: { ...prev.details, location: e.target.value } }))} />
                  </Field>
                  <Field label="Datacenter">
                    <input className="input" placeholder="e.g. Equinix HK2" value={editingAgent.details.datacenter} onChange={(e) => setEditingAgent((prev) => ({ ...prev, details: { ...prev.details, datacenter: e.target.value } }))} />
                  </Field>
                  <Field label="Test IP">
                    <input className="input mono" placeholder="Public IP users can test against" value={editingAgent.details.test_ip} onChange={(e) => setEditingAgent((prev) => ({ ...prev, details: { ...prev.details, test_ip: e.target.value } }))} spellCheck={false} />
                  </Field>
                  <Field label="Description">
                    <input className="input" placeholder="Shown in the node details" value={editingAgent.details.description} onChange={(e) => setEditingAgent((prev) => ({ ...prev, details: { ...prev.details, description: e.target.value } }))} />
                  </Field>
                </div>
              </section>

              <section className="drawer-section">
                <div className="drawer-section-head">
                  <div>
                    <h4>Commands</h4>
                    <p>Shell templates use <code>{'{target}'}</code> for the user's input; plugins are built into the agent.</p>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={addCommand}>
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" /> Add
                  </button>
                </div>
                <div className="command-list">
                  {editingAgent.commands.map((command, index) => {
                    const mode = getCommandMode(command);
                    const queueEnabled = (command.maxmium_queue ?? 0) > 0;
                    const selectedPlugin = mode === 'plugin'
                      ? availablePlugins.find((p) => p.name === command.use_plugin)
                      : undefined;
                    const ignoreTargetForced = mode === 'plugin' && selectedPlugin?.ignore_target_overridden === true;
                    const queueForced = mode === 'plugin' && selectedPlugin?.maximum_queue_overridden === true;
                    const ignoreTargetChecked = ignoreTargetForced ? selectedPlugin!.ignore_target : (command.ignore_target || false);
                    return (
                      <div key={index} className="command-edit-row">
                        <div className="command-edit-reorder">
                          <button type="button" className="command-edit-move" disabled={index === 0} onClick={() => moveCommand(index, -1)} title="Move up" aria-label="Move up">
                            <ChevronUp className="w-3.5 h-3.5" />
                          </button>
                          <button type="button" className="command-edit-move" disabled={index === editingAgent.commands.length - 1} onClick={() => moveCommand(index, 1)} title="Move down" aria-label="Move down">
                            <ChevronDown className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <div className="segmented" role="radiogroup" aria-label="Command type" style={{ height: 'var(--control-h-sm)' }}>
                          {(['shell', 'plugin'] as const).map((m) => (
                            <button
                              key={m}
                              type="button"
                              role="radio"
                              aria-checked={mode === m}
                              className={`segmented-item${mode === m ? ' active' : ''}`}
                              onClick={() => setCommandMode(index, m)}
                              disabled={m === 'plugin' && availablePlugins.length === 0 && mode !== 'plugin'}
                            >
                              {m === 'shell' ? 'Shell' : 'Plugin'}
                            </button>
                          ))}
                        </div>
                        {mode === 'shell' ? (
                          <>
                            <input className="input input-sm mono command-edit-name" placeholder="name" aria-label="Command name" value={command.name} onChange={(e) => updateCommand(index, { name: e.target.value })} spellCheck={false} autoCapitalize="off" />
                            <input className="input input-sm mono command-edit-source" placeholder="ping -c 4 {target}" aria-label="Command template" value={command.template || ''} onChange={(e) => updateCommandSourceValue(index, e.target.value)} spellCheck={false} autoCapitalize="off" />
                          </>
                        ) : (
                          <select className="select select-sm mono command-edit-source" aria-label="Plugin" value={command.use_plugin || ''} title={selectedPlugin?.description || 'Select a plugin'} onChange={(e) => updateCommandSourceValue(index, e.target.value)}>
                            <option value="" disabled>Select a plugin</option>
                            {availablePlugins.map((p) => (
                              <option key={p.name} value={p.name}>{p.name}</option>
                            ))}
                          </select>
                        )}
                        {queueForced ? (
                          <span className="chip" title="Concurrency set by plugin">
                            {selectedPlugin!.maximum_queue > 0 ? `Max ${selectedPlugin!.maximum_queue} concurrent` : 'Unlimited'}
                          </span>
                        ) : (
                          <label className="command-edit-queue" title="Limit concurrent runs of this command">
                            <input type="checkbox" className="checkbox" checked={queueEnabled} onChange={(e) => updateCommand(index, { maxmium_queue: e.target.checked ? Math.max(command.maxmium_queue ?? 0, 1) : 0 })} />
                            Limit
                            <input className="input input-sm command-edit-queue-num" type="number" min="1" placeholder="—" aria-label="Max concurrent runs" disabled={!queueEnabled} value={queueEnabled ? String(command.maxmium_queue ?? 1) : ''} onChange={(e) => updateCommand(index, { maxmium_queue: Math.max(1, Math.floor(Number(e.target.value)) || 1) })} />
                          </label>
                        )}
                        <label className="command-edit-ignore" title={ignoreTargetForced ? 'Set by plugin' : 'Run without a target'}>
                          <input type="checkbox" className="checkbox" checked={ignoreTargetChecked} disabled={ignoreTargetForced} onChange={(e) => updateCommand(index, { ignore_target: e.target.checked })} />
                          No target
                        </label>
                        <button type="button" className="row-action ml-auto" onClick={() => removeCommand(index)} title="Remove command" aria-label="Remove command">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                  {editingAgent.commands.length === 0 && <div className="empty-state">No commands. Add at least one.</div>}
                </div>
              </section>

              {editingAgent.uuid && editingAgent.token && (
                <section className="install-box">
                  <div className="drawer-section-head">
                    <h4>Install command</h4>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleCopyInstall(editingAgent.uuid!, editingAgent.token)}>
                      {copiedUuid === editingAgent.uuid
                        ? <><Check className="w-3.5 h-3.5" aria-hidden="true" /> Copied</>
                        : <><Copy className="w-3.5 h-3.5" aria-hidden="true" /> Copy</>}
                    </button>
                  </div>
                  <pre>{buildInstallCommand(editingAgent.uuid, editingAgent.token)}</pre>
                  <p className="field-hint">
                    Run this on the agent host. It builds the agent and registers it as a systemd service. Over HTTPS the agent verifies the server certificate like a browser does (add <code>--ca &lt;file&gt;</code> for a private CA). When this panel is opened over plain HTTP the command includes <code>--plaintext</code>, which sends the token unencrypted — only use it on a trusted network.
                  </p>
                </section>
              )}
            </div>
            <div className="control-drawer-footer">
              <div className="flex-1 min-w-0">
                {controlError && <Notice kind="error">{controlError}</Notice>}
                {!controlError && controlMessage && <Notice kind="success">{controlMessage}</Notice>}
                {!controlError && !controlMessage && isDirty && <span className="field-hint">Unsaved changes</span>}
              </div>
              <div className="toolbar-group">
                {editingAgent.uuid && (
                  <button type="button" className="btn btn-danger-soft" onClick={() => handleDeleteAgent(editingAgent.uuid, editingAgent.name)}>
                    <Trash2 className="w-4 h-4" aria-hidden="true" /> Delete
                  </button>
                )}
                <button type="submit" className="btn btn-primary" disabled={savingAgent}>
                  <Save className="w-4 h-4" aria-hidden="true" /> {savingAgent ? 'Saving…' : (editingAgent.uuid ? 'Save' : 'Create agent')}
                </button>
              </div>
            </div>
          </form>
        </>
      )}
    </div>
  );
}
