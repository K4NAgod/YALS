import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { Play, Square, Copy, Check, Eraser, LoaderCircle } from 'lucide-react';
import { CommandType, CommandConfig, IPVersion } from '../types/yals';
import { AnsiTerminal } from './AnsiTerminal';
import { copyToClipboard } from '../utils/clipboard';

export type RunStatus = 'idle' | 'running' | 'done' | 'stopped' | 'failed';

export interface RunInfo {
  status: RunStatus;
  label: string;
  startedAt?: number;
  finishedAt?: number;
}

interface CommandPanelProps {
  selectedAgent: string | null;
  isConnected: boolean;
  isRunning: boolean;
  run: RunInfo;
  output: string | null;
  commands: CommandConfig[];
  onExecuteCommand: (command: CommandType, target: string, ipVersion: IPVersion) => void;
  onStopCommand: () => void;
  onClearOutput: () => void;
}

interface CommandOption {
  value: CommandType;
  label: string;
  ignore_target: boolean;
}

const PLACEHOLDER_TEXT = 'Pick a node and a command, enter a target, then press Run.';

const IP_VERSIONS: { value: IPVersion; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'ipv4', label: 'IPv4' },
  { value: 'ipv6', label: 'IPv6' },
];

function formatDuration(ms: number): string {
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${s}s`;
}

// ElapsedTime re-renders itself once a second while a command runs, so the
// (potentially large) terminal does not re-render on every tick.
function ElapsedTime({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <>{formatDuration(Math.max(0, now - since))}</>;
}

function RunStatusPill({ run }: { run: RunInfo }) {
  switch (run.status) {
    case 'running':
      return (
        <span className="terminal-pill running">
          <LoaderCircle className="w-3 h-3 animate-spin" aria-hidden="true" />
          Running {run.startedAt !== undefined && <ElapsedTime since={run.startedAt} />}
        </span>
      );
    case 'done':
      return (
        <span className="terminal-pill done">
          Completed{run.startedAt && run.finishedAt ? ` in ${formatDuration(run.finishedAt - run.startedAt)}` : ''}
        </span>
      );
    case 'stopped':
      return <span className="terminal-pill stopped">Stopped</span>;
    case 'failed':
      return <span className="terminal-pill failed">Failed</span>;
    default:
      return null;
  }
}

export const CommandPanel: React.FC<CommandPanelProps> = React.memo(({
  selectedAgent,
  isConnected,
  isRunning,
  run,
  output,
  commands,
  onExecuteCommand,
  onStopCommand,
  onClearOutput
}) => {
  const [selectedCommand, setSelectedCommand] = useState<CommandType>('ping');
  const [target, setTarget] = useState('');
  const [ipVersion, setIpVersion] = useState<IPVersion>('auto');
  const [copied, setCopied] = useState(false);

  const commandOptions: CommandOption[] = useMemo(() =>
    (commands || []).map((config) => ({
      value: config.name as CommandType,
      label: config.name,
      ignore_target: config.ignore_target || false
    })), [commands]);

  // Derive the effective command instead of "fixing up" selectedCommand inside
  // an effect: when the available commands change (e.g. switching agent) and the
  // current selection is no longer valid, fall back to the first option. The
  // selectedCommand state still holds the user's explicit choice.
  const effectiveCommand = useMemo<CommandType | undefined>(() => {
    if (commandOptions.some(cmd => cmd.value === selectedCommand)) {
      return selectedCommand;
    }
    return commandOptions[0]?.value;
  }, [commandOptions, selectedCommand]);

  const hasCommands = commandOptions.length > 0;
  const currentCommand = commandOptions.find(cmd => cmd.value === effectiveCommand);
  const requiresTarget = !currentCommand?.ignore_target;
  const canRun = isConnected && !!selectedAgent && !!effectiveCommand && (!requiresTarget || target.trim() !== '');
  const controlsDisabled = !isConnected || !selectedAgent || isRunning;

  const handleExecute = useCallback(() => {
    if (!canRun || isRunning || !effectiveCommand) return;
    onExecuteCommand(effectiveCommand, requiresTarget ? target.trim() : '', ipVersion);
  }, [canRun, isRunning, effectiveCommand, onExecuteCommand, requiresTarget, target, ipVersion]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isRunning) onStopCommand();
    else handleExecute();
  };

  const handleCopy = async () => {
    if (!output) return;
    // Copy plain text: strip ANSI escape sequences.
    // eslint-disable-next-line no-control-regex
    const plain = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    if (await copyToClipboard(plain)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }
  };

  const hasOutput = output !== null && output !== '';
  const terminalText = output === null
    ? PLACEHOLDER_TEXT
    : output === ''
      ? (isRunning ? 'Waiting for output…' : 'The command finished without output.')
      : output;

  return (
    <div className="lg-main">
      <section className="card" aria-label="Run a command">
        {!hasCommands ? (
          <div className="command-empty">
            {!isConnected
              ? 'Connecting to the server…'
              : selectedAgent
                ? 'This node has no commands configured.'
                : 'Select a node to see its commands.'}
          </div>
        ) : (
          <form className="command-form" onSubmit={handleSubmit}>
            <select
              value={effectiveCommand ?? ''}
              onChange={(e) => setSelectedCommand(e.target.value as CommandType)}
              className="select"
              disabled={controlsDisabled}
              aria-label="Command"
            >
              {commandOptions.map((cmd) => (
                <option key={cmd.value} value={cmd.value}>
                  {cmd.label}
                </option>
              ))}
            </select>

            <div className="segmented" role="radiogroup" aria-label="IP version">
              {IP_VERSIONS.map((v) => (
                <button
                  key={v.value}
                  type="button"
                  role="radio"
                  aria-checked={ipVersion === v.value}
                  className={`segmented-item${ipVersion === v.value ? ' active' : ''}`}
                  onClick={() => setIpVersion(v.value)}
                  disabled={controlsDisabled || !requiresTarget}
                >
                  {v.label}
                </button>
              ))}
            </div>

            <input
              type="text"
              value={requiresTarget ? target : ''}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={requiresTarget ? 'IP address or hostname, e.g. 1.1.1.1 or example.com' : 'This command takes no target'}
              className="input command-target"
              disabled={!requiresTarget || controlsDisabled}
              aria-label="Target"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              inputMode="url"
              enterKeyHint="go"
              maxLength={256}
            />

            <button
              type="submit"
              disabled={isRunning ? false : !canRun}
              className={`btn ${isRunning ? 'btn-danger' : 'btn-primary'}`}
            >
              {isRunning ? <Square className="w-3.5 h-3.5" fill="currentColor" /> : <Play className="w-3.5 h-3.5" fill="currentColor" />}
              {isRunning ? 'Stop' : 'Run'}
            </button>
          </form>
        )}
      </section>

      <section className="terminal" aria-label="Command output">
        <div className="terminal-header">
          <div className="terminal-dots" aria-hidden="true">
            <span className="terminal-dot red" />
            <span className="terminal-dot yellow" />
            <span className="terminal-dot green" />
          </div>
          <div className="terminal-title" title={run.label}>{run.label || 'output'}</div>
          <div className="terminal-actions">
            <RunStatusPill run={run} />
            <button
              type="button"
              className="terminal-action"
              onClick={handleCopy}
              disabled={!hasOutput}
              title={copied ? 'Copied' : 'Copy output'}
              aria-label="Copy output"
            >
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              className="terminal-action"
              onClick={onClearOutput}
              disabled={isRunning || output === null}
              title="Clear output"
              aria-label="Clear output"
            >
              <Eraser className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <AnsiTerminal
          content={terminalText}
          className="terminal-content"
          autoScroll={isRunning}
          placeholder={output === null}
        />
      </section>
      <span className="visually-hidden" aria-live="polite">{run.status === 'idle' || run.status === 'running' ? '' : `Command ${run.status}`}</span>
    </div>
  );
});

CommandPanel.displayName = 'CommandPanel';
