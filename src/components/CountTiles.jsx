// A compact row of job counts by state. Zero counts are dimmed so the eye
// lands on what is non-zero; Failed is highlighted only when there are any.
const STATES = [
    ['waiting', 'Waiting', 'var(--tone-info)'],
    ['active', 'Active', 'var(--tone-warn)'],
    ['delayed', 'Delayed', 'var(--tone-note)'],
    ['failed', 'Failed', 'var(--tone-bad)'],
    ['completed', 'Completed', 'var(--tone-good)'],
];

export default function CountTiles({ counts, onSelect, selected }) {
    if (!counts) return null;
    return (
        <div className="count-tiles" role="list">
            {STATES.map(([key, label, color]) => {
                const value = counts[key] || 0;
                const Tag = onSelect ? 'button' : 'div';
                return (
                    <Tag
                        key={key}
                        type={onSelect ? 'button' : undefined}
                        role="listitem"
                        className={`count-tile${selected === key ? ' selected' : ''}${key === 'failed' && value > 0 ? ' alert' : ''}`}
                        onClick={onSelect ? () => onSelect(key) : undefined}
                        aria-pressed={onSelect ? selected === key : undefined}
                    >
                        <span className="count-tile-label">{label}</span>
                        <span className="count-tile-value" style={{ color: value > 0 ? color : 'var(--text-tertiary)' }}>
                            {value.toLocaleString()}
                        </span>
                    </Tag>
                );
            })}
        </div>
    );
}
