// The path the dashboard is served under: '' standalone, '/ops/queues' when
// mounted inside another Express app. The server writes it into index.html
// (server/app.js); the Vite dev server has no tag, so it is ''.
export const BASE = (() => {
    const meta = typeof document !== 'undefined' && document.querySelector('meta[name="bullmq-dashboard-base"]');
    const value = meta ? meta.getAttribute('content') || '' : '';
    return value.replace(/\/+$/, '');
})();
