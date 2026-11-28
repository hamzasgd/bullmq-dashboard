// Server-level views: attached workers (CLIENT LIST) and INFO.
import connectionManager from '../ConnectionManager.js';
import { parseClientList, parseRedisInfo } from './redisInfoParse.js';
import { resolvePrefix } from './keys.js';

export const redisInfoMethods = {
    // --- workers -----------------------------------------------------------

    // BullMQ names each Worker's blocking connection `<prefix>:<base64(queueName)>`
    // (plus `:w:<name>` when the worker is named), so one CLIENT LIST answers
    // "who is attached?" for every queue at once. Queue instances — including
    // this dashboard's — do not set a connection name, so they aren't counted.
    async getWorkers(connectionId, config) {
        const redis = await connectionManager.getConnection(connectionId, config);

        let raw;
        try {
            raw = await redis.client('list');
        } catch (error) {
            // Some managed providers disable CLIENT LIST.
            return { supported: false, error: error.message, totalClients: 0, byQueue: {} };
        }

        return { supported: true, ...parseClientList(raw, resolvePrefix(config)) };
    },

    async getRedisInfo(connectionId, config) {
        const redis = await connectionManager.getConnection(connectionId, config);
        const info = await redis.info();

        return parseRedisInfo(info);
    },
};
