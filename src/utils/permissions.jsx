import { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { api } from './api';

// Who is signed in, with their role, and which connections are read-only, so
// the UI can hide what the server would refuse anyway. The server
// (server/security/policy.js) is the authority; this only avoids dead buttons.
const PermissionContext = createContext(null);
const RANK = { viewer: 1, operator: 2, admin: 3 };

export function PermissionProvider({ children }) {
    const [me, setMe] = useState(null);
    const [readOnly, setReadOnly] = useState({});

    const refresh = useCallback(async () => {
        try {
            setMe(await api.getMe());
        } catch {
            setMe(null);
        }
        try {
            const connections = await api.getConnections();
            if (Array.isArray(connections)) {
                setReadOnly(Object.fromEntries(connections.map((c) => [String(c.id), Number(c.read_only) === 1])));
            }
        } catch {
            /* the connection list will show its own error */
        }
    }, []);

    useEffect(() => { refresh(); }, [refresh]);

    const role = me?.role || null;
    const atLeast = (r) => (RANK[role] || 0) >= RANK[r];
    const isReadOnly = (connectionId) => Boolean(readOnly[String(connectionId)]);
    const value = {
        me,
        role,
        refresh,
        isAdmin: atLeast('admin'),
        isReadOnly,
        // Act on jobs/queues in this connection's Redis.
        canOperate: (connectionId) => atLeast('operator') && !isReadOnly(connectionId),
        // Queue-wide limits: admin, and still a Redis write.
        canAdminRedis: (connectionId) => atLeast('admin') && !isReadOnly(connectionId),
    };
    return <PermissionContext.Provider value={value}>{children}</PermissionContext.Provider>;
}

// Outside a provider (tests, early render) everything reads as allowed: the
// server still decides.
export function usePermissions() {
    return useContext(PermissionContext) || {
        me: null, role: null, refresh: () => {}, isAdmin: true,
        isReadOnly: () => false, canOperate: () => true, canAdminRedis: () => true,
    };
}

// Banner for a connection the user can only look at.
export function AccessNotice({ connectionId }) {
    const { role, isReadOnly } = usePermissions();
    if (isReadOnly(connectionId)) {
        return <div className="alert alert-info mb-3 text-sm">This connection is read-only: you can look at everything, but nothing in its Redis can be changed from here.</div>;
    }
    if (role === 'viewer') {
        return <div className="alert alert-info mb-3 text-sm">You have view access. Ask an admin for the operator role to retry, remove or pause jobs.</div>;
    }
    return null;
}
