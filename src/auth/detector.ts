// packages/astro-tokenkit/src/auth/detector.ts

import type { TokenBundle, FieldMapping } from '../types';

/**
 * Common field names for access tokens
 */
const ACCESS_TOKEN_FIELDS = [
    'access_token',
    'accessToken',
    'token',
    'jwt',
    'id_token',
    'idToken',
];

/**
 * Common field names for refresh tokens
 */
const REFRESH_TOKEN_FIELDS = [
    'refresh_token',
    'refreshToken',
    'refresh',
];

/**
 * Common field names for expiration timestamp
 */
const EXPIRES_AT_FIELDS = [
    'expires_at',
    'expiresAt',
    'exp',
    'expiry',
];

/**
 * Common field names for expires_in (seconds)
 */
const EXPIRES_IN_FIELDS = [
    'expires_in',
    'expiresIn',
    'ttl',
];

/**
 * Common field names for token type
 */
const TOKEN_TYPE_FIELDS = [
    'token_type',
    'tokenType',
];

/**
 * Common field names for session payload
 */
const SESSION_PAYLOAD_FIELDS = [
    'user',
    'profile',
    'account',
    'data',
];

/**
 * Auto-detect token fields from response body
 */
export function autoDetectFields(body: any, fieldMapping?: FieldMapping, previousRefreshToken?: string): TokenBundle {
    // Helper to find field
    const findField = (candidates: string[], mapping?: string): any => {
        if (mapping && body[mapping] !== undefined) {
            return body[mapping];
        }
        for (const candidate of candidates) {
            if (body[candidate] !== undefined) {
                return body[candidate];
            }
        }
        return undefined;
    };

    // Detect access token
    const accessToken = findField(ACCESS_TOKEN_FIELDS, fieldMapping?.accessToken);
    if (!accessToken) {
        throw new Error(
            `Could not detect access token field. Tried: ${ACCESS_TOKEN_FIELDS.join(', ')}. ` +
            `Provide custom parseLogin/parseRefresh or field mapping.`
        );
    }

    // Detect refresh token
    const responseRefreshToken = findField(REFRESH_TOKEN_FIELDS, fieldMapping?.refreshToken);
    const refreshToken = responseRefreshToken === undefined ? previousRefreshToken : responseRefreshToken;
    if (!refreshToken) {
        throw new Error(
            `Could not detect refresh token field. Tried: ${REFRESH_TOKEN_FIELDS.join(', ')}. ` +
            `Provide custom parseLogin/parseRefresh or field mapping.`
        );
    }

    // Parse numeric fields without accepting a partially numeric string.
    const numberField = (value: unknown): number | undefined => {
        if (value === undefined) return undefined;
        if (typeof value === 'number') return value;
        return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
    };
    const now = Math.floor(Date.now() / 1000);
    const accessExpiry = numberField(findField(EXPIRES_AT_FIELDS, fieldMapping?.expiresAt));
    const accessLifetime = numberField(findField(EXPIRES_IN_FIELDS, fieldMapping?.expiresIn));
    const accessExpiresAt = accessExpiry ?? (accessLifetime === undefined ? undefined : now + accessLifetime);
    const refreshExpiry = numberField(findField(
        ['refresh_expires_at', 'refresh_token_expires_at', 'refreshExpiresAt'], fieldMapping?.refreshExpiresAt,
    ));
    const refreshLifetime = numberField(findField(
        ['refresh_expires_in', 'refresh_token_expires_in', 'refreshExpiresIn'], fieldMapping?.refreshExpiresIn,
    ));
    const refreshExpiresAt = refreshExpiry ?? (refreshLifetime === undefined ? undefined : now + refreshLifetime);

    if (accessExpiresAt === undefined) {
        throw new Error(
            `Could not detect expiration field. Tried: ${[...EXPIRES_AT_FIELDS, ...EXPIRES_IN_FIELDS].join(', ')}. ` +
            `Provide custom parseLogin/parseRefresh or field mapping.`
        );
    }

    // Detect session payload (optional)
    const sessionPayload = findField(SESSION_PAYLOAD_FIELDS, fieldMapping?.sessionPayload);

    // Detect token type (optional)
    const tokenType = findField(TOKEN_TYPE_FIELDS, fieldMapping?.tokenType);

    return {
        accessToken,
        refreshToken,
        accessExpiresAt,
        refreshExpiresAt,
        tokenType: tokenType || undefined,
        sessionPayload: sessionPayload || undefined,
    };
}

/**
 * Parse JWT payload without verification (for reading only)
 */
export function parseJWTPayload(token: string): Record<string, any> | null {
    try {
        const parts = token.split('.');
        if (parts.length !== 3) {
            return null;
        }

        const payload = parts[1];
        
        // Better UTF-8 support for environments with Buffer (like Node.js/Astro)
        if (typeof Buffer !== 'undefined') {
            return JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
        }
        
        const decoded = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
        return JSON.parse(decoded);
    } catch {
        return null;
    }
}