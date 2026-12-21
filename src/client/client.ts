// packages/astro-tokenkit/src/client/client.ts

import type {
    APIResponse,
    AuthConfig,
    AuthOptions,
    ClientConfig,
    DeleteOptions,
    EtagCacheEntry,
    EtagCacheInvalidationOptions,
    LoginOptions,
    RefreshOptions,
    RequestConfig,
    RequestOptions,
    SendOptions,
    Session,
    StreamOptions,
    TokenBundle,
    TokenKitConfig,
    TokenKitContext,
    UploadFileInput,
    UploadFilesOptions,
    UploadFormOptions
} from '../types';
import {APIError, AuthError, NetworkError, TimeoutError} from '../types';
import {TokenManager} from '../auth/manager';
import {getContextStore} from './context';
import {retryDelay, shouldRetry, sleep, waitForShared} from '../utils/retry';
import {getConfig, getTokenManager} from '../config';
import {createMiddleware} from '../middleware';
import {safeFetch} from '../utils/fetch';
import {requestLifetime, streamingResponse} from './stream-response';
import {logger} from '../utils/logger';
import {MIME_TYPES, shouldSetContentTypeHeader} from '../utils/mime';

const AUTHENTICATION_RECOVERED = Symbol('authentication-recovered');
type RequestRecovery = { attempted: boolean; renewed?: Session };

/**
 * API Client
 */
export class APIClient {
    private customConfig?: Partial<TokenKitConfig>;
    private _localTokenManager?: TokenManager;
    private _lastUsedAuth?: AuthConfig;
    private _lastUsedBaseURL?: string;
    private defaultEtagCache = new Map<string, EtagCacheEntry>();

    constructor(config?: Partial<TokenKitConfig>) {
        this.customConfig = config;
    }

    /**
     * Get current configuration (merged with global)
     */
    public get config(): ClientConfig {
        // Merge global config with custom config
        const globalConfig = getConfig();
        
        // If no custom config, return global config directly
        if (!this.customConfig) return globalConfig as ClientConfig;
        
        // Merge custom config on top of global config
        return {
            ...globalConfig,
            ...this.customConfig,
        } as ClientConfig;
    }

    /**
     * Get token manager
     */
    public get tokenManager(): TokenManager | undefined {
        const config = this.config;
        if (!config.auth) return undefined;

        const globalConfig = getConfig();
        const globalManager = getTokenManager();

        // Reuse global manager if it matches our configuration
        if (globalManager && 
            config.auth === globalConfig.auth && 
            config.baseURL === globalConfig.baseURL) {
            return globalManager;
        }

        // Otherwise create/reuse a local manager for this client
        if (!this._localTokenManager || 
            this._lastUsedAuth !== config.auth || 
            this._lastUsedBaseURL !== config.baseURL) {
            
            // Merge client-level fetch, SSL and debug settings into auth config
            const authConfig: AuthConfig = {
                ...config.auth,
                headers: {
                    ...config.headers,
                    ...config.auth.headers,
                },
                resolveHeaders: config.auth.resolveHeaders ?? config.resolveHeaders,
                fetch: config.auth.fetch ?? config.fetch,
                dangerouslyIgnoreCertificateErrors: config.auth.dangerouslyIgnoreCertificateErrors ?? config.dangerouslyIgnoreCertificateErrors,
                debug: config.auth.debug ?? config.debug,
            };
            
            this._localTokenManager = new TokenManager(authConfig, config.baseURL);
            this._lastUsedAuth = config.auth;
            this._lastUsedBaseURL = config.baseURL;
        }

        return this._localTokenManager;
    }

    /**
     * Get middleware for context binding and automatic token rotation.
     * This middleware uses the global configuration.
     */
    public middleware() {
        return createMiddleware();
    }

    /**
     * GET request
     */
    async get<T = any>(url: string, options?: RequestOptions): Promise<APIResponse<T>> {
        return this.request<T>({
            method: 'GET',
            url,
            ...options,
        });
    }

    /** GET without consuming its body. The caller must consume or cancel the returned body. */
    async stream(url: string, options?: StreamOptions): Promise<Response> {
        return this.requestWithMode({ ...options, method: 'GET', url, etag: false }, true);
    }

    /**
     * POST request
     */
    async post<T = any>(url: string, data?: any, options?: RequestOptions): Promise<APIResponse<T>> {
        return this.request<T>({
            method: 'POST',
            url,
            data,
            ...options,
        });
    }

    /**
     * PUT request
     */
    async put<T = any>(url: string, data?: any, options?: RequestOptions): Promise<APIResponse<T>> {
        return this.request<T>({
            method: 'PUT',
            url,
            data,
            ...options,
        });
    }

    /**
     * PATCH request
     */
    async patch<T = any>(url: string, data?: any, options?: RequestOptions): Promise<APIResponse<T>> {
        return this.request<T>({
            method: 'PATCH',
            url,
            data,
            ...options,
        });
    }

    /**
     * Send a raw request body. Useful for octet-stream, Blob, ArrayBuffer,
     * ReadableStream, URLSearchParams, and other fetch BodyInit payloads.
     */
    async send<T = any>(url: string, body: BodyInit, options?: SendOptions): Promise<APIResponse<T>> {
        const {
            method = 'POST',
            contentType,
            accept,
            headers: optionHeaders,
            ...requestOptions
        } = options ?? {};

        const headers: Record<string, string> = {
            ...optionHeaders,
        };

        if (shouldSetContentTypeHeader(contentType) && !headers['Content-Type'] && !headers['content-type']) {
            headers['Content-Type'] = contentType!;
        }

        if (accept && !headers['Accept'] && !headers['accept']) {
            headers['Accept'] = accept;
        }

        return this.request<T>({
            method,
            url,
            body,
            headers,
            ...requestOptions,
        });
    }

    /**
     * Send binary content as application/octet-stream.
     */
    async sendBytes<T = any>(
        url: string,
        bytes: Blob | ArrayBuffer | ArrayBufferView,
        options?: SendOptions
    ): Promise<APIResponse<T>> {
        const body = this.toBodyInit(bytes, options?.contentType ?? MIME_TYPES.OCTET_STREAM);
        return this.send<T>(url, body, {
            contentType: MIME_TYPES.OCTET_STREAM,
            ...options,
        });
    }

    /**
     * Upload an existing FormData instance. Content-Type is intentionally not
     * set so fetch can include the generated multipart boundary.
     */
    async uploadForm<T = any>(url: string, formData: FormData, options?: UploadFormOptions): Promise<APIResponse<T>> {
        const { method = 'POST', ...requestOptions } = options ?? {};

        return this.request<T>({
            method,
            url,
            body: formData,
            ...requestOptions,
        });
    }

    /**
     * Build and upload multipart form data from file descriptors.
     */
    async uploadFiles<T = any>(
        url: string,
        files: UploadFileInput[],
        options?: UploadFilesOptions
    ): Promise<APIResponse<T>> {
        const {
            fileField = (_file: UploadFileInput, index: number) => `files[${index}]`,
            nameField = (_file: UploadFileInput, index: number) => `Name[${index}]`,
            fields,
            ...requestOptions
        } = options ?? {};

        const formData = new FormData();
        if (fields && typeof fields !== 'function') {
            this.appendFormFields(formData, fields);
        }

        files.forEach((file, index) => {
            if (typeof fields === 'function') {
                this.appendFormFields(formData, fields(file, index));
            }

            const fieldName = file.fieldName ?? this.resolveUploadField(fileField, file, index);
            const fileName = file.filename ?? this.getBlobName(file.file) ?? file.name ?? `file_${index}`;
            const displayName = file.name ?? fileName;
            formData.append(fieldName, this.toBlob(file.file, file.contentType), fileName);

            if (nameField !== undefined && nameField !== false) {
                formData.append(this.resolveUploadField(nameField, file, index), displayName);
            }
        });

        return this.uploadForm<T>(url, formData, requestOptions);
    }

    /**
     * DELETE request with optional JSON data or raw body in options.
     */
    async delete<T = any>(url: string, options?: DeleteOptions): Promise<APIResponse<T>> {
        return this.request<T>({
            method: 'DELETE',
            url,
            ...options,
        });
    }

    /**
     * Generic request method
     */
    async request<T = any>(config: RequestConfig): Promise<APIResponse<T>> {
        return this.requestWithMode<T>(config);
    }

    private requestWithMode<T>(config: RequestConfig): Promise<APIResponse<T>>;
    private requestWithMode(config: RequestConfig, stream: true): Promise<Response>;
    private async requestWithMode<T>(config: RequestConfig, stream = false): Promise<APIResponse<T> | Response> {
        const ctx = getContextStore();
        const request = { ...config, signal: config.signal ?? ctx.request?.signal };
        const read = /^(GET|HEAD)$/i.test(request.method);
        const recovery: RequestRecovery = { attempted: false };

        for (let attempt = 1; ; attempt++) {
            request.signal?.throwIfAborted();
            try {
                const response = await this.executeRequest<T>(request, ctx, recovery, stream);
                if (response === AUTHENTICATION_RECOVERED) {
                    attempt--;
                    continue;
                }
                if (!read || !stream || !shouldRetry(response.status, attempt, this.config.retry)) return response;
                const delay = retryDelay(attempt, this.config.retry, response.headers);
                if (delay === null) return response;
                await (response as Response).body?.cancel();
                await sleep(delay, request.signal);
            } catch (error) {
                if (!read || request.signal?.aborted || (stream && error instanceof TimeoutError) ||
                    !(error instanceof APIError) || error instanceof AuthError || ['TokenUnavailableError', 'ResponseParseError'].includes(error.name) ||
                    !shouldRetry(error.status, attempt, this.config.retry)) throw error;
                const delay = retryDelay(attempt, this.config.retry, error.headers);
                if (delay === null) throw error;
                await sleep(delay, request.signal);
            }
        }
    }

    /**
     * Execute single request
     */
    private async executeRequest<T>(
        config: RequestConfig,
        ctx: TokenKitContext,
        recovery: RequestRecovery,
        stream = false
    ): Promise<APIResponse<T> | Response | typeof AUTHENTICATION_RECOVERED> {
        const debug = this.config.debug;

        // Apply request interceptors
        let requestConfig = { ...config };
        if (this.config.interceptors?.request) {
            for (const interceptor of this.normalizeInterceptors(this.config.interceptors.request)) {
                requestConfig = await interceptor(requestConfig, ctx);
            }
        }

        const method = requestConfig.method.toUpperCase();
        requestConfig.signal?.throwIfAborted();

        const fullURL = this.buildURL(requestConfig.url, requestConfig.params);
        const manager = requestConfig.skipAuth || !this.isSafeURL(fullURL) ? undefined : this.tokenManager;
        let session: Session | null = null;
        if (manager) {
            const authHeaders = requestConfig.auth?.headers;
            try {
                if (recovery.renewed) {
                    // A managed store can check that logout has not replaced the renewed generation.
                    const managed = this.config.auth?.storage?.provider?.renew;
                    session = managed
                        ? await waitForShared(manager.getSessionAsync(ctx), requestConfig.signal)
                        : recovery.renewed;
                    recovery.renewed = undefined;
                } else {
                    session = await waitForShared(manager.ensure(ctx, requestConfig.auth, authHeaders), requestConfig.signal);
                }
            } catch (cause) {
                if (requestConfig.signal?.aborted || !this.config.auth?.requireSession) throw cause;
                const error = new AuthError('Token renewal temporarily unavailable', 503, undefined, undefined, cause);
                error.name = 'TokenUnavailableError';
                throw error;
            }
            requestConfig.signal?.throwIfAborted();
            if (!session && this.config.auth?.requireSession) throw new AuthError('No active session', 401);
        }

        const headers = await this.buildHeaders(requestConfig, ctx, session);
        if (method !== 'GET' || stream) this.removeHeader(headers, 'if-none-match');

        const etagEnabled = !stream && method === 'GET' && requestConfig.etag === true &&
            !requestConfig.json?.deserialize;
        const etagKey = etagEnabled ? this.resolveEtagKey(fullURL, headers) : undefined;
        const cache = etagEnabled ? this.getEtagCache() : undefined;
        const cachedResponse = method === 'GET' && etagEnabled
            ? await cache!.get(etagKey!)
            : undefined;
        if (cachedResponse && !this.hasHeader(headers, 'If-None-Match')) {
            const etag = cachedResponse.etag;
            if (etag) headers['If-None-Match'] = etag;
        }

        // Build request init
        const init: RequestInit = {
            method,
            headers,
            signal: requestConfig.signal,
        };

        // Add body for appropriate methods
        const methodsWithNoBody = ['GET', 'HEAD'];
        if (requestConfig.body !== undefined && requestConfig.body !== null && !methodsWithNoBody.includes(method)) {
            init.body = requestConfig.body;
        } else if (requestConfig.data !== undefined && !methodsWithNoBody.includes(method)) {
            const serialize = requestConfig.json?.serialize ?? JSON.stringify;
            init.body = serialize(requestConfig.data);

            // Add Content-Type if not already present
            if (!headers['Content-Type'] && !headers['content-type']) {
                headers['Content-Type'] = 'application/json';
            }
        }

        if (this.isFormDataBody(init.body)) {
            this.removeContentTypeHeader(headers);
        }

        const effectiveRequestConfig = this.withEffectiveHeaders(requestConfig, headers);

        // Execute fetch with timeout
        const timeout = requestConfig.timeout ?? this.config.timeout ?? 30000;
        const lifetime = requestLifetime(requestConfig, timeout);
        let upstream: Response | undefined;
        try {
            upstream = await safeFetch(fullURL, {
                ...init,
                signal: stream || timeout !== false ? lifetime.signal : requestConfig.signal,
                ...(stream ? { cache: 'no-store' as const, redirect: 'manual' as const } : {}),
            }, this.config);
            const response = upstream;

            if (response.status === 401 && manager && session && /^(GET|HEAD)$/.test(method) && !recovery.attempted) {
                recovery.attempted = true;
                lifetime.signal.throwIfAborted();
                let renewed: Session | null = null;
                try {
                    const refresh = manager.ensure(ctx, requestConfig.auth, requestConfig.auth?.headers, true, session.accessToken);
                    renewed = await waitForShared(refresh, lifetime.signal);
                } catch (error) {
                    logger.debug('[TokenKit] Resource authentication recovery unavailable', !!debug, {
                        status: (error as { status?: number } | null)?.status,
                    });
                }
                lifetime.signal.throwIfAborted();
                if (renewed) {
                    await response.body?.cancel();
                    lifetime.finish();
                    recovery.renewed = renewed;
                    return AUTHENTICATION_RECOVERED;
                }
            }

            if (stream) {
                if (this.config.interceptors?.streamResponse) {
                    const metadata = { status: response.status, statusText: response.statusText, headers: response.headers,
                        url: response.url || fullURL, ok: response.ok, redirected: response.redirected, type: response.type };
                    for (const interceptor of this.normalizeInterceptors(this.config.interceptors.streamResponse)) {
                        await interceptor(metadata, ctx);
                    }
                }
                return streamingResponse(response, lifetime);
            }

            // A 304 has no response body. Reuse the last successful representation
            // while exposing the current response metadata to the caller.
            if (response.status === 304 && cachedResponse) {
                const notModifiedResponse: APIResponse<T> = {
                    ...cachedResponse.body,
                    status: response.status,
                    statusText: response.statusText,
                    headers: this.headersWithCachedEtag(response.headers, cachedResponse.etag),
                    url: fullURL,
                    ok: true,
                };
                const intercepted = await this.applyResponseInterceptors(notModifiedResponse, ctx);
                lifetime.finish();
                return intercepted;
            }

            // Parse response
            const apiResponse = await this.parseResponse<T>(response, fullURL, effectiveRequestConfig);

            if (etagEnabled && response.status === 200 && response.headers.get('etag') &&
                (!this.config.shouldCacheResponse || await this.config.shouldCacheResponse(effectiveRequestConfig, apiResponse))) {
                await cache!.set(etagKey!, { etag: response.headers.get('etag')!, body: apiResponse });
            }

            // Apply response interceptors
            const intercepted = await this.applyResponseInterceptors(apiResponse, ctx);
            lifetime.finish();
            return intercepted;
        } catch (error) {
            lifetime.finish();
            const failure = lifetime.error(error);
            if (upstream?.body && !upstream.body.locked) await upstream.body.cancel().catch(() => {});
            if (requestConfig.signal?.aborted) throw failure;

            // Apply error interceptors
            if (this.config.interceptors?.error) {
                for (const interceptor of this.normalizeInterceptors(this.config.interceptors.error)) {
                    await interceptor(failure as APIError, ctx);
                }
            }

            if (failure instanceof APIError) throw failure;
            throw new NetworkError((failure as Error).message, effectiveRequestConfig, failure);

        }
    }

    private getEtagCache() {
        const configured = this.config.etagCache;
        if (configured) return configured;
        return {
            get: (key: string) => this.defaultEtagCache.get(key),
            set: (key: string, entry: EtagCacheEntry) => { this.defaultEtagCache.set(key, entry); },
            delete: (key: string) => { this.defaultEtagCache.delete(key); },
            clear: () => { this.defaultEtagCache.clear(); },
        };
    }

    private resolveEtagKey(url: string, headers: Record<string, string>): string {
        return this.config.etagKeyResolver?.(url, headers) ?? url;
    }

    private headersWithCachedEtag(headers: Headers, etag: string): Headers {
        const result = new Headers(headers);
        if (!result.has('etag')) result.set('etag', etag);
        return result;
    }

    /** Invalidate an entry chosen by the consumer, or clear the configured cache. */
    public async invalidateEtagCache(options?: EtagCacheInvalidationOptions): Promise<void> {
        const cache = this.getEtagCache();
        if (options?.key !== undefined) {
            await cache.delete(options.key);
        } else if (cache.clear) {
            await cache.clear();
        }
    }

    /**
     * Parse response
     */
    private async parseResponse<T>(response: Response, url: string, request: RequestConfig): Promise<APIResponse<T>> {
        // 304 responses intentionally have no body, and Response.ok is false for
        // this status even though it is a valid conditional-response result.
        if (response.status === 304) {
            return {
                data: undefined as T,
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
                url,
                ok: true,
            };
        }

        const contentType = response.headers.get('content-type') ?? '';
        let data: T;
        if (response.status === 204 || response.status === 205) {
            data = undefined as T;
        } else if (/(?:\/|\+)json(?:;|$)/i.test(contentType)) {
            const fallback = response.ok ? undefined : response.clone?.();
            try {
                const deserialize = response.ok ? request.json?.deserialize : undefined;
                data = (deserialize ? deserialize(await response.text()) : await response.json()) as T;
            } catch (cause) {
                if (response.ok) {
                    const error = new APIError('Malformed JSON response', 502, undefined, request, cause);
                    error.name = 'ResponseParseError';
                    throw error;
                }
                data = await fallback?.text() as T;
            } finally {
                // An unread error-body clone must not keep the underlying stream alive.
                if (fallback && !fallback.bodyUsed) void fallback.body?.cancel().catch(() => {});
            }
        } else {
            data = await response.text() as T;
        }

        if (!response.ok) {
            const error = new APIError(`Request failed: ${response.status} ${response.statusText}`, response.status, data, request);
            error.headers = response.headers;
            throw error;
        }

        return {
            data,
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
            url,
            ok: response.ok,
        };
    }

    /**
     * Build full URL with query params
     */
    private buildURL(url: string, params?: Record<string, any>): string {
        const fullURL = url.startsWith('http') ? url : this.config.baseURL + url;

        if (!params) return fullURL;

        const urlObj = new URL(fullURL);
        Object.entries(params).forEach(([key, value]) => {
            if (value !== undefined && value !== null) {
                if (Array.isArray(value)) {
                    urlObj.searchParams.delete(key);
                    value.forEach(v => urlObj.searchParams.append(key, String(v)));
                } else {
                    urlObj.searchParams.set(key, String(value));
                }
            }
        });

        return urlObj.toString();
    }

    /**
     * Build request headers
     */
    private async buildHeaders(config: RequestConfig, ctx: TokenKitContext, session: Session | null): Promise<Record<string, string>> {
        const resolvedHeaders = await this.config.resolveHeaders?.(ctx, {
            operation: 'request',
            request: config,
        });
        const headers: Record<string, string> = {
            ...this.config.headers,
            ...resolvedHeaders,
            ...config.headers,
        };

        if (session) {
            const inject = this.config.auth?.injectToken ?? ((token, type) => `${type ?? 'Bearer'} ${token}`);
            this.removeHeader(headers, 'authorization');
            headers.Authorization = inject(session.accessToken, session.tokenType);
        }
        return headers;
    }

    private hasHeader(headers: Record<string, string>, name: string): boolean {
        return Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
    }

    private async applyResponseInterceptors<T>(response: APIResponse<T>, ctx: TokenKitContext): Promise<APIResponse<T>> {
        if (!this.config.interceptors?.response) return response;

        let interceptedResponse = response;
        for (const interceptor of this.normalizeInterceptors(this.config.interceptors.response)) {
            interceptedResponse = await interceptor(interceptedResponse, ctx);
        }
        return interceptedResponse;
    }

    private normalizeInterceptors<T>(interceptors: T | T[]): T[] {
        return Array.isArray(interceptors) ? interceptors : [interceptors];
    }

    /**
     * Check if a URL is safe for token injection (same origin as baseURL)
     */
    private isSafeURL(url: string): boolean {
        try {
            const requestUrl = new URL(url, this.config.baseURL);
            const baseUrl = new URL(this.config.baseURL || 'http://localhost');
            return requestUrl.origin === baseUrl.origin;
        } catch {
            // Only allow relative paths if baseURL is missing or invalid
            return !url.startsWith('http') && !url.startsWith('//');
        }
    }

    private resolveUploadField(
        field: string | ((file: UploadFileInput, index: number) => string),
        file: UploadFileInput,
        index: number
    ): string {
        return typeof field === 'function' ? field(file, index) : field;
    }

    private appendFormFields(formData: FormData, fields?: Record<string, any>): void {
        if (!fields) return;

        Object.entries(fields).forEach(([key, value]) => {
            if (value === undefined || value === null) return;

            if (Array.isArray(value)) {
                value.forEach(item => {
                    if (item !== undefined && item !== null) {
                        formData.append(key, String(item));
                    }
                });
            } else {
                formData.append(key, String(value));
            }
        });
    }

    private isFormDataBody(body: BodyInit | null | undefined): body is FormData {
        return typeof FormData !== 'undefined' && body instanceof FormData;
    }

    private removeContentTypeHeader(headers: Record<string, string>): void {
        Object.keys(headers).forEach((key) => {
            if (key.toLowerCase() === 'content-type') {
                delete headers[key];
            }
        });
    }

    private removeHeader(headers: Record<string, string>, name: string): void {
        Object.keys(headers).forEach((key) => {
            if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
        });
    }

    private withEffectiveHeaders(config: RequestConfig, headers: Record<string, string>): RequestConfig {
        return {
            ...config,
            headers: this.redactHeaders(headers),
        };
    }

    private redactHeaders(headers: Record<string, string>): Record<string, string> {
        const redacted: Record<string, string> = {};
        const sensitiveHeaders = new Set([
            'authorization',
            'cookie',
            'set-cookie',
            'x-api-key',
            'x-auth-token',
        ]);

        Object.entries(headers).forEach(([key, value]) => {
            redacted[key] = sensitiveHeaders.has(key.toLowerCase()) ? '[redacted]' : value;
        });

        return redacted;
    }

    private toBodyInit(bytes: Blob | ArrayBuffer | ArrayBufferView, contentType: string): BodyInit {
        if (bytes instanceof Blob) return bytes;
        return this.toBlob(bytes, contentType);
    }

    private toBlob(bytes: Blob | ArrayBuffer | ArrayBufferView, contentType?: string): Blob {
        if (bytes instanceof Blob) {
            if (contentType && bytes.type !== contentType) {
                return new Blob([bytes], { type: contentType });
            }

            return bytes;
        }

        return new Blob([bytes as BlobPart], { type: contentType ?? MIME_TYPES.OCTET_STREAM });
    }

    private getBlobName(file: Blob | ArrayBuffer | ArrayBufferView): string | undefined {
        if (file instanceof Blob) {
            const name = (file as Blob & { name?: unknown }).name;
            return typeof name === 'string' && name ? name : undefined;
        }

        return undefined;
    }

    /**
     * Login
     */
    async login(credentials: any, options?: LoginOptions): Promise<APIResponse<TokenBundle>> {
        if (!this.tokenManager) {
            throw new Error('Auth is not configured for this client');
        }

        const context = getContextStore();
        return await this.tokenManager.login(context, credentials, options);
    }

    /**
     * Logout
     */
    async logout(): Promise<void> {
        if (!this.tokenManager) {
            throw new Error('Auth is not configured for this client');
        }

        const context = getContextStore();
        await this.tokenManager.logout(context);
    }

    /**
     * Check if authenticated
     */
    isAuthenticated(): boolean {
        if (!this.tokenManager) return false;

        const context = getContextStore();
        return this.tokenManager.isAuthenticated(context);
    }

    /**
     * Check if authenticated
     */
    async isAuthenticatedAsync(): Promise<boolean> {
        if (!this.tokenManager) return false;

        const context = getContextStore();
        return this.tokenManager.isAuthenticatedAsync(context);
    }

    /**
     * Get current session
     */
    getSession(): Session | null {
        if (!this.tokenManager) return null;

        const context = getContextStore();
        return this.tokenManager.getSession(context);
    }

    /**
     * Get current session
     */
    async getSessionAsync(): Promise<Session | null> {
        if (!this.tokenManager) return null;

        const context = getContextStore();
        return this.tokenManager.getSessionAsync(context);
    }

    /**
     * Get a valid session, refreshing tokens when possible
     */
    async getValidSessionAsync(options?: AuthOptions): Promise<Session | null> {
        if (!this.tokenManager) return null;

        const context = getContextStore();
        return this.tokenManager.ensure(context, options);
    }

    /**
     * Manually refresh the current session, even if the access token is still valid
     */
    async refreshSessionAsync(options?: RefreshOptions): Promise<Session | null> {
        if (!this.tokenManager) return null;

        const context = getContextStore();
        const { headers, ...authOptions } = options ?? {};
        return this.tokenManager.ensure(context, authOptions, headers, true);
    }

}

/**
 * Global API client instance.
 * 
 * This client is automatically synchronized with the global configuration 
 * set via the Astro integration or setConfig().
 */
export const api = new APIClient();

/**
 * Create API client.
 * 
 * If no configuration is provided, it returns the global `api` singleton.
 */
export function createClient(config?: Partial<TokenKitConfig>): APIClient {
    if (!config) return api;
    return new APIClient(config);
}
