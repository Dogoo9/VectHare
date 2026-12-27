/**
 * ============================================================================
 * BACKEND MANAGER
 * ============================================================================
 * Tiny dispatcher that routes vector operations to the selected backend.
 * Keeps the abstraction layer clean and focused.
 *
 * @author VectHare
 * @version 2.2.0-alpha
 * ============================================================================
 */

import { extension_settings } from '../../../../extensions.js';
import { accountsEnabled, currentUser } from '../../../../user.js';
import { StandardBackend } from './standard.js';
import { QdrantBackend } from './qdrant.js';
import { logger } from '../utils/logger.js';

// Backend registry - add new backends here
const BACKENDS = {
    standard: StandardBackend,
    qdrant: QdrantBackend,
};

// Saved settings and collection keys may still name these.
export const REMOVED_BACKENDS = ['lancedb', 'milvus'];
const warnedRemovedBackends = new Set();

// Backend name aliases (server uses 'vectra', we use 'standard')
const BACKEND_ALIASES = {
    vectra: 'standard',
};

/**
 * Normalize backend name (handles aliases like vectra -> standard)
 * @param {string} backendName - Backend name (may be an alias)
 * @returns {string} Normalized backend name
 */
function normalizeBackendName(backendName) {
    if (!backendName) return 'standard';
    if (REMOVED_BACKENDS.includes(backendName)) {
        if (!warnedRemovedBackends.has(backendName)) {
            warnedRemovedBackends.add(backendName);
            console.warn(`VectHare: The ${backendName} backend was removed; using standard storage.`);
        }
        return 'standard';
    }
    return Object.hasOwn(BACKEND_ALIASES, backendName) ? BACKEND_ALIASES[backendName] : backendName;
}

// One entry per registered backend. Replacing the entry also detaches pending
// work, so an earlier connection cannot overwrite a newer health check.
const connections = new Map();
const HEALTH_CACHE_TTL_MS = 60000;
const FAILURE_RETRY_MS = 2000;

// VEC-18: Backend metrics tracking for health dashboard
const backendMetrics = {
    // Per-backend metrics
    backends: Object.create(null),
    // Global metrics
    totalQueries: 0,
    totalInserts: 0,
    totalErrors: 0,
    lastError: null,
    startTime: Date.now(),
};

/**
 * VEC-18: Initialize metrics for a backend
 * @param {string} backendName - Normalized backend name
 */
function initBackendMetrics(backendName) {
    if (!backendMetrics.backends[backendName]) {
        backendMetrics.backends[backendName] = {
            queries: 0,
            inserts: 0,
            deletes: 0,
            errors: 0,
            lastError: null,
            lastQueryTime: null,
            queryLatencies: [], // Rolling window of last 100 latencies
            avgLatency: 0,
            minLatency: null,
            maxLatency: null,
            lastHealthCheck: null,
            healthChecksPassed: 0,
            healthChecksFailed: 0,
        };
    }
}

/**
 * VEC-18: Record a query operation
 * @param {string} backendName - Backend name
 * @param {number} latencyMs - Query latency in milliseconds
 */
export function recordQuery(backendName, latencyMs) {
    const normalized = normalizeBackendName(backendName);
    initBackendMetrics(normalized);
    const metrics = backendMetrics.backends[normalized];

    metrics.queries++;
    backendMetrics.totalQueries++;
    metrics.lastQueryTime = Date.now();

    // Update latency stats (rolling window of 100)
    metrics.queryLatencies.push(latencyMs);
    if (metrics.queryLatencies.length > 100) {
        metrics.queryLatencies.shift();
    }

    // Calculate stats
    const latencies = metrics.queryLatencies;
    metrics.avgLatency = Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length);
    metrics.minLatency = Math.min(...latencies);
    metrics.maxLatency = Math.max(...latencies);
}

/**
 * VEC-18: Record an insert operation
 * @param {string} backendName - Backend name
 * @param {number} itemCount - Number of items inserted
 */
export function recordInsert(backendName, itemCount = 1) {
    const normalized = normalizeBackendName(backendName);
    initBackendMetrics(normalized);
    backendMetrics.backends[normalized].inserts += itemCount;
    backendMetrics.totalInserts += itemCount;
}

/**
 * VEC-18: Record a delete operation
 * @param {string} backendName - Backend name
 * @param {number} itemCount - Number of items deleted
 */
export function recordDelete(backendName, itemCount = 1) {
    const normalized = normalizeBackendName(backendName);
    initBackendMetrics(normalized);
    backendMetrics.backends[normalized].deletes += itemCount;
}

/**
 * VEC-18: Record an error
 * @param {string} backendName - Backend name
 * @param {Error|string} error - Error that occurred
 */
export function recordError(backendName, error) {
    const normalized = normalizeBackendName(backendName);
    initBackendMetrics(normalized);
    const metrics = backendMetrics.backends[normalized];

    metrics.errors++;
    metrics.lastError = {
        message: error?.message || String(error),
        timestamp: Date.now(),
    };

    backendMetrics.totalErrors++;
    backendMetrics.lastError = metrics.lastError;
}

/**
 * VEC-18: Record health check result
 * @param {string} backendName - Backend name
 * @param {boolean} passed - Whether health check passed
 */
export function recordHealthCheck(backendName, passed) {
    const normalized = normalizeBackendName(backendName);
    initBackendMetrics(normalized);
    const metrics = backendMetrics.backends[normalized];

    metrics.lastHealthCheck = Date.now();
    if (passed) {
        metrics.healthChecksPassed++;
    } else {
        metrics.healthChecksFailed++;
    }
}

/**
 * VEC-18: Get all backend metrics for health dashboard
 * @returns {object} Complete metrics object
 */
export function getBackendMetrics() {
    const uptime = Date.now() - backendMetrics.startTime;

    return {
        uptime,
        uptimeFormatted: formatUptime(uptime),
        totalQueries: backendMetrics.totalQueries,
        totalInserts: backendMetrics.totalInserts,
        totalErrors: backendMetrics.totalErrors,
        lastError: backendMetrics.lastError,
        backends: Object.entries(backendMetrics.backends).map(([name, metrics]) => ({
            name,
            healthy: Boolean(connections.get(name)?.instance),
            lastHealthCheck: metrics.lastHealthCheck,
            queries: metrics.queries,
            inserts: metrics.inserts,
            deletes: metrics.deletes,
            errors: metrics.errors,
            lastError: metrics.lastError,
            avgLatency: metrics.avgLatency,
            minLatency: metrics.minLatency,
            maxLatency: metrics.maxLatency,
            healthChecksPassed: metrics.healthChecksPassed,
            healthChecksFailed: metrics.healthChecksFailed,
        })),
        activeBackends: Object.keys(BACKENDS).filter(name => connections.get(name)?.instance),
    };
}

/**
 * VEC-18: Format uptime as human-readable string
 * @param {number} ms - Uptime in milliseconds
 * @returns {string} Formatted uptime
 */
function formatUptime(ms) {
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);

    if (hours > 0) {
        return `${hours}h ${minutes % 60}m`;
    } else if (minutes > 0) {
        return `${minutes}m ${seconds % 60}s`;
    } else {
        return `${seconds}s`;
    }
}

// Match QdrantBackend.initialize. Collection, embedding and retrieval settings
// are sent per operation and can share a connection. Never log this private key.
function connectionKey(name, settings) {
    const account = accountsEnabled ? currentUser?.handle ?? null : '';
    if (name !== 'qdrant') return account;
    return settings?.qdrant_use_cloud
        ? JSON.stringify([account, 'cloud', settings.qdrant_url || null, settings.qdrant_api_key || null])
        : JSON.stringify([account, 'local', settings?.qdrant_host || 'localhost', settings?.qdrant_port || 6333]);
}

class BackendChangedError extends Error {}

async function checkConnection(name, entry, settings) {
    let instance = entry.instance;
    let failure;
    try {
        if (!instance) {
            instance = new BACKENDS[name]();
            await instance.initialize(settings);
        }
        if (!await instance.healthCheck()) throw new Error(`Backend ${name} failed health check`);
    } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
    }

    // Similharity has a single active Qdrant connection per user. An old
    // request must not continue on a different server, even if its check passed.
    if (connections.get(name) !== entry || connectionKey(name, settings) !== entry.key) {
        if (connections.get(name) === entry) connections.delete(name);
        throw new BackendChangedError(`Backend ${name} connection changed during initialization`);
    }

    entry.checkedAt = Date.now();
    entry.instance = failure ? null : instance;
    entry.error = failure;
    recordHealthCheck(name, !failure);
    if (failure) {
        recordError(name, failure);
        throw failure;
    }
    return instance;
}

/**
 * Share one initialization or recheck across callers. Each caller still
 * chooses whether an unavailable backend should throw or return null.
 */
export async function initializeBackend(backendName, settings, throwOnFail = true) {
    const name = normalizeBackendName(backendName);
    try {
        if (!Object.hasOwn(BACKENDS, name)) {
            throw new Error(`Unknown backend: ${backendName}. Available: ${Object.keys(BACKENDS).join(', ')}`);
        }
        const key = connectionKey(name, settings);
        let entry = connections.get(name);
        if (!entry || entry.key !== key) {
            entry = { key, instance: null, pending: null, checkedAt: null, error: null };
            connections.set(name, entry);
        }

        if (entry.pending) return await entry.pending;
        const age = Date.now() - entry.checkedAt;
        if (entry.checkedAt !== null && age >= 0) {
            if (entry.instance && age < HEALTH_CACHE_TTL_MS) return entry.instance;
            if (!entry.instance && age < FAILURE_RETRY_MS) throw entry.error;
        }

        entry.pending = checkConnection(name, entry, settings).finally(() => {
            entry.pending = null;
        });
        return await entry.pending;
    } catch (error) {
        if (throwOnFail) throw error;
        return null;
    }
}

/**
 * Get a backend instance for operations
 * Uses the backend specified in settings
 * @param {object} settings - VectHare settings (may include .vector_backend override)
 * @param {string} [preferredBackend] - Optional specific backend to use (overrides settings)
 * @returns {Promise<VectorBackend>}
 */
export async function getBackend(settings, preferredBackend = null) {
    // Priority: explicit parameter > settings.vector_backend > global setting > 'standard'
    const backendName = preferredBackend
        || settings?.vector_backend
        || extension_settings.vecthare?.vector_backend
        || 'standard';

    if (settings?._storageReadOnly) {
        const normalized = normalizeBackendName(backendName);
        if (!Object.hasOwn(BACKENDS, normalized)) throw new Error(`Unknown vector backend: ${normalized}`);
        const entry = connections.get(normalized);
        if (entry?.instance && entry.key === connectionKey(normalized, settings)) return entry.instance;
        return new BACKENDS[normalized]();
    }
    return initializeBackend(backendName, settings);
}

/** Check availability, including periodic rechecks and retries after outages. */
export async function isBackendAvailable(backendName, settings) {
    return (await initializeBackend(backendName, settings, false)) !== null;
}

/** Reset one backend or all backends, including pending checks and cooldowns. */
export function resetBackendHealth(backendName = null) {
    if (backendName) connections.delete(normalizeBackendName(backendName));
    else connections.clear();
}

/** An operation failed. Discard stale health and let the next call reconnect. */
export function invalidateBackendHealth(backendName, error = null) {
    const name = normalizeBackendName(backendName);
    const entry = connections.get(name);
    // Some callers also forward initialization errors here. They should not
    // cancel a newer connection or bypass the failed connection's cooldown.
    if (!entry || error instanceof BackendChangedError || (error && entry.error === error)) return;
    connections.delete(name);
    logger.debug(`VectHare: Invalidated health cache for ${name}`);
}
