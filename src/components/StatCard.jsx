import { TrendingUp, TrendingDown } from 'lucide-react';

export default function StatCard({ icon: IconComponent, label, value, color = 'primary', trend, onClick }) {
    // A tone only colours the icon and the number. The tile itself stays flat.
    const colorMap = {
        primary: { bg: 'var(--bg-glass)', border: 'var(--border-color)', text: 'var(--text-primary)' },
        success: { bg: 'var(--bg-glass)', border: 'var(--border-color)', text: 'var(--tone-good)' },
        warning: { bg: 'var(--bg-glass)', border: 'var(--border-color)', text: 'var(--tone-warn)' },
        error: { bg: 'var(--bg-glass)', border: 'var(--border-color)', text: 'var(--tone-bad)' },
        info: { bg: 'var(--bg-glass)', border: 'var(--border-color)', text: 'var(--tone-info)' },
    };

    const colors = colorMap[color] || colorMap.primary;

    const cardStyle = {
        padding: '1rem 1.1rem',
        background: colors.bg,
        borderRadius: 'var(--radius-lg)',
        border: `1px solid ${colors.border}`,
        transition: 'var(--transition)',
        cursor: onClick ? 'pointer' : 'default',
        display: 'block',
        width: '100%',
        textAlign: 'left',
        font: 'inherit',
        color: 'inherit'
    };

    const content = (
        <>
            <div className="flex items-center justify-between mb-2">
                {IconComponent && <IconComponent size={20} style={{ color: colors.text }} />}
                {trend && (
                    <span
                        className="badge"
                        style={{
                            background: trend.positive ? 'var(--tint-good)' : 'var(--tint-bad)',
                            color: trend.positive ? 'var(--tone-good)' : 'var(--tone-bad)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.25rem'
                        }}
                    >
                        {trend.positive ? <TrendingUp size={14} /> : <TrendingDown size={14} />}
                        {trend.value}
                    </span>
                )}
            </div>

            <div className="text-xs" style={{ color: 'var(--text-tertiary)', marginBottom: '0.5rem' }}>
                {label}
            </div>

            <div className="font-bold" style={{ fontSize: '1.6rem', fontFamily: 'var(--font-data)', color: colors.text }}>
                {typeof value === 'number' ? value.toLocaleString() : value}
            </div>
        </>
    );

    // Render as a real button when interactive so it's keyboard accessible.
    if (onClick) {
        return (
            <button
                type="button"
                className="stat-card"
                style={{ ...cardStyle, border: `1px solid ${colors.border}` }}
                onClick={onClick}
                aria-label={`${label}: ${value}`}
            >
                {content}
            </button>
        );
    }

    return (
        <div className="stat-card" style={cardStyle}>
            {content}
        </div>
    );
}
