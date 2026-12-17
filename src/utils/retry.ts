// packages/astro-tokenkit/src/utils/retry.ts

import type { RetryConfig } from '../types';

/**
 * Default retry configuration
 */
export const DEFAULT_RETRY: Required<RetryConfig> = {
    attempts: 3,
    statusCodes: [408, 429, 500, 502, 503, 504],
    backoff: 'exponential',
    delay: 1000,
};

/**
 * Calculate retry delay
 */
export function calculateDelay(
    attempt: number,
    config: RetryConfig | false = {}
): number {
    if (config === false) {
        return 0;
    }

    const { backoff = DEFAULT_RETRY.backoff, delay = DEFAULT_RETRY.delay } = config;

    if (backoff === 'linear') {
        return delay * attempt;
    }

    // Exponential backoff: delay * 2^(attempt-1)
    return delay * Math.pow(2, attempt - 1);
}

/**
 * Check if error should be retried
 */
export function shouldRetry(
    status: number | undefined,
    attempt: number,
    config: RetryConfig | false = {}
): boolean {
    if (config === false) {
        return false;
    }

    const {
        attempts = DEFAULT_RETRY.attempts,
        statusCodes = DEFAULT_RETRY.statusCodes,
    } = config;

    if (attempt >= attempts) {
        return false;
    }

    if (status === undefined) {
        // Network errors are retryable
        return true;
    }

    return (status === 408 || status === 429 || status >= 500) && statusCodes.includes(status);
}

/**
 * Sleep for given milliseconds
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal?.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
        signal?.addEventListener('abort', abort, { once: true });
    });
}

/** A long server-specified delay is surfaced instead of retrying early. */
export function retryDelay(attempt: number, config: RetryConfig | false | undefined, headers?: Headers): number | null {
    const value = headers?.get('Retry-After');
    if (value) {
        const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
        if (Number.isFinite(delay)) return delay > 5000 ? null : Math.max(0, delay);
    }
    return Math.min(5000, calculateDelay(attempt, config) * (1 + Math.random() * 0.25));
}

/** Cancels only this caller's wait; the shared renewal keeps its own deadline. */
export function waitForShared<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return operation;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
        if (signal.aborted) abort();
    });
}
