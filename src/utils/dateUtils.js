/**
 * Utility function to format dates based on user settings
 * Respects timezone and date format preferences from localStorage
 */

/**
 * Get user settings from localStorage
 */
export const getUserSettings = () => {
    const saved = localStorage.getItem('appSettings');
    if (saved) {
        try {
            return JSON.parse(saved);
        } catch {
            return null;
        }
    }
    return null;
};

/**
 * Format a timestamp according to user preferences
 * @param {number|string|Date} timestamp - The timestamp to format (Unix ms or Date string)
 * @param {object} options - Optional format options
 * @returns {string} Formatted date string
 */
export const formatTimestamp = (timestamp, options = {}) => {
    if (!timestamp) return 'N/A';

    const date = new Date(timestamp);
    if (isNaN(date.getTime())) return 'N/A';

    const settings = getUserSettings();
    const timezone = settings?.timezone || 'local';
    const dateFormat = settings?.dateFormat || 'absolute';

    // If timezone setting is UTC, format in UTC
    if (timezone === 'UTC') {
        return date.toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
    }

    // Otherwise use local timezone
    return date.toLocaleString(undefined, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });
};

/**
 * Format a relative time (e.g., "5 minutes ago")
 * @param {number|string|Date} timestamp
 * @returns {string}
 */
export const formatRelativeTime = (timestamp) => {
    if (!timestamp) return 'N/A';

    const date = new Date(timestamp);
    const now = new Date();
    const diffMs = now - date;
    const diffSecs = Math.floor(diffMs / 1000);
    const diffMins = Math.floor(diffSecs / 60);
    const diffHours = Math.floor(diffMins / 60);
    const diffDays = Math.floor(diffHours / 24);

    if (diffSecs < 60) return `${diffSecs}s ago`;
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    return `${diffDays}d ago`;
};
/**
 * Format a duration in milliseconds as a compact, human-readable string.
 * Sub-second values keep millisecond precision so fast jobs don't read as "0s".
 * @param {number|null} ms
 * @returns {string}
 */
export const formatDuration = (ms) => {
    if (ms === null || ms === undefined || Number.isNaN(ms)) return 'n/a';
    if (ms < 1000) return `${Math.round(ms)}ms`;

    const totalSeconds = Math.round(ms / 1000);
    if (totalSeconds < 60) return `${totalSeconds}s`;

    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;

    const hours = Math.floor(minutes / 60);
    const remMinutes = minutes % 60;
    if (hours < 24) return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;

    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours ? `${days}d ${remHours}h` : `${days}d`;
};
