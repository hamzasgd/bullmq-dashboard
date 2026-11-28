import { useState, useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import Login from './components/Login';
import Dashboard from './components/Dashboard';
import { ToastProvider } from './components/Toast';
import { ConfirmProvider } from './components/ConfirmDialog';
import ErrorBoundary from './components/ErrorBoundary';
import { api } from './utils/api';
import { PermissionProvider } from './utils/permissions';
import { BASE } from './utils/base';

function App() {
    const [token, setToken] = useState(localStorage.getItem('token'));

    const handleLogin = (newToken) => {
        localStorage.setItem('token', newToken);
        setToken(newToken);
    };

    const handleLogout = async () => {
        await api.logout();
        localStorage.removeItem('token');
        setToken(null);
    };

    return (
        <ErrorBoundary>
            <ToastProvider>
                <ConfirmProvider>
                    <Router basename={BASE || undefined}>
                        <Routes>
                            <Route
                                path="/login"
                                element={token ? <Navigate to="/" /> : <Login onLogin={handleLogin} />}
                            />
                            <Route
                                path="/*"
                                element={token ? <PermissionProvider key={token}><Dashboard onLogout={handleLogout} /></PermissionProvider> : <Navigate to="/login" />}
                            />
                        </Routes>
                    </Router>
                </ConfirmProvider>
            </ToastProvider>
        </ErrorBoundary>
    );
}

export default App;
