// packages/astro-tokenkit/src/types.ts

import type { AstroCookies } from 'astro';
import type { AsyncLocalStorage } from 'node:async_hooks';
import type { KnownMimeType } from './utils/mime';

/**
 * Token bundle returned from auth endpoints
 */
export interface TokenBundle {
    accessToken: string;
    refreshToken: string;
    accessExpiresAt: number; // Unix timestamp in seconds
    tokenType?: string;
    refreshExpiresAt?: number;
    sessionPayload?: Record<string, any>;
}

/**
 * Minimal context required by TokenKit
 */
export interface TokenKitContext {
    cookies: AstroCookies;
    [key: string]: any;
}


/**
 * Session information
 */
export interface Session {
    accessToken: string;
    expiresAt: number;
    tokenType?: string;
    payload?: Record<string, any>;
}

/** Opt-in JSON handling for a single request. Transport and error handling remain unchanged. */
export interface JsonCodec {
    /** Serialize a data payload. Raw bodies take precedence. */
    serialize?: (data: unknown) => string;
    /** Decode a successful JSON response from its original text. */
    deserialize?: (text: string) => unknown;
}

/**
 * Request options
 */
export interface RequestOptions {
    /** Additional headers */
    headers?: Record<string, string>;
    /** Enable conditional GET requests using ETag responses for this request. */
    etag?: boolean;
    /** Request timeout in ms. Set to false to disable timeout handling. */
    timeout?: number | false;
    /** Query parameters */
    params?: Record<string, any>;
    /** Skip authentication for this request */
    skipAuth?: boolean;
    /** Custom signal for cancellation */
    signal?: AbortSignal;
    /** Custom JSON handling. A custom decoder bypasses the built-in ETag body cache. */
    json?: JsonCodec;
    /** Auth override options for automatic refresh if triggered */
    auth?: RefreshOptions;
}

/** Options for an unbuffered GET. HTTP errors are returned as Response objects. */
export type StreamOptions = Omit<RequestOptions, 'etag' | 'json'> & { etag?: false };

/** Header-only view: streaming interceptors cannot consume or replace the response body. */
export type StreamResponseMetadata = Pick<Response, 'status' | 'statusText' | 'headers' | 'url' | 'ok' | 'redirected' | 'type'>;
export type StreamResponseInterceptor = (response: StreamResponseMetadata, ctx?: TokenKitContext) => void | Promise<void>;

export interface EtagCacheEntry<T = any> {
    etag: string;
    body: APIResponse<T>;
}

export interface EtagCacheProvider {
    get(key: string): EtagCacheEntry | undefined | Promise<EtagCacheEntry | undefined>;
    set(key: string, entry: EtagCacheEntry): void | Promise<void>;
    delete(key: string): void | Promise<void>;
    clear?(): void | Promise<void>;
}

export type EtagKeyResolver = (
    resolvedURL: string,
    effectiveHeaders: Record<string, string>,
) => string;

export type ShouldCacheResponse = (
    request: RequestConfig,
    response: APIResponse,
) => boolean | Promise<boolean>;

export interface EtagCacheInvalidationOptions {
    key?: string;
}

/**
 * Request configuration
 */
export interface RequestConfig extends RequestOptions {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    url: string;
    /** JSON-compatible request payload. TokenKit serializes this as application/json. */
    data?: any;
    /** Raw fetch body. Use for FormData, Blob, ArrayBuffer, streams, or other BodyInit payloads. */
    body?: BodyInit | null;
}

/** DELETE options. Omit data and body to send a request without a payload. */
export type DeleteOptions = Omit<RequestConfig, 'method' | 'url'>;

export type HeaderResolverOperation = 'request' | 'login' | 'refresh' | 'logout';

export interface HeaderResolverOptions {
    /** Current outbound operation. */
    operation: HeaderResolverOperation;
    /** Outbound request config. Present for regular API requests. */
    request?: RequestConfig;
}

export type HeaderResolver = (
    ctx: TokenKitContext,
    options: HeaderResolverOptions
) => Record<string, string> | undefined | null | Promise<Record<string, string> | undefined | null>;

export type BodyMethod = 'POST' | 'PUT' | 'PATCH';

export interface SendOptions extends RequestOptions {
    /** HTTP method used for the request (default: POST). */
    method?: BodyMethod;
    /** Content-Type header for the raw body. */
    contentType?: KnownMimeType | string;
    /** Accept header for the response. */
    accept?: string;
}

export interface UploadFormOptions extends RequestOptions {
    /** HTTP method used for the upload request (default: POST). */
    method?: BodyMethod;
}

export interface UploadFileInput {
    /** File/blob/binary content to append to FormData. */
    file: Blob | ArrayBuffer | ArrayBufferView;
    /** Value appended to the companion Name[index] field. */
    name?: string;
    /** Filename sent in the multipart file part. Defaults to File.name, name, or file_index. */
    filename?: string;
    /** Multipart field name for the file part. */
    fieldName?: string;
    /** Blob MIME type used when wrapping binary values (default: application/octet-stream). */
    contentType?: KnownMimeType | string;
}

export interface UploadFilesOptions extends UploadFormOptions {
    /** Multipart field name for each file (default: files[index]). */
    fileField?: string | ((file: UploadFileInput, index: number) => string);
    /** Companion field name for each filename (default: Name[index]). Pass false to disable. */
    nameField?: string | false | ((file: UploadFileInput, index: number) => string);
    /** Additional form fields to append before file parts. */
    fields?: Record<string, any> | ((file: UploadFileInput, index: number) => Record<string, any> | undefined);
}

/**
 * HTTP response
 */
export interface APIResponse<T = any> {
    data: T;
    status: number;
    statusText: string;
    headers: Headers;
    url: string;
    ok: boolean;
}

/**
 * Field mapping for auto-detection
 */
export interface FieldMapping {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: string;
    expiresIn?: string;
    refreshExpiresAt?: string;
    refreshExpiresIn?: string;
    tokenType?: string;
    sessionPayload?: string;
}

/**
 * Callback after successful login
 */
export type OnLoginCallback = (bundle: TokenBundle, body: any, ctx: TokenKitContext) => void | Promise<void>;

/**
 * Callback after failed login
 */
export type OnErrorCallback = (error: AuthError, ctx: TokenKitContext) => void | Promise<void>;

/**
 * Auth override options
 */
export interface AuthOptions {
    /** Extra data for this specific auth request (login/refresh) */
    data?: Record<string, any>;
    /** Query parameters for this specific auth request */
    params?: Record<string, any>;
    /** Request timeout in ms for this auth request. Set to false to disable timeout handling. */
    timeout?: number | false;
}

/**
 * Manual refresh options
 */
export interface RefreshOptions extends AuthOptions {
    /** Extra headers for this specific refresh request */
    headers?: Record<string, string>;
}

/**
 * Login options
 */
export interface LoginOptions extends AuthOptions {
    /** Extra headers for this specific login request */
    headers?: Record<string, string>;
    /** Request timeout in ms for this login request. Set to false to disable timeout handling. */
    timeout?: number | false;
    /** Callback after successful login */
    onLogin?: OnLoginCallback;
    /** Callback after failed login */
    onError?: OnErrorCallback;
}

/**
 * OnRefresh callback
 */
export type OnRefreshCallback = (bundle: TokenBundle, ctx: TokenKitContext) => void | Promise<void>;

/**
 * OnRefreshError callback
 */
export type OnRefreshErrorCallback = (error: AuthError, ctx: TokenKitContext) => void | Promise<void>;

/**
 * OnSessionInvalid callback
 */
export type OnSessionInvalidCallback = (error: AuthError, ctx: TokenKitContext) => void | Promise<void>;

/**
 * Auth configuration
 */
export interface AuthConfig {
    /** Login endpoint (relative to baseURL) */
    login: string;
    /** Refresh endpoint (relative to baseURL) */
    refresh: string;
    /** Logout endpoint (optional, relative to baseURL) */
    logout?: string;

    /** Content type for auth requests (default: 'application/json') */
    contentType?: 'application/json' | 'application/x-www-form-urlencoded';

    /** Extra headers for login/refresh requests */
    headers?: Record<string, string>;

    /** Resolve dynamic headers for auth requests from the current request context */
    resolveHeaders?: HeaderResolver;

    /** Extra data for login request */
    loginData?: Record<string, any>;

    /** Query parameters for login request */
    loginParams?: Record<string, any>;

    /** Extra data for refresh request */
    refreshData?: Record<string, any>;

    /** Query parameters for refresh request */
    refreshParams?: Record<string, any>;

    /** Field name for refresh token in refresh request (default: 'refreshToken') */
    refreshRequestField?: string;

    /** Field mapping (auto-detected if not provided) */
    fields?: FieldMapping;

    /** Custom login response parser */
    parseLogin?: (body: any) => TokenBundle;
    /** Custom refresh response parser */
    parseRefresh?: (body: any) => TokenBundle;

    /** Reject a refresh response unless it supplies a different refresh token. */
    requireRefreshTokenRotation?: boolean;

    /** Use Lynx's recoverable refresh grant with a durable, shared session provider. */
    recoverableRefresh?: boolean;

    /** Require a usable managed session before forwarding an authenticated request. */
    requireSession?: boolean;

    /** Recognize an authoritative refresh-grant rejection. Status alone is insufficient. */
    isDefinitiveRefreshFailure?: (status: number, body: unknown) => boolean;

    /** Custom token injection function (default: Bearer) */
    injectToken?: (token: string, type?: string) => string;

    /** Request timeout in ms for auth requests (login, refresh, logout). Set to false to disable timeout handling. */
    timeout?: number | false;

    /** Refresh policy */
    policy?: RefreshPolicy;

    /** Cookie configuration */
    cookies?: CookieConfig;

    /** Token storage configuration (default: cookie) */
    storage?: TokenStorageConfig;

    /** Custom fetch implementation */
    fetch?: typeof fetch;

    /** Dangerously ignore certificate errors (bypass SSL validation) */
    dangerouslyIgnoreCertificateErrors?: boolean;

    /** Enable debug logging for auth operations */
    debug?: boolean;

    /** Callback after successful refresh */
    onRefresh?: OnRefreshCallback;

    /** Callback after failed refresh */
    onRefreshError?: OnRefreshErrorCallback;

    /** Callback after the default store invalidates a definitively rejected refresh grant */
    onSessionInvalid?: OnSessionInvalidCallback;
}

/**
 * Refresh policy
 */
export interface RefreshPolicy {
    /** Refresh before expiry (e.g., '5m' or 300) */
    refreshBefore?: string | number;
    /** Clock skew tolerance (e.g., '1m' or 60) */
    clockSkew?: string | number;
    /** Minimum interval between refreshes (e.g., '30s' or 30) */
    minInterval?: string | number;
}

/**
 * Cookie configuration
 */
export interface CookieConfig {
    /** Secure flag (auto-detected from NODE_ENV if not set) */
    secure?: boolean;
    /** SameSite policy */
    sameSite?: 'strict' | 'lax' | 'none';
    /** Cookie domain */
    domain?: string;
    /** Cookie names prefix */
    prefix?: string;
}

export type TokenStorageType = 'cookie' | 'session';

export interface TokenStorageRecord {
    accessToken: string;
    refreshToken: string;
    refreshExpiresAt?: number;
    expiresAt: number;
    lastRefreshAt: number;
    tokenType?: string;
}

export interface CredentialGeneration {
    refreshToken: string;
    accessToken?: string | null;
}

export interface TokenSessionProvider {
    /**
     * Coordinate renewal for this session and generation. Own exchange, atomic storage,
     * and definitive invalidation. A null exchange result means definitive rejection;
     * a thrown error means credentials remain recoverable.
     */
    renew?: (
        ctx: TokenKitContext,
        key: string,
        expected: CredentialGeneration,
        exchange: (operationId?: string) => Promise<TokenBundle | null>,
        recoverable?: boolean,
    ) => Promise<TokenBundle | null>;
    get?: (ctx: TokenKitContext, key: string) => TokenStorageRecord | undefined | null | Promise<TokenStorageRecord | undefined | null>;
    set?: (ctx: TokenKitContext, key: string, value: TokenStorageRecord, options?: { ttl?: number }) => void | Promise<void>;
    delete?: (ctx: TokenKitContext, key: string) => void | Promise<void>;
    destroy?: (ctx: TokenKitContext) => void | Promise<void>;
}

export interface TokenStorageConfig {
    /** Where token data is persisted (default: cookie) */
    type?: TokenStorageType;
    /** Session key used when type is session (default: tokenkit) */
    key?: string;
    /** Custom session provider. Defaults to ctx.session when available. */
    provider?: TokenSessionProvider;
}

/**
 * Retry configuration
 */
export interface RetryConfig {
    /** Number of retry attempts */
    attempts?: number;
    /** Status codes to retry */
    statusCodes?: number[];
    /** Backoff strategy */
    backoff?: 'linear' | 'exponential';
    /** Initial delay in ms */
    delay?: number;
}

/**
 * Idle timeout configuration
 */
export interface IdleConfig {
    /** Idle timeout in seconds */
    timeout: number;
    /** 
     * Callback when idle timeout is reached.
     * Can be a function OR a string (name of a global function on window).
     * 
     * NOTE: If using the Astro integration, passing a function here won't work 
     * in astro.config.mjs because it's not serializable. Use a string name 
     * of a global function or window.addEventListener('tk:idle', ...) instead.
     */
    onIdle?: (() => void) | string;
    /**
     * Internal callback used by the browser bootstrap when activity is observed.
     * This is not serialized from astro.config.mjs.
     */
    onActivity?: () => void;
    /** Whether to automatically logout on idle (default: true) */
    autoLogout?: boolean;
    /** Whether active browser sessions should periodically touch Astro middleware so tokens can refresh (default: false) */
    keepAlive?: boolean;
    /** Minimum seconds between keepalive requests while the user is active (default: 60) */
    keepAliveInterval?: number;
    /** Whether to reload the page after automatic logout (default: true) */
    reload?: boolean;
    /** Whether to monitor activity only on the active tab (default: true) */
    activeTabOnly?: boolean;
    /** 
     * Paths to exclude from idle monitoring.
     * If the current path matches any of these, idle monitoring will be disabled.
     */
    excludePaths?: string[];
    /** 
     * Custom data to pass to the 'tk:idle' event. 
     * Ideal for configuring client-side alerts (e.g. SweetAlert).
     */
    alert?: AlertOptions | any;
}

/**
 * Alert options for client-side notifications (e.g. SweetAlert)
 */
export interface AlertOptions {
    title?: string;
    text?: string;
    icon?: 'success' | 'error' | 'warning' | 'info' | 'question' | string;
    [key: string]: any;
}

/**
 * Request interceptor
 */
export type RequestInterceptor = (
    config: RequestConfig,
    ctx?: TokenKitContext
) => RequestConfig | Promise<RequestConfig>;

/**
 * Response interceptor
 */
export type ResponseInterceptor = <T = any>(
    response: APIResponse<T>,
    ctx?: TokenKitContext
) => APIResponse<T> | Promise<APIResponse<T>>;

/**
 * Error interceptor
 */
export type ErrorInterceptor = (
    error: APIError,
    ctx?: TokenKitContext
) => never | Promise<never>;

/**
 * Interceptors configuration
 */
export interface InterceptorsConfig {
    request?: RequestInterceptor | RequestInterceptor[];
    response?: ResponseInterceptor | ResponseInterceptor[];
    /** Metadata-only hooks for api.stream(); parsed response interceptors are skipped. */
    streamResponse?: StreamResponseInterceptor | StreamResponseInterceptor[];
    error?: ErrorInterceptor | ErrorInterceptor[];
}

/**
 * Client configuration
 */
export interface ClientConfig {
    /** Base URL for all requests */
    baseURL: string;

    /** Auth configuration (optional for non-auth clients) */
    auth?: AuthConfig;

    /** Default headers for all requests */
    headers?: Record<string, string>;

    /** Resolve dynamic headers for outbound requests from the current request context */
    resolveHeaders?: HeaderResolver;

    /** Default timeout in ms. Set to false to disable timeout handling. */
    timeout?: number | false;

    /** Retry configuration. Set to false to disable automatic retries. */
    retry?: RetryConfig | false;

    /** Interceptors */
    interceptors?: InterceptorsConfig;

    /** Idle timeout configuration */
    idle?: IdleConfig;
    
    /** AsyncLocalStorage instance (Node only) */
    context?: AsyncLocalStorage<any>;
    
    /** Custom context store getter */
    getContextStore?: () => TokenKitContext | undefined | null;

    /** Custom context store setter */
    setContextStore?: (ctx: TokenKitContext) => void;
    
    /** Custom context runner */
    runWithContext?: <T>(ctx: TokenKitContext, fn: () => T) => T;

    /** Custom fetch implementation */
    fetch?: typeof fetch;

    /** Enable debug logging */
    debug?: boolean;

    etagCache?: EtagCacheProvider;
    etagKeyResolver?: EtagKeyResolver;
    shouldCacheResponse?: ShouldCacheResponse;

    /** Dangerously ignore certificate errors (bypass SSL validation) */
    dangerouslyIgnoreCertificateErrors?: boolean;
}

/**
 * TokenKit Global Configuration
 */
export interface TokenKitConfig extends Partial<ClientConfig> {
    /** 
     * Whether to automatically inject the middleware (default: true).
     * If false, you must manually export onRequest = api.middleware() in src/middleware.ts
     */
    autoMiddleware?: boolean;
}

/**
 * API Error
 */
export class APIError extends Error {
    headers?: Headers;
    constructor(
        message: string,
        public status?: number,
        public response?: any,
        public request?: RequestConfig,
        public cause?: any
    ) {
        super(message);
        this.name = 'APIError';
        if (cause && !this.cause) this.cause = cause;
    }
}

/**
 * Authentication Error
 */
export class AuthError extends APIError {
    constructor(message: string, status?: number, response?: any, request?: RequestConfig, cause?: any) {
        super(message, status, response, request, cause);
        this.name = 'AuthError';
    }
}

/**
 * Network Error
 */
export class NetworkError extends APIError {
    constructor(message: string, request?: RequestConfig, cause?: any) {
        super(message, undefined, undefined, request, cause);
        this.name = 'NetworkError';
    }
}

/**
 * Timeout Error
 */
export class TimeoutError extends APIError {
    constructor(message: string, request?: RequestConfig, cause?: any) {
        super(message, undefined, undefined, request, cause);
        this.name = 'TimeoutError';
    }
}
