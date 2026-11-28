import { createContext, useContext, useState } from 'react';
import { X } from 'lucide-react';

const ConfirmContext = createContext();

export function ConfirmProvider({ children }) {
    const [confirmState, setConfirmState] = useState({
        isOpen: false,
        title: '',
        message: '',
        onConfirm: null,
        onCancel: null,
        confirmText: 'Confirm',
        cancelText: 'Cancel',
        type: 'warning', // 'warning', 'danger', 'info'
        requireText: null, // when set, the user must type this exact text to confirm
    });
    const [typedText, setTypedText] = useState('');

    const confirm = ({ title, message, onConfirm, onCancel, confirmText = 'Confirm', cancelText = 'Cancel', type = 'warning', requireText = null }) => {
        return new Promise((resolve) => {
            setTypedText('');
            setConfirmState({
                isOpen: true,
                title,
                message,
                onConfirm: () => {
                    onConfirm?.();
                    resolve(true);
                    setConfirmState(prev => ({ ...prev, isOpen: false }));
                },
                onCancel: () => {
                    onCancel?.();
                    resolve(false);
                    setConfirmState(prev => ({ ...prev, isOpen: false }));
                },
                confirmText,
                cancelText,
                type,
                requireText,
            });
        });
    };

    const closeConfirm = () => {
        confirmState.onCancel?.();
        setConfirmState(prev => ({ ...prev, isOpen: false }));
    };

    return (
        <ConfirmContext.Provider value={{ confirm }}>
            {children}

            {confirmState.isOpen && (
                <div className="modal-overlay" onClick={closeConfirm}>
                    <div
                        className="modal"
                        onClick={(e) => e.stopPropagation()}
                        style={{ maxWidth: '400px' }}
                    >
                        <div className="modal-header">
                            <h3 className="modal-title">{confirmState.title}</h3>
                            <button className="modal-close" onClick={closeConfirm}>
                                <X size={20} />
                            </button>
                        </div>

                        <div style={{ marginBottom: '1.5rem' }}>
                            <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', whiteSpace: 'pre-line' }}>
                                {confirmState.message}
                            </p>
                            {confirmState.requireText && (
                                <div style={{ marginTop: '1rem' }}>
                                    <label className="form-label" htmlFor="confirm-require-text">
                                        Type <strong>{confirmState.requireText}</strong> to confirm
                                    </label>
                                    <input
                                        id="confirm-require-text"
                                        className="form-input"
                                        autoFocus
                                        autoComplete="off"
                                        value={typedText}
                                        onChange={(e) => setTypedText(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter' && typedText === confirmState.requireText) confirmState.onConfirm();
                                        }}
                                    />
                                </div>
                            )}
                        </div>

                        <div className="flex gap-2 justify-end">
                            <button
                                onClick={confirmState.onCancel}
                                className="btn btn-secondary"
                            >
                                {confirmState.cancelText}
                            </button>
                            <button
                                onClick={confirmState.onConfirm}
                                disabled={!!confirmState.requireText && typedText !== confirmState.requireText}
                                className={`btn ${confirmState.type === 'danger' ? 'btn-danger' : confirmState.type === 'info' ? 'btn-primary' : 'btn-secondary'}`}
                            >
                                {confirmState.confirmText}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </ConfirmContext.Provider>
    );
}

export function useConfirm() {
    const context = useContext(ConfirmContext);
    if (!context) {
        throw new Error('useConfirm must be used within ConfirmProvider');
    }
    return context;
}
