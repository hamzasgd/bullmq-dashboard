// Parsers for CLIENT LIST and INFO output. Pure.
import { DEFAULT_PREFIX, escapeRegExp } from './keys.js';

// Parse CLIENT LIST output into the BullMQ workers attached per queue.
// BullMQ names a Worker's connection `<prefix>:<base64(queueName)>[:w:<name>]`
// and a QueueEvents connection `<prefix>:<base64(queueName)>:qe`. Only clients
// under the connection's prefix are counted: a worker for a same-named queue
// under another prefix is a different queue.
export function parseClientList(raw, prefix = DEFAULT_PREFIX) {
    const lines = String(raw).split(/\r?\n/).filter(Boolean);
    const byQueue = {};
    const nameRe = new RegExp(`^${escapeRegExp(prefix)}:([A-Za-z0-9+/=]+)(:qe)?(?::w:(.*))?$`);

    for (const line of lines) {
        const client = {};
        for (const pair of line.split(' ')) {
            const i = pair.indexOf('=');
            if (i > 0) client[pair.slice(0, i)] = pair.slice(i + 1);
        }
        if (!client.name) continue;

        const match = client.name.match(nameRe);
        if (!match) continue;

        let queueName;
        try {
            queueName = Buffer.from(match[1], 'base64').toString('utf8');
        } catch {
            continue;
        }
        // Reject garbage decodes (base64 of an unrelated name).
        if (!queueName || /[\u0000-\u001f]/.test(queueName)) continue;

        const bucket = byQueue[queueName] || { workers: [], queueEvents: 0 };

        if (match[2] === ':qe') {
            bucket.queueEvents += 1;
        } else {
            bucket.workers.push({
                id: client.id,
                addr: client.addr,
                workerName: match[3] || null,
                ageSeconds: Number(client.age) || 0,
                idleSeconds: Number(client.idle) || 0,
                lastCommand: client.cmd || null,
                // 'b' means the connection is parked in a blocking read,
                // i.e. the worker is waiting for work rather than stuck.
                blocked: (client.flags || '').includes('b'),
                library: client['lib-name'] ? `${client['lib-name']} ${client['lib-ver'] || ''}`.trim() : null,
            });
        }

        byQueue[queueName] = bucket;
    }

    return { totalClients: lines.length, byQueue };
}

// Parse INFO output into the subset of metrics the dashboard shows.
export function parseRedisInfo(info) {
    // Parse the INFO response
    const sections = {};
    let currentSection = 'general';

    info.split('\r\n').forEach(line => {
        if (line.startsWith('#')) {
            currentSection = line.substring(2).toLowerCase().trim();
            sections[currentSection] = {};
        } else if (line.includes(':')) {
            const [key, value] = line.split(':');
            if (currentSection && key) {
                sections[currentSection][key] = value;
            }
        }
    });

    // Extract key metrics
    const memory = sections.memory || {};
    const stats = sections.stats || {};
    const server = sections.server || {};
    const clients = sections.clients || {};
    const keyspace = sections.keyspace || {};

    return {
        server: {
            version: server.redis_version,
            uptime_days: Math.floor(parseInt(server.uptime_in_seconds || 0) / 86400),
            uptime_hours: Math.floor((parseInt(server.uptime_in_seconds || 0) % 86400) / 3600),
        },
        memory: {
            used_memory: parseInt(memory.used_memory || 0),
            used_memory_human: memory.used_memory_human,
            used_memory_peak: parseInt(memory.used_memory_peak || 0),
            used_memory_peak_human: memory.used_memory_peak_human,
            total_system_memory: parseInt(memory.total_system_memory || 0),
            total_system_memory_human: memory.total_system_memory_human,
            used_memory_rss: parseInt(memory.used_memory_rss || 0),
            used_memory_rss_human: memory.used_memory_rss_human,
            mem_fragmentation_ratio: parseFloat(memory.mem_fragmentation_ratio || 0),
        },
        stats: {
            total_connections_received: parseInt(stats.total_connections_received || 0),
            total_commands_processed: parseInt(stats.total_commands_processed || 0),
            instantaneous_ops_per_sec: parseInt(stats.instantaneous_ops_per_sec || 0),
            total_net_input_bytes: parseInt(stats.total_net_input_bytes || 0),
            total_net_output_bytes: parseInt(stats.total_net_output_bytes || 0),
            rejected_connections: parseInt(stats.rejected_connections || 0),
        },
        clients: {
            connected_clients: parseInt(clients.connected_clients || 0),
            blocked_clients: parseInt(clients.blocked_clients || 0),
        },
        keyspace: keyspace
    };
}
