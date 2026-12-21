import { useCallback, useRef, useState } from 'react';
import { CircleExclamationPoint, ArrowDown, ArrowUp } from 'lucide-react';
import { CustomConfig } from '../hooks/useCustomConfig';
import { useYalsClient } from '../hooks/useYalsClient';
import { usePolling } from '../hooks/usePolling';
import { StatusItem } from '../types/yals';
import { PageHeader } from '../components/PageHeader';
import { PageFooter } from '../components/PageFooter';
import { formatBytes, formatBps, formatPct, formatUptime } from '../utils/format';
import { getErrorMessage } from '../utils/error';

interface StatusPageProps {
  config: CustomConfig;
}

function meterLevel(pct: number): string {
  if (pct >= 90) return ' danger';
  if (pct >= 80) return ' warn';
  return '';
}

function MetricBar({ label, value, used, total }: { label: string; value: number; used?: number; total?: number }) {
  const pct = Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), 100);
  return (
    <div className="metric">
      <div className="metric-head">
        <span>{label}</span>
        <span className="metric-sub">
          {used !== undefined && total !== undefined && `${formatBytes(used)} / ${formatBytes(total)} · `}
          <span className="metric-value">{formatPct(pct)}</span>
        </span>
      </div>
      <div className="meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <div className={`meter-fill${meterLevel(pct)}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function StatusCardSkeleton() {
  return (
    <div className="card status-card status-card-skeleton" aria-hidden="true">
      <div className="skeleton skeleton-line" />
      <div className="skeleton skeleton-bar" />
      <div className="skeleton skeleton-bar" />
      <div className="skeleton skeleton-bar" />
    </div>
  );
}

function StatusCard({ item }: { item: StatusItem }) {
  const m = item.metrics;
  const memPct = m && m.mem_total > 0 ? (m.mem_used / m.mem_total) * 100 : 0;
  const diskPct = m && m.disk_total > 0 ? (m.disk_used / m.disk_total) * 100 : 0;

  return (
    <article className={`card status-card${item.online ? '' : ' is-offline'}`}>
      <div className="status-card-head">
        <div className="min-w-0">
          <div className="status-card-name">
            <span className={`status-indicator${item.online ? ' online' : ''}`} aria-hidden="true" />
            <h3 title={item.name}>{item.name}</h3>
          </div>
          <div className="status-card-sub">
            {item.online ? (m ? `Up ${formatUptime(m.uptime_sec)}` : 'Online') : 'Offline'}
          </div>
        </div>
        {item.group && <span className="chip">{item.group}</span>}
      </div>

      {!item.online || !m ? (
        <p className="status-card-empty">{item.online ? 'Awaiting metrics…' : 'Node is offline'}</p>
      ) : (
        <>
          <div>
            <MetricBar label="CPU" value={m.cpu_percent} />
            <MetricBar label="Memory" value={memPct} used={m.mem_used} total={m.mem_total} />
            <MetricBar label="Disk" value={diskPct} used={m.disk_used} total={m.disk_total} />
          </div>
          <div className="status-net">
            <div className="status-net-item">
              <span className="status-net-label"><ArrowUp className="w-3 h-3" aria-hidden="true" />Upload</span>
              <span className="status-net-rate">{formatBps(m.net_up_rate)}</span>
              <span className="status-net-total" title="Total uploaded">{formatBytes(m.net_up_total)} total</span>
            </div>
            <div className="status-net-item">
              <span className="status-net-label"><ArrowDown className="w-3 h-3" aria-hidden="true" />Download</span>
              <span className="status-net-rate">{formatBps(m.net_down_rate)}</span>
              <span className="status-net-total" title="Total downloaded">{formatBytes(m.net_down_total)} total</span>
            </div>
          </div>
        </>
      )}
    </article>
  );
}

export function StatusPage({ config }: StatusPageProps) {
  const { fetchStatus } = useYalsClient();
  const [items, setItems] = useState<StatusItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  const inFlight = useRef(false);

  const load = useCallback(() => {
    // Skip a tick while the previous request is still pending, so slow
    // responses cannot pile up or land out of order.
    if (inFlight.current) return;
    inFlight.current = true;
    fetchStatus()
      .then((data) => {
        setItems(data);
        setError(null);
        setLoading(false);
        setUpdatedAt(new Date());
      })
      .catch((e) => {
        // Keep the last good data on a transient poll failure so the page
        // doesn't flicker back to an empty/error state mid-refresh.
        setError(getErrorMessage(e));
        setLoading(false);
      })
      .finally(() => {
        inFlight.current = false;
      });
  }, [fetchStatus]);

  // Poll every 5s while the tab is visible; paused in background tabs.
  usePolling(load, 5000);

  const onlineCount = items.filter((item) => item.online).length;

  const showError = error && items.length === 0;
  const showEmpty = !loading && !error && items.length === 0;
  const showSkeletons = loading && items.length === 0;

  return (
    <div className="app-container">
      <PageHeader config={config} active="status" />
      <main className="main-content">
        <div className="container">
          <div className="page-heading">
            <div>
              <h2>Node status</h2>
              <p>Live resource usage reported by each node.</p>
            </div>
            <div className="summary">
              {items.length > 0 && (
                <span className="chip success tabular">{onlineCount} / {items.length} online</span>
              )}
              {updatedAt && (
                <span className="last-updated" title={updatedAt.toLocaleString()}>
                  {error ? 'Update failed · last data ' : 'Updated '}{updatedAt.toLocaleTimeString()}
                </span>
              )}
            </div>
          </div>
          {showError && (
            <div className="banner banner-error" role="alert">
              <CircleExclamationPoint className="w-4 h-4" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
          {showEmpty && <div className="card empty-state">No agents registered yet.</div>}
          <div className="status-grid">
            {showSkeletons
              ? Array.from({ length: 3 }).map((_, i) => <StatusCardSkeleton key={i} />)
              : items.map((item) => <StatusCard key={item.uuid} item={item} />)}
          </div>
        </div>
      </main>
      <PageFooter config={config} />
    </div>
  );
}
