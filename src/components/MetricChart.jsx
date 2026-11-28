import { useState, useRef } from 'react';

// Small time-series line chart: one y-axis from zero, recessive grid, 2px
// lines, gaps where a value is missing, and a crosshair + tooltip on hover.
// Series colours are validated categorical slots for the dark card surface
// (blue, orange). Text always uses text colours, never the series colour.
export const SERIES_COLORS = ['var(--series-1)', 'var(--series-2)'];

const W = 600;
const H = 150;
const PAD = { top: 10, right: 12, bottom: 22, left: 48 };

function niceMax(v) {
    if (!(v > 0)) return 1;
    const exp = 10 ** Math.floor(Math.log10(v));
    const n = v / exp;
    const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return step * exp;
}

const timeLabel = (ms, spanMs) => {
    const d = new Date(ms);
    return spanMs > 2 * 86400000
        ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
        : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
};

export default function MetricChart({ title, points, series, format = (v) => String(v), from, to }) {
    const [hover, setHover] = useState(null);
    const svgRef = useRef(null);
    const values = points.flatMap((p) => series.map((s) => p[s.key])).filter((v) => v !== null && v !== undefined);
    const yMax = niceMax(Math.max(0, ...values));
    const x0 = from ?? points[0]?.at ?? 0;
    const x1 = to ?? points[points.length - 1]?.at ?? 1;
    const span = Math.max(1, x1 - x0);
    const px = (t) => PAD.left + ((t - x0) / span) * (W - PAD.left - PAD.right);
    const py = (v) => H - PAD.bottom - (v / yMax) * (H - PAD.top - PAD.bottom);

    const pathFor = (key) => {
        let d = '';
        let pen = false;
        for (const p of points) {
            const v = p[key];
            if (v === null || v === undefined) { pen = false; continue; }
            d += `${pen ? 'L' : 'M'}${px(p.at).toFixed(1)},${py(v).toFixed(1)}`;
            pen = true;
        }
        return d;
    };

    const onMove = (e) => {
        const rect = svgRef.current.getBoundingClientRect();
        const x = ((e.clientX - rect.left) / rect.width) * W;
        let best = null;
        let bestDist = Infinity;
        points.forEach((p, i) => {
            const dist = Math.abs(px(p.at) - x);
            if (dist < bestDist) { best = i; bestDist = dist; }
        });
        setHover(best);
    };

    const hp = hover !== null ? points[hover] : null;
    const empty = values.length === 0;

    return (
        <div style={{ border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.6rem 0.75rem', background: 'var(--bg-tertiary)', position: 'relative' }}>
            <div className="flex gap-3" style={{ alignItems: 'baseline', flexWrap: 'wrap', marginBottom: '0.25rem' }}>
                <strong className="text-sm">{title}</strong>
                {series.length > 1 && series.map((s, i) => (
                    <span key={s.key} className="text-xs" style={{ color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                        <span style={{ width: 12, height: 2, background: SERIES_COLORS[i], display: 'inline-block', borderRadius: 1 }} />
                        {s.label}
                    </span>
                ))}
            </div>
            {empty ? (
                <p className="text-xs" style={{ color: 'var(--text-tertiary)', margin: '1.5rem 0' }}>No samples in this range.</p>
            ) : (
                <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={title}
                    onMouseMove={onMove} onMouseLeave={() => setHover(null)} style={{ display: 'block' }}>
                    {[0, 0.5, 1].map((f) => (
                        <g key={f}>
                            <line x1={PAD.left} x2={W - PAD.right} y1={py(yMax * f)} y2={py(yMax * f)} stroke="var(--chart-grid)" />
                            <text x={PAD.left - 6} y={py(yMax * f) + 3} fontSize="10" textAnchor="end" fill="var(--text-tertiary)">{format(yMax * f)}</text>
                        </g>
                    ))}
                    {[x0, x0 + span / 2, x1].map((t, i) => (
                        <text key={t} x={px(t)} y={H - 6} fontSize="10" fill="var(--text-tertiary)" textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}>
                            {timeLabel(t, span)}
                        </text>
                    ))}
                    {series.map((s, i) => (
                        <path key={s.key} d={pathFor(s.key)} fill="none" stroke={SERIES_COLORS[i]} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
                    ))}
                    {hp && (
                        <>
                            <line x1={px(hp.at)} x2={px(hp.at)} y1={PAD.top} y2={H - PAD.bottom} stroke="var(--chart-cursor)" />
                            {series.map((s, i) => hp[s.key] !== null && hp[s.key] !== undefined && (
                                <circle key={s.key} cx={px(hp.at)} cy={py(hp[s.key])} r="4" fill={SERIES_COLORS[i]} stroke="var(--bg-tertiary)" strokeWidth="2" />
                            ))}
                        </>
                    )}
                    <rect x={PAD.left} y={PAD.top} width={W - PAD.left - PAD.right} height={H - PAD.top - PAD.bottom} fill="transparent" />
                </svg>
            )}
            {hp && (
                <div className="text-xs" style={{
                    position: 'absolute', top: '1.8rem', left: px(hp.at) / W > 0.6 ? '0.75rem' : 'auto', right: px(hp.at) / W > 0.6 ? 'auto' : '0.75rem',
                    background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '6px', padding: '0.35rem 0.5rem', pointerEvents: 'none',
                }}>
                    <div style={{ color: 'var(--text-tertiary)' }}>{new Date(hp.at).toLocaleString()}</div>
                    {series.map((s, i) => (
                        <div key={s.key} style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', color: 'var(--text-primary)' }}>
                            <span style={{ width: 8, height: 8, borderRadius: 4, background: SERIES_COLORS[i], display: 'inline-block' }} />
                            {s.label}: <strong>{hp[s.key] === null || hp[s.key] === undefined ? '—' : format(hp[s.key])}</strong>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
