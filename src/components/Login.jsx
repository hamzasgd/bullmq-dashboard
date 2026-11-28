import { AlertTriangle, Eye, EyeOff, LogIn } from 'lucide-react';
import { useState, useEffect } from 'react';
import { api } from '../utils/api';
import { useToast } from './Toast';
import { BASE } from '../utils/base';

export default function Login({ onLogin }) {
    const toast = useToast();
    const [isRegister, setIsRegister] = useState(false);
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const [options, setOptions] = useState({ passwordLogin: true, sso: null, needsFirstUser: false });

    // Single sign-on returns here with #sso_token=... or #sso_error=... in the
    // fragment (never sent to the server). Take it and clear the URL.
    useEffect(() => {
        const params = new URLSearchParams(window.location.hash.slice(1));
        const ssoToken = params.get('sso_token');
        const ssoError = params.get('sso_error');
        if (ssoToken || ssoError) window.history.replaceState(null, '', window.location.pathname + window.location.search);
        if (ssoToken) onLogin(ssoToken);
        else if (ssoError) setError(ssoError);
        api.getAuthOptions().then((o) => {
            setOptions(o);
            if (o.needsFirstUser) setIsRegister(true);
        }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        setLoading(true);

        try {
            const result = isRegister
                ? await api.register(username, password)
                : await api.login(username, password);

            if (result.error) {
                setError(result.error);
                // If registration is disabled, switch to login mode
                if (result.error.includes('disabled')) {
                    setIsRegister(false);
                }
            } else if (result.token) {
                onLogin(result.token);
            } else if (result.success && isRegister) {
                // Registration successful, switch to login. Only the first
                // account can register, so stop offering it.
                setIsRegister(false);
                setOptions((o) => ({ ...o, needsFirstUser: false }));
                setError('');
                setPassword('');
                toast.success('Registration successful! Please sign in.');
            }
        } catch (err) {
            setError('An error occurred. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="flex items-center justify-center" style={{ minHeight: '100vh' }}>
            <div className="card" style={{ maxWidth: '400px', width: '90%' }}>
                <div className="text-center mb-4">
                    <h1>BullMQ Dashboard</h1>
                    <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                        {isRegister ? 'Create the first (admin) account' : 'Sign in to your account'}
                    </p>
                </div>

                {error && (
                    <div className="alert alert-error" role="alert">
                        <AlertTriangle size={18} />
                        {error}
                    </div>
                )}

                {options.sso && !isRegister && (
                    <>
                        <a href={`${BASE}${options.sso.url}`} className="btn btn-primary" style={{ width: '100%', justifyContent: 'center', textDecoration: 'none' }}>
                            <LogIn size={16} /> Sign in with {options.sso.name}
                        </a>
                        {options.passwordLogin && (
                            <div className="text-center text-xs my-3" style={{ color: 'var(--text-tertiary)', margin: '1rem 0' }}>or with a password</div>
                        )}
                    </>
                )}

                {(options.passwordLogin || isRegister) && (
                <form onSubmit={handleSubmit}>
                    <div className="form-group">
                        <label className="form-label" htmlFor="login-username">Username</label>
                        <input
                            id="login-username"
                            name="username"
                            type="text"
                            autoComplete="username"
                            className="form-input"
                            value={username}
                            onChange={(e) => setUsername(e.target.value)}
                            placeholder="Enter username"
                            required
                        />
                    </div>

                    <div className="form-group">
                        <label className="form-label" htmlFor="login-password">Password</label>
                        <div style={{ position: 'relative' }}>
                            <input
                                id="login-password"
                                name="password"
                                type={showPassword ? 'text' : 'password'}
                                autoComplete={isRegister ? 'new-password' : 'current-password'}
                                className="form-input"
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                                placeholder="Enter password"
                                required
                                style={{ paddingRight: '2.75rem' }}
                            />
                            <button
                                type="button"
                                onClick={() => setShowPassword((v) => !v)}
                                aria-label={showPassword ? 'Hide password' : 'Show password'}
                                aria-pressed={showPassword}
                                style={{
                                    position: 'absolute',
                                    right: '0.5rem',
                                    top: '50%',
                                    transform: 'translateY(-50%)',
                                    background: 'none',
                                    border: 'none',
                                    color: 'var(--text-tertiary)',
                                    cursor: 'pointer',
                                    display: 'flex',
                                    alignItems: 'center',
                                    padding: '0.25rem'
                                }}
                            >
                                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                            </button>
                        </div>
                    </div>

                    <button type="submit" className="btn btn-primary" style={{ width: '100%' }} disabled={loading}>
                        {loading ? 'Please wait...' : isRegister ? 'Register' : 'Login'}
                    </button>
                </form>
                )}

                {options.needsFirstUser && (
                <div className="text-center mt-3">
                    <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                            setIsRegister(!isRegister);
                            setError('');
                        }}
                        style={{ fontSize: '0.875rem' }}
                    >
                        {isRegister ? 'Already have an account? Login' : 'Need an account? Register'}
                    </button>
                </div>
                )}
                {!options.needsFirstUser && options.passwordLogin && (
                    <p className="text-xs text-center mt-3" style={{ color: 'var(--text-tertiary)' }}>
                        No account? An admin can create one for you.
                    </p>
                )}
            </div>
        </div>
    );
}
