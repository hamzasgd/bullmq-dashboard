// Prometheus text exposition format (version 0.0.4). Pure.

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

export function escapeLabelValue(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatValue(v) {
    if (v === Infinity) return '+Inf';
    if (v === -Infinity) return '-Inf';
    return String(v);
}

// families: [{ name, help, type: 'gauge' | 'counter', samples: [{ labels, value }] }]
// Samples with a null/undefined/NaN value are skipped; empty families are omitted.
export function formatMetrics(families) {
    const lines = [];
    for (const f of families) {
        if (!NAME_RE.test(f.name)) throw new Error(`Invalid metric name ${f.name}`);
        const samples = f.samples.filter((s) => s.value !== null && s.value !== undefined && !Number.isNaN(Number(s.value)));
        if (samples.length === 0) continue;
        lines.push(`# HELP ${f.name} ${f.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}`);
        lines.push(`# TYPE ${f.name} ${f.type}`);
        for (const s of samples) {
            const labels = Object.entries(s.labels || {})
                .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
                .join(',');
            lines.push(`${f.name}${labels ? `{${labels}}` : ''} ${formatValue(Number(s.value))}`);
        }
    }
    return `${lines.join('\n')}\n`;
}
