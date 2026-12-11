import React, { useState, useMemo, useCallback } from 'react';
import { Server, ChevronDown, Search } from 'lucide-react';
import { AgentGroupData, Agent } from '../types/yals';

interface AgentItemProps {
  agent: Agent;
  isExpanded: boolean;
  isSelected: boolean;
  isOnline: boolean;
  disabled?: boolean;
  onSelect: () => void;
  onToggleDetails: () => void;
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

  return (
    <div className={`agent-item-container ${isOnline ? 'online' : 'offline'} ${isSelected ? 'selected' : ''} ${disabled ? 'is-disabled' : ''}`}>
      <div className="agent-item-header">
        <button
          type="button"
          className="agent-item-main"
          onClick={onSelect}
          disabled={disabled || !isOnline}
          aria-pressed={isSelected}
          title={isOnline ? `Use ${agent.name}` : `${agent.name} is offline`}
        >
          <span className={`status-indicator ${isOnline ? 'online' : 'offline'}`} aria-label={isOnline ? 'Online' : 'Offline'} />
          <span className="min-w-0 flex-1 text-left">
            <span className={`agent-item-name ${isOnline ? 'u-text' : 'u-text-muted'}`}>{agent.name}</span>
            {subtitle && <span className="agent-details-text block truncate">{subtitle}</span>}
          </span>
        </button>
        {hasMore && (
          <button
            type="button"
            className="agent-item-expand"
            onClick={onToggleDetails}
            aria-expanded={isExpanded}
            aria-label={isExpanded ? 'Hide node details' : 'Show node details'}
          >
            <ChevronDown className={`w-4 h-4 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
          </button>
        )}
      </div>

      {isExpanded && hasMore && (
        <div className="agent-details">
          {details?.test_ip && (
            <p className="agent-details-text">
              <span className="font-medium">Test IP:</span> <span className="agent-details-mono">{details.test_ip}</span>
            </p>
          )}
          {details?.description && <p className="agent-details-text">{details.description}</p>}
        </div>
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

  const allAgents = useMemo(() => groupList.flatMap(group => group.agents), [groupList]);

  const filteredAgents = useMemo(() => {
    const inGroup = selectedGroup === 'all'
      ? allAgents
      : groupList.find(group => group.name === selectedGroup)?.agents || [];
    const q = query.trim().toLowerCase();
    if (!q) return inGroup;
    return inGroup.filter(agent =>
      [agent.name, agent.details?.location, agent.details?.datacenter]
        .some(v => (v || '').toLowerCase().includes(q))
    );
  }, [allAgents, groupList, query, selectedGroup]);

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
      onSelect={() => onSelectAgent(agent.name)}
      onToggleDetails={() => toggleDetails(agent.name)}
    />
  );

  return (
    <div className="panel-card">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Server className="w-4 h-4 u-text-muted flex-shrink-0" />
          <h2 className="text-base font-semibold u-text">Nodes</h2>
          <span className="text-xs u-text-muted whitespace-nowrap">{totalOnline}/{allAgents.length} online</span>
        </div>
        {groupList.length > 1 && (
          <select
            value={selectedGroup}
            onChange={(e) => setSelectedGroup(e.target.value)}
            className="command-select"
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
        )}
      </div>

      {allAgents.length >= SEARCH_THRESHOLD && (
        <div className="agent-search">
          <Search className="w-3.5 h-3.5 u-text-faint" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search nodes"
            aria-label="Search nodes"
            className="agent-search-input"
          />
        </div>
      )}

      {loading && allAgents.length === 0 ? (
        <div className="space-y-2" aria-hidden="true">
          {[0, 1, 2].map(i => <div key={i} className="agent-skeleton" />)}
        </div>
      ) : filteredAgents.length === 0 ? (
        <div className="text-center py-6 u-text-muted">
          <p className="text-sm">{allAgents.length === 0 ? 'No nodes available' : 'No nodes match your filter'}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {onlineAgents.map(agent => renderAgent(agent, true))}

          {offlineAgents.length > 0 && (
            <>
              <div className="border-t u-border pt-2 mt-4">
                <h3 className="text-xs font-medium u-text-muted mb-2">Offline</h3>
              </div>
              {offlineAgents.map(agent => renderAgent(agent, false))}
            </>
          )}
        </div>
      )}
    </div>
  );
});

AgentSelector.displayName = 'AgentSelector';
