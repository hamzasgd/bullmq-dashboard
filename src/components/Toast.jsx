import { createContext, useContext, useState, useRef } from 'react';
import { CheckCircle, AlertCircle, AlertTriangle, Info, X } from 'lucide-react';

const ToastContext = createContext();

export function ToastProvider({ children }) {
    const [toasts, setToasts] = useState([]);
    const idCounter = useRef(0);

    const addToast = (message, type = 'info', duration = 3000) => {
        const id = ++idCounter.current;
        setToasts(prev => [...prev, { id, message, type }]);

        if (duration > 0) {
            setTimeout(() => {
                removeToast(id);
            }, duration);
        }

        return id;
    };

    const removeToast = (id) => {
        setToasts(prev => prev.filter(toast => toast.id !== id));
    };

    const toast = {
        success: (message, duration) => addToast(message, 'success', duration),
        error: (message, duration) => addToast(message, 'error', duration),
        info: (message, duration) => addToast(message, 'info', duration),
        warning: (message, duration) => addToast(message, 'warning', duration),
    };

    return (
        <ToastContext.Provider value={toast}>
            {children}

            {/* Toast Container */}
            <div
                aria-live="polite"
                aria-relevant="additions"
                role="region"
                aria-label="Notifications"
                style={{
                    position: 'fixed',
                    top: '1rem',
                    right: '1rem',
                    zIndex: 9999,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.5rem',
                    maxWidth: '400px',
                }}>
                {toasts.map(({ id, message, type }) => (
                    <div
                        key={id}
                        className={`alert alert-${type}`}
                        role={type === 'error' || type === 'warning' ? 'alert' : 'status'}
                        style={{
                            animation: 'slideIn 0.3s ease-out',
                            boxShadow: 'var(--shadow-xl)',
                        }}
                        onClick={() => removeToast(id)}
                    >
                        <span style={{ display: 'flex', alignItems: 'center' }}>
                            {type === 'success' && <CheckCircle size={18} />}
                            {type === 'error' && <AlertCircle size={18} />}
                            {type === 'info' && <Info size={18} />}
                            {type === 'warning' && <AlertTriangle size={18} />}
                        </span>
                        <span style={{ flex: 1 }}>{message}</span>
                        <button
                            onClick={() => removeToast(id)}
                            aria-label="Dismiss notification"
                            style={{
                                background: 'none',
                                border: 'none',
                                color: 'inherit',
                                cursor: 'pointer',
                                padding: '0 0.25rem',
                                fontSize: '1rem',
                                display: 'flex',
                                alignItems: 'center'
                            }}
                        >
                            <X size={16} />
                        </button>
                    </div>
                ))}
            </div>
        </ToastContext.Provider>
    );
}

export function useToast() {
    const context = useContext(ToastContext);
    if (!context) {
        throw new Error('useToast must be used within ToastProvider');
    }
    return context;
}
