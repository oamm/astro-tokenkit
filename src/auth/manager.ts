// packages/astro-tokenkit/src/auth/manager.ts

import { createHash } from 'node:crypto';
import { AuthError } from '../types';
import type { APIResponse, CredentialGeneration, TokenBundle, Session, AuthConfig, TokenKitContext, AuthOptions, LoginOptions, HeaderResolverOperation } from '../types';
import { autoDetectFields, parseJWTPayload } from './detector';
import { storeTokens, retrieveTokens, retrieveCookieTokens, clearTokens, getSessionKey } from './storage';
import { normalizePolicy, shouldRefresh, isExpired } from './policy';
import { safeFetch } from '../utils/fetch';
import { waitForShared } from '../utils/retry';
import { logger } from '../utils/logger';

type RefreshFlight = {
    scope: string;
    invalidated: boolean;
    commit?: Promise<void>;
    promise: Promise<TokenBundle | null>;
};

/** Process-local fallback for stores without a coordination hook. */
class SingleFlight {
    private readonly flights = new Map<string, RefreshFlight>();

    execute(key: string, scope: string, exchange: (flight: RefreshFlight) => Promise<TokenBundle | null>): Promise<TokenBundle | null> {
        const current = this.flights.get(key);
        if (current) {
            if (current.invalidated) return Promise.resolve(null);
            if (current.scope !== scope) {
                return Promise.reject(new AuthError('Refresh already running with a different grant configuration'));
            }
            return current.promise;
        }

        const flight: RefreshFlight = {
            scope,
            invalidated: false,
            promise: Promise.resolve().then(() => exchange(flight)).finally(() => this.flights.delete(key)),
        };
        this.flights.set(key, flight);
        return flight.promise;
    }

    async invalidate(key: string): Promise<void> {
        const flight = this.flights.get(key);
        if (!flight) return;
        flight.invalidated = true;
        // If storage is already writing, let it finish before logout deletes the record.
        await flight.commit?.catch(() => {});
    }
}

function fingerprint(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function isUsableBundle(bundle: TokenBundle | null | undefined): bundle is TokenBundle {
    return !!bundle && typeof bundle.accessToken === 'string' && Boolean(bundle.accessToken) &&
        typeof bundle.refreshToken === 'string' && Boolean(bundle.refreshToken) &&
        Number.isFinite(bundle.accessExpiresAt) && bundle.accessExpiresAt > Math.floor(Date.now() / 1000) &&
        (bundle.refreshExpiresAt === undefined || Number.isFinite(bundle.refreshExpiresAt));
}

/**
 * Token Manager handles all token operations
 */
export class TokenManager {
    private singleFlight = new SingleFlight();
    private baseURL: string;

    constructor(
        private config: AuthConfig,
        baseURL: string
    ) {
        this.baseURL = baseURL;
    }

    /**
     * Perform login
     */
    async login(ctx: TokenKitContext, credentials: any, options?: LoginOptions): Promise<APIResponse<TokenBundle>> {
        const url = this.withQueryParams(
            this.joinURL(this.baseURL, this.config.login),
            this.config.loginParams,
            options?.params
        );

        const contentType = this.config.contentType || 'application/json';
        const resolvedHeaders = await this.resolveHeaders(ctx, 'login');
        const headers: Record<string, string> = {
            'Content-Type': contentType,
            ...this.config.headers,
            ...resolvedHeaders,
            ...options?.headers,
        };

        const data = {
            ...this.config.loginData,
            ...options?.data,
            ...credentials,
        };

        let requestBody: string;
        if (contentType === 'application/x-www-form-urlencoded') {
            requestBody = new URLSearchParams(data).toString();
        } else {
            requestBody = JSON.stringify(data);
        }

        const timeout = options?.timeout ?? this.config.timeout ?? 30000;
        const controller = timeout === false ? undefined : new AbortController();
        const timeoutId = timeout === false ? undefined : setTimeout(() => controller!.abort(), timeout);

        this.debugAuth('sending login request', {
            contentType,
            timeout,
            bodyKeys: Object.keys(data),
            headerKeys: Object.keys(headers),
            queryParamKeys: this.getMergedParamKeys(this.config.loginParams, options?.params),
        });

        let response: Response | undefined;
        let body: unknown;
        let bundle: TokenBundle;
        try {
            response = await waitForShared(safeFetch(url, {
                method: 'POST',
                headers,
                body: requestBody,
                signal: controller?.signal,
                redirect: 'manual',
            }, this.config), controller?.signal);
            if (!response.ok) throw new AuthError(`Login failed: ${response.status} ${response.statusText}`, response.status, response);
            body = await waitForShared(response.json(), controller?.signal);
            bundle = this.config.parseLogin ? this.config.parseLogin(body) : autoDetectFields(body, this.config.fields);
            if (!isUsableBundle(bundle)) throw new Error('Invalid token bundle');
        } catch (cause) {
            const error = cause instanceof AuthError ? cause : new AuthError(
                controller?.signal.aborted ? 'Login request timed out' : 'Login request failed or returned invalid credentials data',
                response?.status, response, undefined, cause,
            );
            this.debugAuth('login failed', { status: error.status });
            await options?.onError?.(error, ctx);
            throw error;
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
        }

        await this.storeTokens(ctx, bundle);

        // Call onLogin callback if provided
        if (options?.onLogin) {
            await options.onLogin(bundle, body, ctx);
        }

        return {
            data: bundle,
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
            url: response.url,
            ok: response.ok,
        };
    }

    /**
     * Exchange the observed credential generation once.
     */
    async refresh(
        ctx: TokenKitContext,
        refreshToken: string,
        options?: AuthOptions,
        headers?: Record<string, string>,
        accessToken?: string | null,
        refreshExpiresAt?: number | null,
    ): Promise<TokenBundle | null> {
        const extraHeaders = { ...await this.resolveHeaders(ctx, 'refresh'), ...headers };
        const expected = { refreshToken, accessToken };
        const exchange = (operationId?: string) =>
            this.performRefresh(refreshToken, options, extraHeaders, refreshExpiresAt, operationId);
        const storage = this.config.storage;
        if (storage?.type === 'session' && storage.provider?.renew) {
            // A shared provider owns the exchange, atomic commit and definitive invalidation.
            const key = getSessionKey(this.config.cookies, storage);
            return storage.provider.renew(ctx, key, expected, exchange, this.config.recoverableRefresh);
        }
        if (this.config.recoverableRefresh) {
            throw new AuthError('Recoverable refresh requires a shared session provider');
        }

        const scope = fingerprint(this.stableStringify({ headers: extraHeaders, data: options?.data, params: options?.params }));
        return this.singleFlight.execute(fingerprint(refreshToken), scope, async (flight) => {
            let bundle: TokenBundle | null;
            try {
                if (accessToken !== undefined && !this.matchesGeneration(await this.retrieveTokens(ctx), expected)) return null;
                if (flight.invalidated) return null;
                bundle = await exchange();
                const current = await this.retrieveTokens(ctx);
                if (flight.invalidated || !this.matchesGeneration(current, expected)) return null;
                flight.commit = bundle ? this.storeTokens(ctx, bundle) : this.clearTokens(ctx);
                await flight.commit;
            } catch (cause) {
                const error = cause instanceof AuthError
                    ? cause
                    : new AuthError('Token renewal failed', undefined, undefined, undefined, cause);
                await this.config.onRefreshError?.(error, ctx);
                throw error;
            }

            if (flight.invalidated) return null;
            if (bundle) await this.config.onRefresh?.(bundle, ctx);
            else await this.config.onSessionInvalid?.(new AuthError('Refresh grant rejected by the authority', 401), ctx);
            return flight.invalidated ? null : bundle;
        });
    }

    private async performRefresh(refreshToken: string, options: AuthOptions | undefined, extraHeaders: Record<string, string>, previousRefreshExpiry?: number | null, operationId?: string): Promise<TokenBundle | null> {
        const url = this.withQueryParams(this.joinURL(this.baseURL, this.config.refresh), this.config.refreshParams, options?.params);
        const contentType = this.config.contentType || 'application/json';
        const headers = { 'Content-Type': contentType, ...this.config.headers, ...extraHeaders };
        const data = { ...this.config.refreshData, ...options?.data, [this.config.refreshRequestField || 'refreshToken']: refreshToken };
        if (this.config.recoverableRefresh) {
            if (!operationId || contentType !== 'application/x-www-form-urlencoded' ||
                (this.config.refreshRequestField ?? 'refreshToken') !== 'refresh_token') {
                throw new AuthError('Recoverable refresh requires a persisted operation and OAuth form credentials');
            }
            data.grant_type = 'urn:lynx:oauth:grant-type:recoverable-refresh';
            data.refresh_operation_id = operationId;
        } else if (operationId) {
            throw new AuthError('Cannot use the ordinary refresh grant while recovery is pending');
        }
        const body = contentType === 'application/x-www-form-urlencoded'
            ? new URLSearchParams(data).toString()
            : JSON.stringify(data);
        // Managed storage needs a finite exchange deadline to coordinate its lease safely.
        const managed = this.config.storage?.type === 'session' && !!this.config.storage.provider?.renew;
        const configuredTimeout = this.config.timeout ?? 30000;
        const requestedTimeout = options?.timeout ?? configuredTimeout;
        const timeout = managed
            ? Math.min(configuredTimeout || 30000, requestedTimeout || 30000)
            : requestedTimeout;
        const controller = timeout === false ? undefined : new AbortController();
        const timer = typeof timeout === 'number' ? setTimeout(() => controller?.abort(), timeout) : undefined;
        const started = Date.now();
        let response: Response | undefined;
        this.debugRefresh('exchange started');
        try {
            response = await waitForShared(safeFetch(url, { method: 'POST', headers, body, signal: controller?.signal, redirect: 'manual' }, this.config), controller?.signal);
            if (!response.ok) {
                const classifier = this.config.isDefinitiveRefreshFailure;
                if (classifier) {
                    const payload: unknown = await waitForShared(response.clone().json(), controller?.signal).catch(() => null);
                    if (!controller?.signal.aborted && classifier(response.status, payload)) return null;
                }
                throw new AuthError(`Refresh failed: ${response.status}`, response.status, response);
            }

            const payload: unknown = await waitForShared(response.json(), controller?.signal);
            if (operationId && (!payload || typeof payload !== 'object' ||
                !('refresh_operation_id' in payload) || payload.refresh_operation_id !== operationId)) {
                throw new Error('Refresh response does not match the pending operation');
            }
            const requiresRotation = this.config.requireRefreshTokenRotation || !!operationId;
            const bundle = this.config.parseRefresh
                ? this.config.parseRefresh(payload)
                : autoDetectFields(payload, this.config.fields, requiresRotation ? undefined : refreshToken);
            if (!isUsableBundle(bundle) || (requiresRotation && bundle.refreshToken === refreshToken)) {
                throw new Error('Invalid refresh token bundle');
            }
            return bundle.refreshToken === refreshToken && bundle.refreshExpiresAt === undefined && previousRefreshExpiry
                ? { ...bundle, refreshExpiresAt: previousRefreshExpiry }
                : bundle;
        } catch (cause) {
            if (cause instanceof AuthError && !controller?.signal.aborted) throw cause;
            const message = controller?.signal.aborted ? 'Token renewal timed out'
                : response?.ok ? 'Invalid refresh response' : 'Refresh request failed';
            throw new AuthError(message, response?.status, response, undefined, cause);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
            this.debugRefresh('exchange finished', { status: response?.status, durationMs: Date.now() - started });
        }
    }

    private matchesGeneration(tokens: { refreshToken: string | null; accessToken: string | null }, expected: CredentialGeneration): boolean {
        return tokens.refreshToken === expected.refreshToken &&
            (expected.accessToken === undefined || tokens.accessToken === expected.accessToken);
    }

    /**
     * Ensure valid tokens, preserving recoverable state after a transient failure.
     */
    async ensure(ctx: TokenKitContext, options?: AuthOptions, headers?: Record<string, string>, force = false, rejectedAccessToken?: string): Promise<Session | null> {
        const tokens = await this.retrieveTokens(ctx);
        const now = Math.floor(Date.now() / 1000);
        const session = this.readUsableSession(tokens, now);
        if (force && session && rejectedAccessToken && rejectedAccessToken !== session.accessToken) return session;
        if (!tokens.refreshToken || (tokens.refreshExpiresAt && tokens.refreshExpiresAt <= now)) return force ? null : session;
        if (!force && session && !shouldRefresh(session.expiresAt, now, tokens.lastRefreshAt, this.config.policy)) return session;
        if (force && rejectedAccessToken && session && tokens.lastRefreshAt !== null &&
            now - tokens.lastRefreshAt < Number(normalizePolicy(this.config.policy).minInterval)) return null;

        let bundle: TokenBundle | null;
        try {
            bundle = await this.refresh(ctx, tokens.refreshToken, options, headers, tokens.accessToken, tokens.refreshExpiresAt);
        } catch (error) {
            if (!force && session) {
                // Logout or a newer login can win while an optional renewal is in flight.
                const current = await this.retrieveTokens(ctx);
                if (this.matchesGeneration(current, { refreshToken: tokens.refreshToken, accessToken: tokens.accessToken })) {
                    return this.readUsableSession(current);
                }
            }
            throw error;
        }
        const renewed = bundle && this.readUsableSession({ ...bundle, expiresAt: bundle.accessExpiresAt });
        return renewed && { ...renewed, payload: bundle?.sessionPayload ?? renewed.payload };
    }

    /**
     * Clear the local session first. The optional remote call uses an existing usable token.
     */
    async logout(ctx: TokenKitContext): Promise<void> {
        const session = this.config.logout ? await this.getSessionAsync(ctx) : null;
        await this.clear(ctx);
        if (!this.config.logout) return;

        const timeout = this.config.timeout ?? 10000;
        const controller = timeout === false ? undefined : new AbortController();
        const timer = typeof timeout === 'number' ? setTimeout(() => controller?.abort(), timeout) : undefined;
        try {
            const headers = { ...this.config.headers, ...await this.resolveHeaders(ctx, 'logout') };
            if (session) {
                const inject = this.config.injectToken ?? ((token, type) => `${type ?? 'Bearer'} ${token}`);
                headers.Authorization = inject(session.accessToken, session.tokenType);
            }
            const url = this.joinURL(this.baseURL, this.config.logout);
            const response = await safeFetch(url, { method: 'POST', headers, signal: controller?.signal, redirect: 'manual' }, this.config);
            await response.body?.cancel();
            this.debugAuth('remote logout completed', { status: response.status });
        } catch {
            this.debugAuth('remote logout unavailable');
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }

    /**
     * Clear stored credentials without contacting the token authority.
     */
    async clear(ctx: TokenKitContext): Promise<void> {
        const storage = this.config.storage;
        if (!(storage?.type === 'session' && storage.provider?.renew)) {
            const tokens = await this.retrieveTokens(ctx);
            if (tokens.refreshToken) await this.singleFlight.invalidate(fingerprint(tokens.refreshToken));
        }
        await this.clearTokens(ctx);
    }

    getSession(ctx: TokenKitContext): Session | null {
        if (this.config.storage?.type === 'session') {
            throw new AuthError('getSession() cannot read async session storage. Use getSessionAsync() when auth.storage.type is "session".', 500);
        }
        return this.readUsableSession(retrieveCookieTokens(ctx, this.config.cookies));
    }

    async getSessionAsync(ctx: TokenKitContext): Promise<Session | null> {
        return this.readUsableSession(await this.retrieveTokens(ctx));
    }

    private readUsableSession(tokens: { accessToken: string | null; refreshToken: string | null; expiresAt: number | null; tokenType?: string | null }, now = Math.floor(Date.now() / 1000)): Session | null {
        const { accessToken, expiresAt, tokenType } = tokens;
        if (!accessToken || !tokens.refreshToken || !expiresAt || !Number.isFinite(expiresAt) || isExpired(expiresAt, now, this.config.policy)) {
            this.debugAuth('stored access token is unavailable', { expiresAt, now });
            return null;
        }
        return { accessToken, expiresAt, tokenType: tokenType ?? undefined, payload: parseJWTPayload(accessToken) ?? undefined };
    }

    /**
     * Check if authenticated
     */
    isAuthenticated(ctx: TokenKitContext): boolean {
        const tokens = retrieveCookieTokens(ctx, this.config.cookies);
        return !!(tokens.accessToken && tokens.refreshToken);
    }

    /**
     * Check if authenticated
     */
    async isAuthenticatedAsync(ctx: TokenKitContext): Promise<boolean> {
        const tokens = await this.retrieveTokens(ctx);
        return !!(tokens.accessToken && tokens.refreshToken);
    }

    private async resolveHeaders(ctx: TokenKitContext, operation: HeaderResolverOperation): Promise<Record<string, string>> {
        const headers = await this.config.resolveHeaders?.(ctx, { operation });
        return headers ?? {};
    }

    private stableStringify(value: unknown): string {
        if (value === undefined) return 'undefined';
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) return `[${value.map((item) => this.stableStringify(item)).join(',')}]`;

        const record = value as Record<string, unknown>;
        return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${this.stableStringify(record[key])}`).join(',')}}`;
    }

    private storeTokens(ctx: TokenKitContext, bundle: TokenBundle): Promise<void> {
        return storeTokens(ctx, bundle, this.config.cookies, this.config.storage);
    }

    private retrieveTokens(ctx: TokenKitContext) {
        return retrieveTokens(ctx, this.config.cookies, this.config.storage);
    }

    private clearTokens(ctx: TokenKitContext): Promise<void> {
        return clearTokens(ctx, this.config.cookies, this.config.storage);
    }

    private debugRefresh(message: string, details?: Record<string, any>): void {
        if (details) {
            logger.debug(`[TokenKit][refresh] ${message}`, !!this.config.debug, details);
            return;
        }

        logger.debug(`[TokenKit][refresh] ${message}`, !!this.config.debug);
    }

    private debugAuth(message: string, details?: Record<string, any>): void {
        if (details) {
            logger.debug(`[TokenKit][auth] ${message}`, !!this.config.debug, details);
            return;
        }

        logger.debug(`[TokenKit][auth] ${message}`, !!this.config.debug);
    }

    /**
     * Join base URL and path safely
     */
    private joinURL(base: string, path: string): string {
        const b = base.endsWith('/') ? base : base + '/';
        const p = path.startsWith('/') ? path.slice(1) : path;
        return b + p;
    }

    private withQueryParams(url: string, ...paramsList: Array<Record<string, any> | undefined>): string {
        const mergedParams = Object.assign({}, ...paramsList.filter(Boolean));
        if (!Object.keys(mergedParams).length) return url;

        const urlObj = new URL(url);
        Object.entries(mergedParams).forEach(([key, value]) => {
            if (value === undefined || value === null) return;

            if (Array.isArray(value)) {
                urlObj.searchParams.delete(key);
                value.forEach(item => {
                    if (item !== undefined && item !== null) {
                        urlObj.searchParams.append(key, String(item));
                    }
                });
                return;
            }

            urlObj.searchParams.set(key, String(value));
        });

        return urlObj.toString();
    }

    private getMergedParamKeys(...paramsList: Array<Record<string, any> | undefined>): string[] {
        const keys = new Set<string>();
        paramsList.forEach((params) => {
            if (!params) return;
            Object.entries(params).forEach(([key, value]) => {
                if (value !== undefined && value !== null) {
                    keys.add(key);
                }
            });
        });
        return Array.from(keys);
    }
}
