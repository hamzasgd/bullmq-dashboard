import { useMemo, useState } from 'react';
import { Search, ArrowUpDown, ArrowDown, ArrowUp } from 'lucide-react';
import Sparkline from './Sparkline';
import { attentionScore, formatRate, pipeFill, pipeHeight } from '../utils/board';

// Every queue of a connection, one row each, worst first. Search by name,
// filter to the ones that need a look, sort by any column. In the flow look
// the same rows are drawn as pipes instead of a table.
const FILTERS = [
    ['all', 'All'],
    ['attention', 'Needs a look'],
    ['busy', 'Busy'],
    ['paused', 'Paused'],
];

const COLUMNS = [
    ['inPerMin', 'In/min'],
    ['outPerMin', 'Out/min'],
    ['waiting', 'Waiting'],
    ['failed', 'Failed'],
];

const wantsLook = (row) => row.needsYou || row.failed > 0;
const isBusy = (row) => row.waiting + row.active > 0;

const openOnKey = (onOpen, name) => (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onOpen(name);
    }
};

function BoardTable({ rows, sparks, onOpen, renderBadges, sort, toggleSort }) {
    const sortIcon = (key) => {
        if (sort.key !== key) return <ArrowUpDown size={12} aria-hidden="true" style={{ opacity: 0.4 }} />;
        return sort.dir === 'asc' ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />;
    };
    const ariaSort = (key) => (sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');

    return (
        <div className="table-container">
            <table className="data-table board-table">
                <thead>
                    <tr>
                        <th aria-sort={ariaSort('name')}>
                            <button type="button" className="th-sort" onClick={() => toggleSort('name')}>Queue {sortIcon('name')}</button>
                        </th>
                        {COLUMNS.map(([key, label]) => (
                            <th key={key} className="num" aria-sort={ariaSort(key)}>
                                <button type="button" className="th-sort" onClick={() => toggleSort(key)}>{label} {sortIcon(key)}</button>
                            </th>
                        ))}
                        <th>Last hour</th>
                        <th className="state">State</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map((row) => (
                        <tr
                            key={row.name}
                            className={`row-link${row.needsYou ? ' needs-you' : ''}${row.quiet ? ' is-quiet' : ''}`}
                            tabIndex={0}
                            onClick={() => onOpen(row.name)}
                            onKeyDown={openOnKey(onOpen, row.name)}
                            aria-label={`Open queue ${row.name}${row.label ? `, ${row.label}` : ''}`}
                        >
                            <td>
                                <span className="queue-name">{row.name}</span>
                                {renderBadges?.(row.counts)}
                            </td>
                            {COLUMNS.map(([key]) => {
                                const value = row[key];
                                const isRate = key === 'inPerMin' || key === 'outPerMin';
                                const text = value === null ? '…' : isRate ? formatRate(value) : value.toLocaleString();
                                return (
                                    <td key={key} className={`num${!value ? ' zero' : ''}${key === 'failed' && value > 0 ? ' danger' : ''}`}>
                                        {text}
                                    </td>
                                );
                            })}
                            <td className="spark">
                                <Sparkline values={sparks?.[row.name]} label={`Jobs finished each minute over the last hour for ${row.name}`} />
                            </td>
                            <td className="state">{row.label || '…'}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function pipeNote(row) {
    const inside = row.waiting > 0 ? `${row.waiting.toLocaleString()} inside` : null;
    const failed = row.failed > 0 ? `${row.failed.toLocaleString()} failed` : null;
    let lead = null;
    if (row.state === 'blocked') lead = `plugged ${row.label.replace('blocked ', '')}`;
    else if (row.state && row.state !== 'keeping-up' && row.state !== 'idle') lead = row.label;
    return [lead, inside, failed].filter(Boolean).join(' · ');
}

function Pipes({ rows, onOpen, renderBadges }) {
    const maxRate = Math.max(0, ...rows.map((row) => Math.max(row.inPerMin || 0, row.outPerMin || 0)));
    return (
        <div className="pipes" role="list">
            <div className="pipe-head" aria-hidden="true">
                <span>Queue</span>
                <span className="pipe-in">In</span>
                <span className="pipe-legend"><span>wider pipe = more jobs a minute</span><span>filled = jobs inside</span></span>
                <span>Out</span>
                <span />
            </div>
            {rows.map((row) => {
                const rate = Math.max(row.inPerMin || 0, row.outPerMin || 0);
                const moving = (row.outPerMin || 0) > 0 && !row.paused && row.state !== 'blocked';
                const empty = rate === 0 && row.waiting === 0 && row.active === 0;
                // Faster queues run their dashes faster: 0.5 s to 2.4 s a cycle.
                const speed = maxRate > 0 ? `${(2.4 - 1.9 * Math.sqrt(Math.min(1, rate / maxRate))).toFixed(2)}s` : '2.4s';
                const note = pipeNote(row);
                return (
                    <div
                        key={row.name}
                        role="listitem"
                        className={`pipe-row row-link${row.needsYou ? ' needs-you' : ''}`}
                        tabIndex={0}
                        onClick={() => onOpen(row.name)}
                        onKeyDown={openOnKey(onOpen, row.name)}
                        aria-label={`Open queue ${row.name}: ${formatRate(row.inPerMin)} in and ${formatRate(row.outPerMin)} out a minute${note ? `, ${note}` : ''}`}
                    >
                        <span>
                            <span className="queue-name">{row.name}</span>
                            {renderBadges?.(row.counts)}
                        </span>
                        <span className="pipe-in">{row.inPerMin === null ? '…' : formatRate(row.inPerMin)}</span>
                        <div
                            className={`pipe${empty ? ' is-empty' : ''}${row.paused ? ' is-paused' : ''}`}
                            style={{ height: pipeHeight(rate, maxRate) }}
                        >
                            {row.waiting > 0 && <div className="pipe-fill" style={{ width: `${pipeFill(row.waiting)}%` }} />}
                            {row.waiting === 0 && moving && <div className="pipe-flow" style={{ '--pipe-speed': speed }} />}
                            {row.state === 'blocked' && <div className="pipe-plug" />}
                        </div>
                        <span>{row.outPerMin === null ? '…' : formatRate(row.outPerMin)}</span>
                        <span className="pipe-note">{note}</span>
                    </div>
                );
            })}
        </div>
    );
}

export default function QueueBoard({ rows, sparks, look, onOpen, renderBadges }) {
    const [query, setQuery] = useState('');
    const [filter, setFilter] = useState('all');
    const [sort, setSort] = useState({ key: 'attention', dir: 'desc' });

    const visible = useMemo(() => {
        const q = query.trim().toLowerCase();
        const list = rows.filter((row) => {
            if (q && !row.name.toLowerCase().includes(q)) return false;
            if (filter === 'attention') return wantsLook(row);
            if (filter === 'busy') return isBusy(row);
            if (filter === 'paused') return row.paused;
            return true;
        });
        const dir = sort.dir === 'asc' ? 1 : -1;
        return list.sort((a, b) => {
            if (sort.key === 'name') return dir * a.name.localeCompare(b.name);
            const va = sort.key === 'attention' ? attentionScore(a) : (a[sort.key] || 0);
            const vb = sort.key === 'attention' ? attentionScore(b) : (b[sort.key] || 0);
            return dir * (va - vb) || a.name.localeCompare(b.name);
        });
    }, [rows, query, filter, sort]);

    const counts = {
        all: rows.length,
        attention: rows.filter(wantsLook).length,
        busy: rows.filter(isBusy).length,
        paused: rows.filter((row) => row.paused).length,
    };

    const toggleSort = (key) => {
        setSort((s) => (s.key === key ? { key, dir: s.dir === 'desc' ? 'asc' : 'desc' } : { key, dir: key === 'name' ? 'asc' : 'desc' }));
    };

    return (
        <div className="board">
            <div className="table-toolbar">
                <label className="search-field">
                    <Search size={15} aria-hidden="true" />
                    <input
                        type="search"
                        placeholder={`Search ${rows.length} queues`}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        aria-label="Search queues by name"
                    />
                </label>
                <div className="segmented" role="group" aria-label="Show">
                    {FILTERS.map(([key, label]) => (
                        <button
                            key={key}
                            type="button"
                            className={filter === key ? 'active' : ''}
                            aria-pressed={filter === key}
                            onClick={() => setFilter(key)}
                            disabled={key !== 'all' && counts[key] === 0}
                        >
                            {label} <span className="segmented-count">{counts[key]}</span>
                        </button>
                    ))}
                </div>
                {sort.key !== 'attention' && (
                    <button type="button" className="btn btn-secondary btn-small" onClick={() => setSort({ key: 'attention', dir: 'desc' })}>
                        Worst first
                    </button>
                )}
            </div>

            {visible.length === 0 ? (
                <p className="text-center text-sm" style={{ padding: '2rem', color: 'var(--text-tertiary)' }}>
                    No queues match{query ? ` "${query}"` : ''}.
                </p>
            ) : look === 'flow' ? (
                <Pipes rows={visible} onOpen={onOpen} renderBadges={renderBadges} />
            ) : (
                <BoardTable rows={visible} sparks={sparks} onOpen={onOpen} renderBadges={renderBadges} sort={sort} toggleSort={toggleSort} />
            )}
        </div>
    );
}
