// Failure-reason normalisation for grouping failed jobs. Pure.

// Collapse the variable parts of an error message so that the same bug
// reported for 500 different jobs groups into one row.
export function normalizeFailureReason(reason) {
    if (!reason) return '(no reason recorded)';

    return String(reason)
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
        .replace(/\b[0-9a-f]{24,}\b/gi, '<hash>')
        .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>')
        .replace(/https?:\/\/\S+/g, '<url>')
        .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z?\b/g, '<timestamp>')
        .replace(/\d+/g, '<n>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
}
