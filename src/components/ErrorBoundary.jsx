import { Component } from 'react';
import { AlertTriangle } from 'lucide-react';

// Catches render errors anywhere below it so a single component throw
// doesn't blank the whole app.
export default class ErrorBoundary extends Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false, error: null };
    }

    static getDerivedStateFromError(error) {
        return { hasError: true, error };
    }

    componentDidCatch(error, info) {
        console.error('Unhandled UI error:', error, info);
    }

    handleReload = () => {
        this.setState({ hasError: false, error: null });
        window.location.reload();
    };

    render() {
        if (this.state.hasError) {
            return (
                <div className="flex items-center justify-center" style={{ minHeight: '100vh', padding: '1rem' }}>
                    <div className="card text-center" style={{ maxWidth: '480px' }}>
                        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '1rem', color: 'var(--accent-error)' }}>
                            <AlertTriangle size={48} />
                        </div>
                        <h2 style={{ marginBottom: '0.5rem' }}>Something went wrong</h2>
                        <p className="text-sm" style={{ color: 'var(--text-tertiary)', marginBottom: '1.5rem' }}>
                            An unexpected error occurred while rendering this page. You can try reloading.
                        </p>
                        <button className="btn btn-primary" onClick={this.handleReload}>
                            Reload
                        </button>
                    </div>
                </div>
            );
        }

        return this.props.children;
    }
}
