export default function SkeletonLoader({ type = 'card', count = 1 }) {
    const renderCardSkeleton = () => (
        <div className="skeleton-card">
            <div className="skeleton-header">
                <div className="skeleton-line" style={{ width: '40%', height: '1.5rem' }}></div>
                <div className="skeleton-line" style={{ width: '20%', height: '1rem' }}></div>
            </div>
            <div className="skeleton-body">
                <div className="skeleton-line" style={{ width: '100%' }}></div>
                <div className="skeleton-line" style={{ width: '85%' }}></div>
                <div className="skeleton-line" style={{ width: '60%' }}></div>
            </div>
        </div>
    );

    const renderStatCardSkeleton = () => (
        <div className="skeleton-stat-card">
            <div className="skeleton-circle" style={{ width: '2rem', height: '2rem' }}></div>
            <div className="skeleton-line" style={{ width: '50%', height: '0.75rem', marginTop: '1rem' }}></div>
            <div className="skeleton-line" style={{ width: '70%', height: '2rem', marginTop: '0.5rem' }}></div>
        </div>
    );

    const renderTableRowSkeleton = () => (
        <tr className="skeleton-table-row">
            <td><div className="skeleton-line" style={{ width: '80%' }}></div></td>
            <td><div className="skeleton-line" style={{ width: '60%' }}></div></td>
            <td><div className="skeleton-line" style={{ width: '40%' }}></div></td>
            <td><div className="skeleton-line" style={{ width: '30%' }}></div></td>
        </tr>
    );

    const renderListItemSkeleton = () => (
        <div className="skeleton-list-item">
            <div className="skeleton-circle" style={{ width: '40px', height: '40px' }}></div>
            <div style={{ flex: 1 }}>
                <div className="skeleton-line" style={{ width: '60%', marginBottom: '0.5rem' }}></div>
                <div className="skeleton-line" style={{ width: '40%', height: '0.75rem' }}></div>
            </div>
        </div>
    );

    const skeletonMap = {
        card: renderCardSkeleton,
        'stat-card': renderStatCardSkeleton,
        'table-row': renderTableRowSkeleton,
        'list-item': renderListItemSkeleton
    };

    const renderSkeleton = skeletonMap[type] || renderCardSkeleton;

    // Return skeletons as fragments so they're direct children of grid containers
    return (
        <>
            {Array.from({ length: count }).map((_, index) => (
                <div key={index}>{renderSkeleton()}</div>
            ))}
        </>
    );
}
