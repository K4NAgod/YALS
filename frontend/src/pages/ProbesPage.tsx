import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleExclamationPoint, ArrowDown, ArrowUp, ArrowUpDown, ChevronDown } from 'lucide-react';
import { CustomConfig } from '../hooks/useCustomConfig';
import { useYalsClient } from '../hooks/useYalsClient';
import { usePolling } from '../hooks/usePolling';
import { ProbeRow, ProbeSeriesPoint } from '../types/yals';
import { PageHeader } from '../components/PageHeader';
import { PageFooter } from '../components/PageFooter';
import { LatencyChart } from '../components/LatencyChart';
import { getErrorMessage } from '../utils/error';
import { formatPct } from '../utils/format';

interface ProbesPageProps {
  config: CustomConfig;
}

const WINDOWS = ['1h', '6h', '12h', '24h'];

type SortKey = 'latest' | 'avg' | 'worst' | 'jitter' | 'loss';

// metricValue returns the sortable numeric value of a column for a row, or null
// when that row has no data for it (null rows always sort to the bottom).
function metricValue(r: ProbeRow, key: SortKey): number | null {
  switch (key) {
    case 'latest': return r.has_latest ? r.latest_ms : null;
    case 'avg': return r.has_avg ? r.avg_ms : null;
    case 'worst': return r.has_worst ? r.worst_ms : null;
    case 'jitter': return r.has_jitter ? r.jitter_ms : null;
    case 'loss': return r.has_data ? r.loss_pct : null;
  }
}

function lossClass(loss: number): string {
  if (loss >= 50) return 'probe-loss bad';
  if (loss > 0) return 'probe-loss warn';
  return 'probe-loss ok';
}

// Distinct, sorted, non-empty values of one field across the rows — the option
// set for that field's filter dropdown.
function distinct(rows: ProbeRow[], pick: (r: ProbeRow) => string): string[] {
  const set = new Set<string>();
  for (const r of rows) {
    const v = pick(r).trim();
    if (v) set.add(v);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

export function ProbesPage({ config }: ProbesPageProps) {
  const { fetchProbes, fetchProbeSeries, fetchProbesMeta } = useYalsClient();
  const [agents, setAgents] = useState<string[]>([]);
  const [agent, setAgent] = useState('');
  const [windowSel, setWindowSel] = useState('1h');
  const [metaLoaded, setMetaLoaded] = useState(false);
  // Rows are stored with the agent|window they belong to, so a previous
  // selection's data is never presented as the current one's.
  const [data, setData] = useState<{ agent: string; window: string; rows: ProbeRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Per-row expandable latency chart: which targets are open, and their lazily
  // loaded series (keyed by target name).
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [series, setSeries] = useState<Record<string, ProbeSeriesPoint[]>>({});

  // Independent filters: each narrows the table by one label dimension; "all"
  // disables that dimension. They compose with AND.
  const [locationFilter, setLocationFilter] = useState('all');
  const [ispFilter, setIspFilter] = useState('all');
  const [protocolFilter, setProtocolFilter] = useState('all');

  // Click-to-sort on the metric columns. null = default (targets.yaml) order.
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // Visible width of the (horizontally scrollable) table wrap. The expanded
  // chart row spans every column, so its cell is as wide as the whole table; we
  // pin the chart to this visible width so it's always fully shown rather than
  // scrolled partly off-screen.
  const wrapRef = useRef<HTMLDivElement>(null);
  const [wrapWidth, setWrapWidth] = useState(0);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setWrapWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  useEffect(() => {
    fetchProbesMeta()
      .then((meta) => {
        setAgents(meta.agents);
        setAgent((cur) => cur || meta.agents[0] || '');
      })
      .catch((e) => setError(getErrorMessage(e)))
      .finally(() => setMetaLoaded(true));
  }, [fetchProbesMeta]);

  // The agent|window the page currently shows; responses for an older
  // selection are discarded.
  const selectionRef = useRef('');

  const load = useCallback(() => {
    if (!agent) return;
    const requested = `${agent}|${windowSel}`;
    fetchProbes(agent, windowSel)
      .then((res) => {
        // Ignore a slow response for a previous agent/window selection.
        if (selectionRef.current !== requested) return;
        setData({ agent, window: windowSel, rows: res.rows || [] });
        setError(null);
      })
      .catch((e) => setError(getErrorMessage(e)));
  }, [fetchProbes, agent, windowSel]);

  // Switching agent or window: load immediately. Series are cached per
  // agent|window|target, so a chart never shows another selection's data while
  // its own is loading.
  useEffect(() => {
    selectionRef.current = `${agent}|${windowSel}`;
    load();
  }, [agent, windowSel, load]);

  // Periodic refresh while the tab is visible.
  usePolling(load, 15000, !!agent, false);

  const toggleExpand = (name: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) {
        next.delete(name);
      } else {
        next.add(name);
      }
      return next;
    });
  };

  // Refresh the series for every expanded row. Re-runs (and refetches) whenever a
  // row is opened or the agent/window changes, and ticks every 15s while open so
  // the charts stay live alongside the table.
  const refreshSeries = useCallback(() => {
    if (!agent || expanded.size === 0) return;
    const requested = `${agent}|${windowSel}`;
    for (const name of expanded) {
      fetchProbeSeries(agent, name, windowSel)
        .then((res) => {
          if (selectionRef.current !== requested) return;
          setSeries((prev) => ({ ...prev, [`${requested}|${name}`]: res.points || [] }));
        })
        .catch(() => {
          // Keep the previous series rather than blanking the chart on a blip.
        });
    }
  }, [agent, windowSel, expanded, fetchProbeSeries]);

  useEffect(() => {
    refreshSeries();
  }, [refreshSeries]);
  usePolling(refreshSeries, 15000, expanded.size > 0, false);

  // Same agent, different window: keep showing the old numbers (dimmed) until
  // the new ones arrive. Different agent: show a loading state instead.
  const rows = useMemo(() => (data && data.agent === agent ? data.rows : []), [data, agent]);
  const isStale = !!data && data.agent === agent && data.window !== windowSel;
  const isLoadingRows = !!agent && (!data || data.agent !== agent);

  // Target labels are the same for every agent (one shared targets.yaml), so the
  // option sets are stable as the selected agent changes.
  const locations = useMemo(() => distinct(rows, (r) => r.location), [rows]);
  const isps = useMemo(() => distinct(rows, (r) => r.isp), [rows]);
  const protocols = useMemo(() => distinct(rows, (r) => r.protocol), [rows]);

  // A filter value that no longer exists in the data falls back to "all".
  const locSel = locations.includes(locationFilter) ? locationFilter : 'all';
  const ispSel = isps.includes(ispFilter) ? ispFilter : 'all';
  const protoSel = protocols.includes(protocolFilter) ? protocolFilter : 'all';

  const visibleRows = useMemo(
    () =>
      rows.filter(
        (r) =>
          (locSel === 'all' || r.location === locSel) &&
          (ispSel === 'all' || r.isp === ispSel) &&
          (protoSel === 'all' || r.protocol === protoSel)
      ),
    [rows, locSel, ispSel, protoSel]
  );

  const sortedRows = useMemo(() => {
    if (!sortKey) return visibleRows;
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...visibleRows].sort((a, b) => {
      const va = metricValue(a, sortKey);
      const vb = metricValue(b, sortKey);
      if (va === null && vb === null) return 0;
      if (va === null) return 1; // no-data rows always last
      if (vb === null) return -1;
      return (va - vb) * dir;
    });
  }, [visibleRows, sortKey, sortDir]);

  const ms = (has: boolean, v: number) => (has ? `${v < 1 ? v.toFixed(2) : v.toFixed(1)} ms` : '—');
  const emptyMessage = !metaLoaded || isLoadingRows
    ? 'Loading probe data…'
    : agents.length === 0
      ? 'No agents are reporting probe data yet.'
      : rows.length === 0
        ? 'No probe data yet for this agent.'
        : 'No targets match the selected filters.';

  return (
    <div className="app-container">
      <PageHeader config={config} active="probes" />
      <main className="main-content">
        <div className="container">
          <div className="page-heading">
            <div>
              <h2>Probes</h2>
              <p>Latency and packet loss from each node to the monitoring targets.</p>
            </div>
          </div>

          <div className="toolbar">
            <div className="toolbar-group">
              <select value={agent} onChange={(e) => setAgent(e.target.value)} className="select" aria-label="Agent" disabled={agents.length === 0}>
                {agents.length === 0 && <option value="">{metaLoaded ? 'No agents' : 'Loading…'}</option>}
                {agents.map((a) => (
                  <option key={a} value={a}>{a}</option>
                ))}
              </select>
              <select value={locSel} onChange={(e) => setLocationFilter(e.target.value)} className="select" aria-label="Location">
                <option value="all">All locations</option>
                {locations.map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
              <select value={ispSel} onChange={(e) => setIspFilter(e.target.value)} className="select" aria-label="ISP">
                <option value="all">All ISPs</option>
                {isps.map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
              <select value={protoSel} onChange={(e) => setProtocolFilter(e.target.value)} className="select" aria-label="Protocol">
                <option value="all">All protocols</option>
                {protocols.map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
            </div>
            <div className="segmented" role="radiogroup" aria-label="Time window">
              {WINDOWS.map((w) => (
                <button
                  key={w}
                  type="button"
                  role="radio"
                  className={`segmented-item${windowSel === w ? ' active' : ''}`}
                  aria-checked={windowSel === w}
                  onClick={() => setWindowSel(w)}
                >
                  {w}
                </button>
              ))}
            </div>
          </div>

          {error && (
            <div className="banner banner-error" role="alert">
              <CircleExclamationPoint className="w-4 h-4" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <div className="table-wrap" ref={wrapRef} aria-busy={isLoadingRows || isStale}>
            <table className={`table table-sticky-first${isStale ? ' opacity-60' : ''}`}>
              <thead>
                <tr>
                  <th>Target</th>
                  <th>Location</th>
                  <th>ISP</th>
                  <th>Protocol</th>
                  {([['latest', 'Latest'], ['avg', 'Avg'], ['worst', 'Worst'], ['jitter', 'Jitter'], ['loss', 'Loss']] as [SortKey, string][]).map(([key, label]) => {
                    const active = sortKey === key;
                    const Icon = !active ? ArrowUpDown : sortDir === 'asc' ? ArrowUp : ArrowDown;
                    return (
                      <th key={key} aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                        <button type="button" className={`th-sort-button${active ? ' active' : ''}`} onClick={() => toggleSort(key)} title={`Sort by ${label}`}>
                          {label}
                          <Icon className={`w-3 h-3${active ? '' : ' opacity-40'}`} aria-hidden="true" />
                        </button>
                      </th>
                    );
                  })}
                  <th><span className="visually-hidden">Chart</span></th>
                </tr>
              </thead>
              <tbody>
                {sortedRows.map((r) => {
                  const isOpen = expanded.has(r.name);
                  const rowSeries = series[`${agent}|${windowSel}|${r.name}`];
                  return (
                    <Fragment key={r.name}>
                      <tr className="row-hover">
                        <td className="font-medium">{r.name}</td>
                        <td className="u-text-muted">{r.location || '—'}</td>
                        <td className="u-text-muted">{r.isp || '—'}</td>
                        <td><span className="chip mono">{r.protocol === 'TCP' ? `TCP:${r.port}` : (r.protocol || '—')}</span></td>
                        <td className="num">{ms(r.has_latest, r.latest_ms)}</td>
                        <td className="num">{ms(r.has_avg, r.avg_ms)}</td>
                        <td className="num">{ms(r.has_worst, r.worst_ms)}</td>
                        <td className="num">{ms(r.has_jitter, r.jitter_ms)}</td>
                        <td className="num">{r.has_data ? <span className={lossClass(r.loss_pct)}>{formatPct(r.loss_pct)}</span> : '—'}</td>
                        <td>
                          <button
                            type="button"
                            className="row-action"
                            onClick={() => toggleExpand(r.name)}
                            aria-label={isOpen ? `Hide latency chart for ${r.name}` : `Show latency chart for ${r.name}`}
                            aria-expanded={isOpen}
                          >
                            <ChevronDown className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr>
                          <td colSpan={10} className="probes-chart-cell">
                            <div className="probes-chart-sticky" style={wrapWidth ? { width: `${wrapWidth}px` } : undefined}>
                              {rowSeries
                                ? <LatencyChart points={rowSeries} name={r.name} />
                                : <div className="latency-chart-empty">Loading…</div>}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {sortedRows.length === 0 && (
                  <tr>
                    <td colSpan={10} className="table-empty">{emptyMessage}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </main>
      <PageFooter config={config} />
    </div>
  );
}
