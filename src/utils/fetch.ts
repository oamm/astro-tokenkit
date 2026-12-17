// packages/astro-tokenkit/src/utils/fetch.ts

import type { ClientConfig, AuthConfig } from '../types';

let sharedInsecureAgent: any = null;
let sharedUndiciFetch: any = null;

/**
 * Perform a fetch request with optional certificate validation bypass
 */
export async function safeFetch(
    url: string,
    init: RequestInit,
    config: ClientConfig | AuthConfig
): Promise<Response> {
    const fetchFn = config.fetch || fetch;
    const fetchOptions: any = { ...init };

    if (config.dangerouslyIgnoreCertificateErrors && !config.fetch && typeof process !== 'undefined') {
        // Use the agent with its matching fetch implementation. Lack of an
        // optional dispatcher keeps standard certificate verification enabled.
        if (!sharedInsecureAgent || !sharedUndiciFetch) {
            const loadOptionalModule = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<any>;
            try {
                const undici = await loadOptionalModule('undici');
                if (undici.Agent && undici.fetch) {
                    sharedInsecureAgent = new undici.Agent({ connect: { rejectUnauthorized: false } });
                    sharedUndiciFetch = undici.fetch;
                }
            } catch {
                // Only dispatcher setup falls back. Never retry a submitted request here.
            }
        }
        if (sharedInsecureAgent && sharedUndiciFetch) {
            return sharedUndiciFetch(url, { ...fetchOptions, dispatcher: sharedInsecureAgent });
        }
    }

    return fetchFn(url, fetchOptions);
}
