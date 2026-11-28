import { formatTimestamp } from '../utils/dateUtils';

// The top of the queue board: what is happening, in words, before any number.
// The wording comes from buildVerdict (src/utils/board.js); each look styles
// the same markup its own way (a strip, a headline, a panel).
export default function Verdict({ verdict, title, queueCount, updatedAt, onOpenQueue }) {
    const dateline = [
        title,
        queueCount ? `${queueCount.toLocaleString()} ${queueCount === 1 ? 'queue' : 'queues'}` : null,
        updatedAt ? `as of ${formatTimestamp(updatedAt)}` : null,
    ].filter(Boolean).join(' · ');

    return (
        <section className={`verdict verdict--${verdict.tone}`} aria-live="polite">
            {dateline && <p className="verdict-dateline">{dateline}</p>}
            <h2 className="verdict-headline">{verdict.headline}</h2>
            <div className={`verdict-body${verdict.points.length === 0 ? ' verdict-body--plain' : ''}`}>
                {verdict.points.length > 0 && (
                    <ul className="verdict-points">
                        {verdict.points.map((point) => (
                            <li key={`${point.queue}:${point.text}`}>
                                <button
                                    type="button"
                                    className="verdict-queue"
                                    onClick={() => onOpenQueue(point.queue)}
                                    title={point.jobId ? `Open ${point.queue}. The running job is ${point.jobId}` : `Open ${point.queue}`}
                                >
                                    {point.queue}
                                </button>{' '}
                                {point.text}
                            </li>
                        ))}
                        {verdict.more > 0 && (
                            <li style={{ color: 'var(--text-tertiary)' }}>
                                And {verdict.more} more below.
                            </li>
                        )}
                    </ul>
                )}
                <dl className="verdict-figures">
                    {verdict.figures.map((figure) => (
                        <div key={figure.label}>
                            <dt>{figure.label}</dt>
                            <dd className={figure.loud ? 'is-loud' : undefined}>{figure.value}</dd>
                        </div>
                    ))}
                </dl>
            </div>
        </section>
    );
}
