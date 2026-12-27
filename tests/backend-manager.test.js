/**
 * Backend Manager Unit Tests
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock script.js to avoid browser-specific imports
vi.mock('../../../../../script.js', () => ({
    getRequestHeaders: vi.fn(() => ({
        'Content-Type': 'application/json',
    })),
}));

// Mock extension_settings
vi.mock('../../../../extensions.js', () => ({
    extension_settings: {
        vecthare: {
            vector_backend: 'standard',
        },
    },
}));

// Mock textgen-settings.js
vi.mock('../../../../textgen-settings.js', () => ({
    textgen_types: {},
    textgenerationwebui_settings: {
        server_urls: {},
    },
}));

// Mock openai.js
vi.mock('../../../../openai.js', () => ({
    oai_settings: {},
}));

// Mock secrets.js
vi.mock('../../../../secrets.js', () => ({
    secret_state: {},
}));

// Mock providers.js
vi.mock('../core/providers.js', () => ({
    getModelField: vi.fn(() => null),
}));

// Mock constants.js
vi.mock('../core/constants.js', () => ({
    VECTOR_LIST_LIMIT: 10000,
}));

vi.mock('../../../../user.js', () => ({ accountsEnabled: true, currentUser: { handle: 'one' } }));

import { currentUser } from '../../../../user.js';
import { StandardBackend } from '../backends/standard.js';
import { QdrantBackend } from '../backends/qdrant.js';
import {
    getBackend,
    initializeBackend,
    isBackendAvailable,
    resetBackendHealth,
    invalidateBackendHealth,
    recordQuery,
    recordInsert,
    recordDelete,
    recordError,
    recordHealthCheck,
    getBackendMetrics,
} from '../backends/backend-manager.js';

// =============================================================================
// BACKEND MANAGER TESTS
// =============================================================================

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

describe('Backend connections', () => {
    let initialize, health, qdrantInit, qdrantHealth;

    beforeEach(() => {
        vi.useFakeTimers();
        resetBackendHealth();
        currentUser.handle = 'one';
        initialize = vi.spyOn(StandardBackend.prototype, 'initialize').mockResolvedValue();
        health = vi.spyOn(StandardBackend.prototype, 'healthCheck').mockResolvedValue(true);
        qdrantInit = vi.spyOn(QdrantBackend.prototype, 'initialize').mockResolvedValue();
        qdrantHealth = vi.spyOn(QdrantBackend.prototype, 'healthCheck').mockResolvedValue(true);
    });

    afterEach(() => {
        resetBackendHealth();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('shares cold starts and periodic health rechecks across chat, availability and alias callers', async () => {
        const calls = Array.from({ length: 32 }, () => getBackend({}));
        const results = await Promise.all([...calls, initializeBackend('vectra', {})]);
        expect(new Set(results).size).toBe(1);
        expect(initialize).toHaveBeenCalledTimes(1);
        expect(health).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(59999);
        expect(await isBackendAvailable('standard', {})).toBe(true);
        expect(health).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        expect(await Promise.all([isBackendAvailable('vectra', {}), getBackend({})])).toEqual([true, results[0]]);
        expect(health).toHaveBeenCalledTimes(2);
        expect(initialize).toHaveBeenCalledTimes(1);
    });

    it('counts a shared failure once, honors each caller’s error policy and retries after two seconds', async () => {
        const failures = () => getBackendMetrics().backends.find(b => b.name === 'standard')?.healthChecksFailed ?? 0;
        const before = failures();
        health.mockResolvedValueOnce(false);
        const available = isBackendAvailable('standard', {});
        const strict = getBackend({}).catch(error => error);
        expect(await available).toBe(false);
        const error = await strict;
        expect(error.message).toMatch(/failed health check/);
        invalidateBackendHealth('standard', error);
        vi.advanceTimersByTime(1999);
        expect(await isBackendAvailable('standard', {})).toBe(false);
        await expect(getBackend({})).rejects.toBe(error);
        expect(failures()).toBe(before + 1);
        expect(health).toHaveBeenCalledTimes(1);
        expect(getBackendMetrics().activeBackends).toEqual([]);

        vi.advanceTimersByTime(1);
        expect(await isBackendAvailable('standard', {})).toBe(true);
        expect(initialize).toHaveBeenCalledTimes(2);
        expect(health).toHaveBeenCalledTimes(2);
    });

    it('drops an expired instance on a failed recheck and allows manual recovery', async () => {
        const original = await getBackend({});
        health.mockRejectedValueOnce(new Error('offline'));
        vi.advanceTimersByTime(60000);
        expect(await isBackendAvailable('standard', {})).toBe(false);
        expect(getBackendMetrics().activeBackends).toEqual([]);
        expect(initialize).toHaveBeenCalledTimes(1);
        resetBackendHealth('vectra');
        expect(await getBackend({})).not.toBe(original);
        expect(initialize).toHaveBeenCalledTimes(2);
    });

    it('keeps Qdrant failures scoped to the effective connection and ignores unrelated settings', async () => {
        const settings = { vector_backend: 'qdrant' };
        qdrantInit.mockRejectedValueOnce(new Error('offline'));
        expect(await isBackendAvailable('qdrant', settings)).toBe(false);
        expect(await isBackendAvailable('qdrant', { ...settings, qdrant_port: 6333 })).toBe(false);
        expect(qdrantInit).toHaveBeenCalledTimes(1);
        expect(qdrantHealth).not.toHaveBeenCalled();

        settings.qdrant_host = 'local.test';
        const local = await getBackend(settings);
        expect(await getBackend({ ...settings, source: 'test', qdrant_url: 'https://unused.test' })).toBe(local);
        settings.qdrant_port = 6334;
        expect(await getBackend(settings)).not.toBe(local);
        Object.assign(settings, { qdrant_use_cloud: true, qdrant_url: 'https://cloud.test', qdrant_api_key: 'secret1' });
        const cloud = await getBackend(settings);
        settings.qdrant_api_key = 'secret2';
        expect(await getBackend(settings)).not.toBe(cloud);
        settings.qdrant_url = 'https://other.test';
        await getBackend(settings);
        expect(qdrantInit).toHaveBeenCalledTimes(6);
        expect(JSON.stringify(getBackendMetrics())).not.toContain('secret');
    });

    it('rejects a superseded Qdrant request and preserves the replacement connection', async () => {
        const gate = deferred();
        qdrantHealth.mockReturnValueOnce(gate.promise);
        const settings = { vector_backend: 'qdrant', qdrant_host: 'old.test' };
        const stale = getBackend(settings).catch(error => error);
        await Promise.resolve();
        settings.qdrant_host = 'new.test';
        const current = await getBackend(settings);
        gate.resolve(true);
        const error = await stale;
        expect(error.message).toMatch(/connection changed/);
        invalidateBackendHealth('qdrant', error);
        expect(await getBackend(settings)).toBe(current);
        expect(qdrantInit).toHaveBeenCalledTimes(2);
    });

    it.each(['reset', 'reset all', 'invalidate'])('detaches work in progress on %s', async action => {
        const gate = deferred();
        initialize.mockReturnValueOnce(gate.promise);
        const stale = isBackendAvailable('standard', {});
        if (action === 'invalidate') invalidateBackendHealth('standard');
        else resetBackendHealth(action === 'reset' ? 'vectra' : null);
        const current = await getBackend({});
        gate.resolve();
        expect(await stale).toBe(false);
        expect(await getBackend({})).toBe(current);
        expect(initialize).toHaveBeenCalledTimes(2);
    });

    it('never reuses a different account’s connection or initializes one during a read-only inspection', async () => {
        const settings = { vector_backend: 'qdrant' };
        const original = await getBackend(settings);
        currentUser.handle = 'two';
        expect(await getBackend({ ...settings, _storageReadOnly: true })).not.toBe(original);
        expect(qdrantInit).toHaveBeenCalledTimes(1);
        expect(await getBackend(settings)).not.toBe(original);
        expect(qdrantInit).toHaveBeenCalledTimes(2);
    });

    it('rejects unknown names without reading inherited properties', async () => {
        expect(await isBackendAvailable('constructor', {})).toBe(false);
        await expect(getBackend({}, '__proto__')).rejects.toThrow('Unknown backend');
    });
});

describe('Backend Manager', () => {
    beforeEach(() => {
        // Reset all mocks
        vi.clearAllMocks();
        // Reset backend health between tests
        resetBackendHealth();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    describe('resetBackendHealth', () => {
        it('should reset specific backend without error', () => {
            // Should not throw
            expect(() => resetBackendHealth('standard')).not.toThrow();
        });

        it('should reset all backends without error', () => {
            // Should not throw
            expect(() => resetBackendHealth()).not.toThrow();
        });

        it('should normalize vectra alias to standard', () => {
            // Should not throw
            expect(() => resetBackendHealth('vectra')).not.toThrow();
        });
    });

    describe('invalidateBackendHealth', () => {
        it('should invalidate without error', () => {
            expect(() => invalidateBackendHealth('standard')).not.toThrow();
        });

        it('should accept error parameter', () => {
            expect(() => invalidateBackendHealth('standard', new Error('Test error'))).not.toThrow();
        });

        it('should accept string error', () => {
            expect(() => invalidateBackendHealth('standard', 'String error')).not.toThrow();
        });
    });
});

// =============================================================================
// METRICS TRACKING TESTS
// =============================================================================

describe('Backend Metrics Tracking', () => {
    it('treats removed backends as standard storage', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        recordQuery('milvus', 1);
        recordQuery('milvus', 1);
        expect(getBackendMetrics().backends.some(b => b.name === 'milvus')).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
    });

    // Note: Metrics state persists across tests in the same run,
    // so we test incremental changes rather than absolute values

    beforeEach(() => {
        // Reset backend health between tests
        resetBackendHealth();
    });

    describe('recordQuery', () => {
        it('should increment query count', () => {
            const beforeMetrics = getBackendMetrics();
            const beforeQueries = beforeMetrics.totalQueries;

            recordQuery('standard', 50);
            recordQuery('standard', 100);
            recordQuery('standard', 75);

            const afterMetrics = getBackendMetrics();
            expect(afterMetrics.totalQueries).toBe(beforeQueries + 3);
        });

        it('should track latency statistics', () => {
            // Use a unique backend name to get fresh metrics
            recordQuery('qdrant', 50);
            recordQuery('qdrant', 100);

            const metrics = getBackendMetrics();
            const qdrantMetrics = metrics.backends.find(b => b.name === 'qdrant');

            expect(qdrantMetrics).toBeDefined();
            expect(qdrantMetrics.avgLatency).toBeGreaterThan(0);
            expect(qdrantMetrics.minLatency).toBeLessThanOrEqual(50);
            expect(qdrantMetrics.maxLatency).toBeGreaterThanOrEqual(100);
        });

        it('should normalize vectra to standard', () => {
            const beforeMetrics = getBackendMetrics();
            const standardBefore = beforeMetrics.backends.find(b => b.name === 'standard');
            const queriesBefore = standardBefore?.queries || 0;

            recordQuery('vectra', 50);

            const afterMetrics = getBackendMetrics();
            const standardAfter = afterMetrics.backends.find(b => b.name === 'standard');

            expect(standardAfter.queries).toBe(queriesBefore + 1);
        });
    });

    describe('recordInsert', () => {
        it('should increment insert count', () => {
            const beforeMetrics = getBackendMetrics();
            const beforeInserts = beforeMetrics.totalInserts;

            recordInsert('standard', 10);
            recordInsert('standard', 5);

            const afterMetrics = getBackendMetrics();
            expect(afterMetrics.totalInserts).toBe(beforeInserts + 15);
        });

        it('should default to count of 1', () => {
            const beforeMetrics = getBackendMetrics();
            const beforeInserts = beforeMetrics.totalInserts;

            recordInsert('standard');

            const afterMetrics = getBackendMetrics();
            expect(afterMetrics.totalInserts).toBe(beforeInserts + 1);
        });
    });

    describe('recordDelete', () => {
        it('should increment delete count', () => {
            recordDelete('custom-a', 5);
            recordDelete('custom-a', 3);

            const metrics = getBackendMetrics();
            const milvusMetrics = metrics.backends.find(b => b.name === 'custom-a');

            expect(milvusMetrics).toBeDefined();
            expect(milvusMetrics.deletes).toBeGreaterThanOrEqual(8);
        });
    });

    describe('recordError', () => {
        it('should record error with message', () => {
            const error = new Error('Connection failed');
            recordError('custom-b', error);

            const metrics = getBackendMetrics();
            const lanceMetrics = metrics.backends.find(b => b.name === 'custom-b');

            expect(lanceMetrics).toBeDefined();
            expect(lanceMetrics.errors).toBeGreaterThanOrEqual(1);
            expect(lanceMetrics.lastError.message).toBe('Connection failed');
            expect(lanceMetrics.lastError.timestamp).toBeDefined();
        });

        it('should record string errors', () => {
            recordError('qdrant', 'Something went wrong');

            const metrics = getBackendMetrics();
            const qdrantMetrics = metrics.backends.find(b => b.name === 'qdrant');

            expect(qdrantMetrics.lastError.message).toBe('Something went wrong');
        });

        it('should track global last error', () => {
            recordError('standard', 'First error');
            recordError('custom-b', 'Second error');

            const metrics = getBackendMetrics();
            expect(metrics.lastError.message).toBe('Second error');
        });
    });

    describe('recordHealthCheck', () => {
        it('should record health check results', () => {
            const beforeMetrics = getBackendMetrics();
            const milvusBefore = beforeMetrics.backends.find(b => b.name === 'custom-a');
            const passedBefore = milvusBefore?.healthChecksPassed || 0;
            const failedBefore = milvusBefore?.healthChecksFailed || 0;

            recordHealthCheck('custom-a', true);
            recordHealthCheck('custom-a', true);
            recordHealthCheck('custom-a', false);

            const afterMetrics = getBackendMetrics();
            const milvusAfter = afterMetrics.backends.find(b => b.name === 'custom-a');

            expect(milvusAfter.healthChecksPassed).toBe(passedBefore + 2);
            expect(milvusAfter.healthChecksFailed).toBe(failedBefore + 1);
            expect(milvusAfter.lastHealthCheck).toBeDefined();
        });
    });

    describe('getBackendMetrics', () => {
        it('should return complete metrics object', () => {
            const metrics = getBackendMetrics();

            expect(metrics).toHaveProperty('uptime');
            expect(metrics).toHaveProperty('uptimeFormatted');
            expect(metrics).toHaveProperty('totalQueries');
            expect(metrics).toHaveProperty('totalInserts');
            expect(metrics).toHaveProperty('totalErrors');
            expect(metrics).toHaveProperty('lastError');
            expect(metrics).toHaveProperty('backends');
            expect(metrics).toHaveProperty('activeBackends');
        });

        it('should format uptime correctly', () => {
            const metrics = getBackendMetrics();
            expect(metrics.uptimeFormatted).toMatch(/^\d+[hms]/);
        });

        it('should list active backends as array', () => {
            const metrics = getBackendMetrics();
            expect(Array.isArray(metrics.activeBackends)).toBe(true);
        });

        it('should return backends array with metrics data', () => {
            // Record some activity to ensure there's data
            recordQuery('standard', 100);

            const metrics = getBackendMetrics();
            expect(Array.isArray(metrics.backends)).toBe(true);

            const standardMetrics = metrics.backends.find(b => b.name === 'standard');
            if (standardMetrics) {
                expect(standardMetrics).toHaveProperty('queries');
                expect(standardMetrics).toHaveProperty('inserts');
                expect(standardMetrics).toHaveProperty('deletes');
                expect(standardMetrics).toHaveProperty('errors');
                expect(standardMetrics).toHaveProperty('avgLatency');
            }
        });
    });
});

