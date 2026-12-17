// packages/astro-tokenkit/src/middleware.ts

import type {MiddlewareHandler} from 'astro';
import {runWithContext as defaultRunWithContext} from './client/context';
import {getConfig, getTokenManager} from './config';
import {logger} from './utils/logger';

const LOGGED_KEY = Symbol.for('astro-tokenkit.middleware.logged');
const IDLE_LOGOUT_COOKIE = '_tk_idle_logout';

/**
 * Create middleware for context binding and automatic token rotation
 */
export function createMiddleware(): MiddlewareHandler {
    return async (ctx, next) => {
        const tokenManager = getTokenManager();
        const config = getConfig();

        const globalStorage = globalThis as any;
        if (!globalStorage[LOGGED_KEY]) {
            const authStatus = tokenManager ? 'enabled' : 'disabled';
            let contextStrategy = 'default';

            if (config.runWithContext) {
                contextStrategy = 'custom (runWithContext)';
            } else if (config.setContextStore) {
                contextStrategy = 'custom (getter/setter)';
            } else if (config.context) {
                contextStrategy = 'custom (external AsyncLocalStorage)';
            }

            logger.debug(`[TokenKit] Middleware initialized (auth: ${authStatus}, context: ${contextStrategy})`, !!config.debug);
            globalStorage[LOGGED_KEY] = true;
        }

        const runLogic = async () => {
            // Proactively ensure a valid session if auth is configured
            if (tokenManager) {
                try {
                    if (ctx.cookies.get(IDLE_LOGOUT_COOKIE)?.value === '1') {
                        await tokenManager.clear(ctx);
                        ctx.cookies.delete(IDLE_LOGOUT_COOKIE, { path: '/' });
                        return next();
                    }

                    // This handles token rotation (refresh) if needed
                    const storage = config.auth?.storage;
                    if (!(storage?.type === 'session' && storage.provider?.renew)) {
                        await tokenManager.ensure(ctx);
                    }
                } catch (error) {
                    logger.debug('[TokenKit] Automatic token rotation failed', !!config.debug, {
                        status: (error as { status?: number } | null)?.status,
                    });
                }
            }
            return next();
        };

        const setupAndRun = async () => {
            if (config.setContextStore) {
                config.setContextStore(ctx);
            }
            return runLogic();
        };

        if (config.runWithContext) {
            return config.runWithContext(ctx, setupAndRun);
        }

        if (config.setContextStore) {
            return setupAndRun();
        }

        return defaultRunWithContext(ctx, runLogic);
    };
}

/**
 * Standard Astro middleware export for autoinjection
 */
export const onRequest = createMiddleware();
