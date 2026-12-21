// packages/astro-tokenkit/src/index.ts

// Main client
export { createClient, APIClient, api } from './client/client';

// Integration
export { tokenKit, defineMiddleware } from './integration';

// Middleware
export { createMiddleware } from './middleware';

// Configuration
export { setConfig, getConfig, setTokenManager, getTokenManager } from './config';

// Types
export type {
    ClientConfig,
    AuthConfig,
    RefreshPolicy,
    CookieConfig,
    RetryConfig,
    RequestOptions,
    JsonCodec,
    StreamOptions,
    StreamResponseMetadata,
    StreamResponseInterceptor,
    DeleteOptions,
    EtagCacheEntry,
    EtagCacheProvider,
    EtagKeyResolver,
    ShouldCacheResponse,
    EtagCacheInvalidationOptions,
    RequestConfig,
    HeaderResolver,
    HeaderResolverOperation,
    HeaderResolverOptions,
    BodyMethod,
    SendOptions,
    UploadFileInput,
    UploadFilesOptions,
    UploadFormOptions,
    APIResponse,
    Session,
    TokenBundle,
    FieldMapping,
    RequestInterceptor,
    ResponseInterceptor,
    ErrorInterceptor,
    TokenKitContext,
    TokenKitConfig,
    RefreshOptions,
    LoginOptions,
    OnLoginCallback,
    OnErrorCallback,
    OnSessionInvalidCallback,
    TokenStorageConfig,
    TokenStorageRecord,
    TokenStorageType,
    TokenSessionProvider,
    CredentialGeneration,
} from './types';

// Errors
export {
    APIError,
    AuthError,
    NetworkError,
    TimeoutError,
} from './types';

// Utilities (for advanced users)
export { runWithContext, getContextStore } from './client/context';
export { parseTime, formatTime } from './utils/time';
export {
    MIME_TYPES,
    getDocumentMimeType,
    isMultipartFormData,
    normalizeMimeType,
    shouldSetContentTypeHeader,
} from './utils/mime';
export type { KnownMimeType } from './utils/mime';
