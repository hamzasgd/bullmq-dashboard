import { ListTodo } from 'lucide-react';

export default function EmptyState({
    icon: IconComponent = ListTodo,
    title = 'No Data',
    message = 'No items to display',
    action,
    actionText = 'Get Started',
    size = 'medium'
}) {
    const sizeStyles = {
        small: {
            iconSize: 32,
            titleSize: '1.25rem',
            padding: '2rem'
        },
        medium: {
            iconSize: 48,
            titleSize: '1.5rem',
            padding: '3rem'
        },
        large: {
            iconSize: 64,
            titleSize: '2rem',
            padding: '4rem'
        }
    };

    const styles = sizeStyles[size] || sizeStyles.medium;

    return (
        <div className="empty-state" style={{ padding: styles.padding }}>
            <div
                className="empty-state-icon"
                style={{
                    marginBottom: '1rem',
                    opacity: 0.3,
                    animation: 'float 3s ease-in-out infinite',
                    display: 'flex',
                    justifyContent: 'center'
                }}
            >
                <IconComponent size={styles.iconSize} />
            </div>
            <h3
                className="empty-state-title"
                style={{
                    color: 'var(--text-secondary)',
                    marginBottom: '0.5rem',
                    fontSize: styles.titleSize
                }}
            >
                {title}
            </h3>
            <p
                className="empty-state-message"
                style={{
                    color: 'var(--text-tertiary)',
                    marginBottom: action ? '1.5rem' : 0,
                    maxWidth: '400px',
                    margin: '0 auto'
                }}
            >
                {message}
            </p>
            {action && (
                <button className="btn btn-primary" onClick={action}>
                    {actionText}
                </button>
            )}
        </div>
    );
}
