// Design specimen, dev server only: http://localhost:5174/preview/looks.html
//
// The real components and the real stylesheet, fed with fixed numbers, so each
// look can be checked without a login or a Redis. It is not part of the build
// (index.html is the only entry). The fixture is a real moment: production,
// 2026-11-27 21:50 UTC, one order lane blocked behind a single job.
import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';
import { Home, Cable, Settings, Users, User, BarChart3, ListTodo, Layers, Gauge, TrendingUp, Target, Bell, Search, Edit, Trash2, RotateCw } from 'lucide-react';
import '../src/styles/index.css';
import { LOOKS, setLook, useLook } from '../src/utils/look';
import { buildRows, buildVerdict } from '../src/utils/board';
import Verdict from '../src/components/Verdict';
import QueueBoard from '../src/components/QueueBoard';
import CountTiles from '../src/components/CountTiles';
import LookPicker from '../src/components/LookPicker';

const q = (state, added, processed, ready = 0, extra = {}) => ({
    state, paused: false, blocked: null, backlog: { ready }, rate: { addedPerMin: added, processedPerMin: processed }, eta: { atNetRateMs: null }, ...extra,
});

const INCIDENT = {
    counts: {
        'emails-shard-3': { waiting: 145, active: 1 },
        'uploads-queue': {}, 'emails-shard-7': {}, 'profile-sync-queue': {}, 'emails-shard-0': {},
        'emails-shard-5': { waiting: 12, active: 1 }, 'crm-sync-queue': {}, 'signup-queue': {},
        'invoice-email-queue': { failed: 2 }, 'account-reset-queue': { paused: true, waiting: 1 }, 'reminders-queue': {}, 'live-stats-queue': {},
    },
    flow: {
        'emails-shard-3': q('busy', 42, 0, 145, { blocked: { jobId: 'sync-2ff06efa-7a14', runningMs: 298000, quietMs: 298000, typicalMs: 1040, waiting: 145 } }),
        'uploads-queue': q('keeping-up', 354, 356),
        'emails-shard-7': q('keeping-up', 121, 114),
        'profile-sync-queue': q('keeping-up', 80, 80),
        'emails-shard-0': q('keeping-up', 58, 58),
        'emails-shard-5': q('draining', 39, 61, 12, { eta: { atNetRateMs: 33000 } }),
        'crm-sync-queue': q('keeping-up', 35, 35),
        'signup-queue': q('keeping-up', 30, 30),
        'invoice-email-queue': q('keeping-up', 0.4, 0.4),
        'account-reset-queue': q('paused', 0, 0, 1, { paused: true }),
        'reminders-queue': q('idle', 0, 0),
        'live-stats-queue': q('idle', 0, 0),
    },
};

const wave = (base, swing, n = 30, tail = null) => Array.from({ length: n }, (_, i) => {
    if (tail && i >= n - tail.length) return tail[i - (n - tail.length)];
    return Math.max(0, base + Math.sin(i * 1.3) * swing + Math.cos(i * 0.7) * swing * 0.6);
});
const SPARKS = {
    'emails-shard-3': wave(32, 5, 30, [19, 6, 0, 0]),
    'uploads-queue': wave(350, 40), 'emails-shard-7': wave(115, 18), 'profile-sync-queue': wave(80, 9), 'emails-shard-0': wave(58, 8),
    'emails-shard-5': wave(40, 7, 30, [22, 30, 58, 61]), 'crm-sync-queue': wave(35, 4), 'signup-queue': wave(30, 5), 'invoice-email-queue': wave(0.4, 0.3),
};

const names = Object.keys(INCIDENT.counts);
const calmFlow = { ...INCIDENT.flow, 'emails-shard-3': q('keeping-up', 23, 23), 'emails-shard-5': q('keeping-up', 40, 40), 'account-reset-queue': q('idle', 0, 0) };
const calmCounts = { ...INCIDENT.counts, 'emails-shard-3': {}, 'emails-shard-5': {}, 'invoice-email-queue': {}, 'account-reset-queue': {} };

const NAV = [[Home, 'Home'], [Cable, 'Connections'], [Settings, 'Settings'], [Users, 'Users'], [User, 'Profile']];
const TABS = [[BarChart3, 'Overview'], [ListTodo, 'Queues'], [Layers, 'All Jobs'], [Gauge, 'Throughput'], [TrendingUp, 'Stats'], [Target, 'SLOs'], [Bell, 'Alerts']];

function Specimen() {
    const look = useLook();
    const [calm, setCalm] = useState(false);
    const rows = buildRows(names, calm ? calmCounts : INCIDENT.counts, calm ? calmFlow : INCIDENT.flow);
    const verdict = buildVerdict(rows);
    const noop = () => {};

    return (
        <div className="app-layout">
            <nav className="sidebar" aria-label="Primary">
                <div className="sidebar-header">
                    <a className="brand" href="#top"><span className="brand-mark" aria-hidden="true" /><span className="brand-name">BullMQ</span><span className="brand-sub">Dashboard</span></a>
                </div>
                <div className="sidebar-nav">
                    {NAV.map(([Icon, label]) => (
                        <a key={label} href="#top" className={`sidebar-item${label === 'Connections' ? ' active' : ''}`}>
                            <span className="sidebar-item-icon"><Icon size={20} aria-hidden="true" /></span>
                            <span className="sidebar-item-label">{label}</span>
                        </a>
                    ))}
                </div>
                <div style={{ flex: 1 }} />
                <div className="sidebar-footer">
                    <div className="sidebar-user">
                        <div className="sidebar-user-avatar" aria-hidden="true">H</div>
                        <div className="sidebar-user-info"><div className="sidebar-user-name">hamzasgd</div><div className="text-xs">admin</div><button className="sidebar-logout-btn">Logout</button></div>
                    </div>
                </div>
            </nav>

            <div className="app-content" id="top">
                <div className="breadcrumb">
                    <span className="breadcrumb-item">Home</span><span className="breadcrumb-separator">/</span>
                    <span className="breadcrumb-item">Connections</span><span className="breadcrumb-separator">/</span>
                    <span className="breadcrumb-item">Production</span><span className="breadcrumb-separator">/</span>
                    <span className="breadcrumb-item active">Queues</span>
                </div>
                <div className="container">
                    <div className="flex gap-1 mb-3" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                        <div className="segmented" role="group" aria-label="Look">
                            {LOOKS.map((option) => (
                                <button key={option.id} type="button" className={look === option.id ? 'active' : ''} onClick={() => setLook(option.id)}>{option.name}</button>
                            ))}
                        </div>
                        <div className="segmented" role="group" aria-label="Moment">
                            <button type="button" className={!calm ? 'active' : ''} onClick={() => setCalm(false)}>One queue blocked</button>
                            <button type="button" className={calm ? 'active' : ''} onClick={() => setCalm(true)}>All calm</button>
                        </div>
                    </div>

                    <div className="card mb-4" style={{ padding: '1.25rem 1.5rem' }}>
                        <div className="flex justify-between items-start page-header" style={{ gap: '1rem' }}>
                            <div>
                                <h2 style={{ margin: 0, marginBottom: '0.5rem' }}>Production</h2>
                                <div className="flex gap-1 items-center" style={{ flexWrap: 'wrap' }}>
                                    <span className="badge badge-primary">localhost:6379</span>
                                    <span className="badge badge-info">DB 0</span>
                                    <span className="badge badge-warning">read-only</span>
                                    <span className="badge badge-success"><span className="status-dot online" /> Online</span>
                                </div>
                            </div>
                            <div className="flex gap-2 page-header-actions">
                                <button className="btn btn-secondary btn-small"><Search size={16} /> Test</button>
                                <button className="btn btn-secondary btn-small"><Edit size={16} /> Edit</button>
                                <button className="btn btn-danger-ghost btn-small"><Trash2 size={16} /> Delete</button>
                            </div>
                        </div>
                    </div>

                    <div className="tabs-nav mb-4">
                        {TABS.map(([Icon, label]) => (
                            <button key={label} className={`tab-item${label === 'Queues' ? ' active' : ''}`}><Icon size={18} /><span>{label}</span></button>
                        ))}
                    </div>

                    <Verdict verdict={verdict} title="Production" queueCount={63} updatedAt={Date.UTC(2026, 10, 27, 21, 50, 18)} onOpenQueue={noop} />
                    <QueueBoard rows={rows} sparks={SPARKS} look={look} onOpen={noop} />

                    <div className="card mt-4">
                        <h3 style={{ marginBottom: '0.35rem' }}>Look</h3>
                        <LookPicker />
                    </div>

                    <h3 className="mt-4">The rest of the kit</h3>
                    <div className="mb-3"><CountTiles counts={{ waiting: 124, active: 1, delayed: 0, failed: 6, completed: 8724 }} onSelect={noop} selected="waiting" /></div>
                    <div className="grid grid-2 mb-3">
                        <div className="card">
                            <h3>Failure causes</h3>
                            <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>1 distinct cause across 6 sampled of 6 failed</p>
                            <div className="alert alert-error mt-2">Order 19076815585507 is not in the local database yet</div>
                            <div className="alert alert-info">Messages are normalized so the same bug groups together.</div>
                            <div className="flex gap-1 mt-2" style={{ flexWrap: 'wrap' }}>
                                <button className="btn btn-primary"><RotateCw size={16} /> Retry all 6</button>
                                <button className="btn btn-secondary">Cancel</button>
                                <button className="btn btn-success">Resume</button>
                                <button className="btn btn-danger">Delete 6</button>
                                <button className="btn btn-primary" disabled>Disabled</button>
                            </div>
                        </div>
                        <div className="card">
                            <h3>Edit connection</h3>
                            <div className="form-group"><label className="form-label" htmlFor="sp-name">Name</label><input id="sp-name" className="form-input" defaultValue="Production" /></div>
                            <div className="form-group"><label className="form-label" htmlFor="sp-tz">Show times in</label><select id="sp-tz" className="form-select"><option>My local time</option><option>UTC</option></select></div>
                            <label className="flex gap-1 items-center text-sm"><input type="checkbox" className="form-checkbox" defaultChecked /> Read-only: nothing in this Redis can be changed</label>
                            <pre className="mt-2"><code>{'{ "shop": "example.myshopify.com", "webhookTopic": "ORDERS_UPDATED" }'}</code></pre>
                        </div>
                    </div>
                    <div className="table-container">
                        <table className="data-table">
                            <thead><tr><th>ID</th><th>Shop</th><th>Name</th><th className="num">Attempts</th><th>Timestamp</th><th>Actions</th></tr></thead>
                            <tbody>
                                {['007b1a8b-2651', '2d0cfa69-db24', 'f67d09b7-e372'].map((id) => (
                                    <tr key={id}>
                                        <td><code>REFUNDS_CREATE-{id}</code></td><td><span className="badge badge-info">example.myshopify.com</span></td><td>refund-create-process</td>
                                        <td className="num">8</td><td>27 Nov 2026, 19:32:06</td>
                                        <td><div className="flex gap-1"><button className="btn btn-success btn-small" aria-label="Retry"><RotateCw size={14} /></button><button className="btn btn-danger btn-small" aria-label="Delete"><Trash2 size={14} /></button></div></td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>
    );
}

ReactDOM.createRoot(document.getElementById('root')).render(<Specimen />);
