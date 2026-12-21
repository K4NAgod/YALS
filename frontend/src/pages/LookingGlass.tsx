import { useCallback, useEffect, useMemo, useState } from 'react';
import { CircleExclamationPoint } from 'lucide-react';
import { AgentSelector } from '../components/AgentSelector';
import { CommandPanel, RunInfo } from '../components/CommandPanel';
import { PageHeader } from '../components/PageHeader';
import { PageFooter } from '../components/PageFooter';
import { CustomConfig } from '../hooks/useCustomConfig';
import { CommandError, useYalsClient } from '../hooks/useYalsClient';
import { CommandType, IPVersion } from '../types/yals';
import { getErrorMessage } from '../utils/error';

interface LookingGlassProps {
  config: CustomConfig;
}

// Status lines are appended to the transcript with ANSI colors so they render
// distinctly in the terminal without a separate error widget.
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

interface FinishedRun {
  output: string;
  note?: string;
}

// The public looking-glass home page: agent picker + command runner.
export function LookingGlass({ config }: LookingGlassProps) {
  const {
    isConnected,
    connectionError,
    groups,
    selectedAgent,
    activeCommands,
    streamingOutputs,
    commands,
    connect,
    executeCommand,
    setSelectedAgent,
    clearAllStreamingOutputs,
    stopCommand
  } = useYalsClient();

  const isRunning = activeCommands.size > 0;
  const [run, setRun] = useState<RunInfo>({ status: 'idle', label: '' });
  const [finished, setFinished] = useState<FinishedRun | null>(null);

  // Connect once on mount; connect() itself schedules retries with backoff.
  useEffect(() => {
    void connect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleExecuteCommand = useCallback(async (command: CommandType, target: string, ipVersion: IPVersion) => {
    const label = [command, target, selectedAgent ? `@ ${selectedAgent}` : ''].filter(Boolean).join(' ');
    const startedAt = Date.now();
    setFinished(null);
    clearAllStreamingOutputs();
    setRun({ status: 'running', label, startedAt });
    try {
      const { response } = await executeCommand(command, target, ipVersion);
      setFinished({
        output: response.output || '',
        note: response.stopped ? yellow('*** Command stopped ***') : undefined
      });
      setRun({ status: response.stopped ? 'stopped' : 'done', label, startedAt, finishedAt: Date.now() });
    } catch (error: unknown) {
      const output = error instanceof CommandError ? error.output : '';
      setFinished({ output, note: red(getErrorMessage(error) || 'Command execution failed') });
      setRun({ status: 'failed', label, startedAt, finishedAt: Date.now() });
    } finally {
      clearAllStreamingOutputs();
    }
  }, [clearAllStreamingOutputs, executeCommand, selectedAgent]);

  const handleStopCommand = useCallback(() => {
    activeCommands.forEach((commandId) => {
      void stopCommand(commandId);
    });
  }, [activeCommands, stopCommand]);

  const handleClear = useCallback(() => {
    setFinished(null);
    clearAllStreamingOutputs();
    setRun({ status: 'idle', label: '' });
  }, [clearAllStreamingOutputs]);

  // While running, show the live stream; afterwards the final transcript plus
  // its status note. null means "nothing run yet" (placeholder).
  const output = useMemo<string | null>(() => {
    if (isRunning) {
      const outputs = Array.from(streamingOutputs.values());
      return outputs[outputs.length - 1] ?? '';
    }
    if (!finished) return null;
    if (!finished.note) return finished.output;
    return finished.output ? `${finished.output}\n\n${finished.note}` : finished.note;
  }, [finished, isRunning, streamingOutputs]);

  return (
    <div className="app-container">
      <PageHeader config={config} active="home" />

      <main className="main-content">
        <div className="container">
          {connectionError && !isConnected && (
            <div className="banner banner-error" role="alert">
              <CircleExclamationPoint className="w-4 h-4" aria-hidden="true" />
              <span>{connectionError}</span>
            </div>
          )}
          <div className="lg-grid">
            <aside className="lg-sidebar">
              <AgentSelector
                groups={groups}
                selectedAgent={selectedAgent}
                onSelectAgent={setSelectedAgent}
                disabled={isRunning}
                loading={!isConnected && !connectionError}
              />
            </aside>

            <CommandPanel
              selectedAgent={selectedAgent}
              isConnected={isConnected}
              isRunning={isRunning}
              run={run}
              output={output}
              commands={commands}
              onExecuteCommand={handleExecuteCommand}
              onStopCommand={handleStopCommand}
              onClearOutput={handleClear}
            />
          </div>
        </div>
      </main>

      <PageFooter config={config} />
    </div>
  );
}
