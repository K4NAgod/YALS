import React, { useState, useMemo, useCallback } from 'react';
import { Server, ChevronDown, Search } from 'lucide-react';
import { AgentGroupData, Agent } from '../types/yals';

interface AgentItemProps {
  agent: Agent;
  isExpanded: boolean;
  isSelected: boolean;
  isOnline: boolean;
  disabled?: boolean;
  onSelect: (name: string) => void;
  onToggleDetails: (name: string) => void;
}

const AgentItem: React.FC<AgentItemProps> = React.memo(({
  agent,
  isExpanded,
  isSelected,
  isOnline,
  disabled = false,
  onSelect,
  onToggleDetails
}) => {
  const details = agent.details;
  const subtitle = [details?.location, details?.datacenter].filter(Boolean).join(' · ');
  const hasMore = !!(details?.test_ip || details?.description);
  const detailsId = `node-details-${agent.name.replace(/[^A-Za-z0-9_-]/g, '_')}`;

  return (
    <div className={`node-item${isOnline ? '' : ' offline'}${isSelected ? ' selected' : ''}${disabled ? ' is-disabled' : ''}`}>
      <div className="node-item-row">
        <button
          type="button"
          className="node-main"
          onClick={() => onSelect(agent.name)}
          disabled={disabled || !isOnline}
          aria-pressed={isSelected}
          title={isOnline ? `Use ${agent.name}` : `${agent.name} is offline`}
        >
          <span className={`status-indicator${isOnline ? ' online' : ''}`} aria-hidden="true" />
          <span className="node-text">
            <span className="node-name">{agent.name}</span>
            {subtitle && <span className="node-meta">{subtitle}</span>}
          </span>
          <span className="visually-hidden">{isOnline ? '(online)' : '(offline)'}</span>
        </button>
        {hasMore && (
          <button
            type="button"
            className="node-expand"
            onClick={() => onToggleDetails(agent.name)}
            aria-expanded={isExpanded}
            aria-controls={detailsId}
            aria-label={isExpanded ? `Hide details for ${agent.name}` : `Show details for ${agent.name}`}
          >
            <ChevronDown className="w-4 h-4" />
          </button>
        )}
      </div>

      {isExpanded && hasMore && (
        <dl className="node-details" id={detailsId}>
          {details?.test_ip && (
            <>
              <dt>Test IP</dt>
              <dd className="mono">{details.test_ip}</dd>
            </>
          )}
          {details?.description && (
            <>
              <dt>About</dt>
              <dd>{details.description}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
});

AgentItem.displayName = 'AgentItem';

interface AgentSelectorProps {
  groups: AgentGroupData;
  selectedAgent: string | null;
  disabled?: boolean;
  loading?: boolean;
  onSelectAgent: (agentName: string) => void;
}

// Show a search box once there are enough nodes for it to help.
const SEARCH_THRESHOLD = 8;

export const AgentSelector: React.FC<AgentSelectorProps> = React.memo(({
  groups,
  selectedAgent,
  disabled = false,
  loading = false,
  onSelectAgent
}) => {
  const [selectedGroup, setSelectedGroup] = useState('all');
  const [expandedAgent, setExpandedAgent] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const groupList = useMemo(() => {
    if (Array.isArray(groups)) {
      return groups
        .filter(group => Array.isArray(group.agents))
        .map(group => ({ name: group.name, agents: group.agents }));
    }
    return Object.entries(groups)
      .filter(([, agents]) => Array.isArray(agents))
      .map(([name, agents]) => ({ name, agents }));
  }, [groups]);

  // Across groups, follow the operator-defined order from the control panel
  // (groups alone would list one group's nodes before the next group's).
  const allAgents = useMemo(() => {
    const flat = groupList.flatMap(group => group.agents);
    return flat.every(a => typeof a.sort_index === 'number')
      ? [...flat].sort((a, b) => (a.sort_index as number) - (b.sort_index as number))
      : flat;
  }, [groupList]);

  // A group that disappeared (agents regrouped/removed) falls back to "all"
  // instead of leaving the list stuck on an empty filter.
  const activeGroup = selectedGroup === 'all' || groupList.some(g => g.name === selectedGroup) ? selectedGroup : 'all';

  const filteredAgents = useMemo(() => {
    const inGroup = activeGroup === 'all'
      ? allAgents
      : groupList.find(group => group.name === activeGroup)?.agents || [];
    const q = query.trim().toLowerCase();
    if (!q) return inGroup;
    return inGroup.filter(agent =>
      [agent.name, agent.details?.location, agent.details?.datacenter]
        .some(v => (v || '').toLowerCase().includes(q))
    );
  }, [allAgents, groupList, query, activeGroup]);

  const { onlineAgents, offlineAgents } = useMemo(() => ({
    onlineAgents: filteredAgents.filter(agent => agent.status === 1),
    offlineAgents: filteredAgents.filter(agent => agent.status !== 1)
  }), [filteredAgents]);

  const totalOnline = useMemo(() => allAgents.filter(agent => agent.status === 1).length, [allAgents]);

  const toggleDetails = useCallback((name: string) => {
    setExpandedAgent(current => (current === name ? null : name));
  }, []);

  const renderAgent = (agent: Agent, online: boolean) => (
    <AgentItem
      key={agent.name}
      agent={agent}
      isExpanded={expandedAgent === agent.name}
      isSelected={selectedAgent === agent.name}
      isOnline={online}
      disabled={disabled}
      onSelect={onSelectAgent}
      onToggleDetails={toggleDetails}
    />
  );

  return (
    <section className="card" aria-labelledby="nodes-heading">
      <div className="card-header">
        <h2 className="card-title" id="nodes-heading">
          <Server className="w-4 h-4" aria-hidden="true" />
          Nodes
        </h2>
        {groupList.length > 1 ? (
          <select
            value={activeGroup}
            onChange={(e) => setSelectedGroup(e.target.value)}
            className="select select-sm"
            disabled={disabled}
            aria-label="Filter by group"
          >
            <option value="all">All groups</option>
            {groupList.map(group => (
              <option key={group.name} value={group.name}>
                {group.name} ({group.agents.length})
              </option>
            ))}
          </select>
        ) : (
          <span className="chip success tabular">{totalOnline}/{allAgents.length} online</span>
        )}
      </div>

      {allAgents.length >= SEARCH_THRESHOLD && (
        <div className="node-search">
          <Search className="w-4 h-4" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search name or location"
            aria-label="Search nodes"
            className="input input-sm"
          />
        </div>
      )}

      <div className="node-list-scroll">
        {loading && allAgents.length === 0 ? (
          <div className="node-list" aria-hidden="true">
            {[0, 1, 2].map(i => <div key={i} className="skeleton node-skeleton" />)}
          </div>
        ) : filteredAgents.length === 0 ? (
          <div className="empty-state">
            {allAgents.length === 0 ? 'No nodes available yet.' : 'No nodes match your filter.'}
          </div>
        ) : (
          <div className="node-list">
            {onlineAgents.map(agent => renderAgent(agent, true))}
            {offlineAgents.length > 0 && (
              <>
                <div className="node-section-label">Offline · {offlineAgents.length}</div>
                {offlineAgents.map(agent => renderAgent(agent, false))}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
});

AgentSelector.displayName = 'AgentSelector';
