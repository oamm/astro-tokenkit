import { describe, expect, it, vi } from 'vitest';
import { createClient, runWithContext, type AuthConfig, type TokenKitContext } from '../src';

function setup(fetchMock: typeof fetch, expiresIn = -1, auth: Partial<AuthConfig> = {}) {
    const now = Math.floor(Date.now() / 1000);
    const store = new Map<string, unknown>([['tokenkit', {
        accessToken: 'access-before', refreshToken: 'refresh-before',
        expiresAt: now + expiresIn, lastRefreshAt: now - 900,
    }]]);
    const context: TokenKitContext = {
        cookies: { get: vi.fn(), delete: vi.fn() } as unknown as TokenKitContext['cookies'],
        session: {
            get: async (key: string) => store.get(key),
            set: (key: string, value: unknown) => store.set(key, value),
            delete: (key: string) => store.delete(key),
            destroy: () => store.clear(),
        },
    };
    const client = createClient({
        baseURL: 'https://api.example.test',
        auth: { login: '/token', refresh: '/token', storage: { type: 'session' }, ...auth },
        fetch: fetchMock,
        retry: { attempts: 2, delay: 1 },
    });
    return { context, store, client };
}

describe('refresh and replay regressions', () => {
    it('preserves a refreshable session for an unclassified authority rejection', async () => {
        const { context, store, client } = setup(vi.fn().mockResolvedValue(Response.json({ error: 'invalid_client' }, { status: 401 })));
        await expect(runWithContext(context, () => client.getValidSessionAsync())).rejects.toMatchObject({ status: 401 });
        expect(store.get('tokenkit')).toMatchObject({ refreshToken: 'refresh-before' });
    });

    it('retains the current refresh token when the authority issues only an access token', async () => {
        const { context, store, client } = setup(vi.fn().mockResolvedValue(Response.json({ access_token: 'new-access', expires_in: 600 })));
        await expect(runWithContext(context, () => client.getValidSessionAsync())).resolves.toMatchObject({ accessToken: 'new-access' });
        expect(store.get('tokenkit')).toMatchObject({ refreshToken: 'refresh-before' });
    });

    it('does not revive a session when logout wins during rotation', async () => {
        const started = Promise.withResolvers<void>();
        const exchange = Promise.withResolvers<Response>();
        const { context, store, client } = setup(vi.fn().mockImplementation(() => {
            started.resolve();
            return exchange.promise;
        }));
        const renewal = runWithContext(context, () => client.getValidSessionAsync());
        await started.promise;
        await runWithContext(context, () => client.logout());
        exchange.resolve(Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 600 }));
        await expect(renewal).resolves.toBeNull();
        expect(store.has('tokenkit')).toBe(false);
    });

    it('submits an uncertain write once', async () => {
        const fetchMock = vi.fn().mockRejectedValue(new TypeError('connection lost'));
        const { client, context } = setup(fetchMock, 900);
        await expect(runWithContext(context, () => client.post('/payments', { amount: 100 }))).rejects.toThrow();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects a success without rotation when the authority contract requires it', async () => {
        const fetchMock = vi.fn().mockResolvedValue(Response.json({ access_token: 'new-access', expires_in: 600 }));
        const { context, store, client } = setup(fetchMock, -1, { requireRefreshTokenRotation: true });
        await expect(runWithContext(context, () => client.getValidSessionAsync())).rejects.toThrow('Invalid refresh response');
        expect(store.get('tokenkit')).toMatchObject({ refreshToken: 'refresh-before' });
    });

    it('preserves the existing refresh-token expiry when an exchange keeps that token', async () => {
        const now = Math.floor(Date.now() / 1000);
        const fetchMock = vi.fn().mockResolvedValue(Response.json({ access_token: 'new-access', expires_in: 600 }));
        const { context, store, client } = setup(fetchMock);
        store.set('tokenkit', { ...store.get('tokenkit') as object, refreshExpiresAt: now + 90 });
        await expect(runWithContext(context, () => client.getValidSessionAsync())).resolves.toMatchObject({ accessToken: 'new-access' });
        expect(store.get('tokenkit')).toMatchObject({ refreshExpiresAt: now + 90 });
        store.set('tokenkit', { ...store.get('tokenkit') as object, expiresAt: now - 1, refreshExpiresAt: now - 1 });
        await expect(runWithContext(context, () => client.getValidSessionAsync())).resolves.toBeNull();
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('leaves shared renewal running when an individual request is cancelled', async () => {
        const started = Promise.withResolvers<void>();
        const exchange = Promise.withResolvers<Response>();
        const fetchMock = vi.fn().mockImplementation(() => {
            started.resolve();
            return exchange.promise;
        });
        const { context, store, client } = setup(fetchMock);
        const controller = new AbortController();
        const cancelled = expect(runWithContext(context, () => client.get('/me', { signal: controller.signal })))
            .rejects.toMatchObject({ name: 'AbortError' });
        await started.promise;
        const waiting = runWithContext(context, () => client.getValidSessionAsync());
        controller.abort();
        await cancelled;
        exchange.resolve(Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 600 }));
        await expect(waiting).resolves.toMatchObject({ accessToken: 'new-access' });
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(store.get('tokenkit')).toMatchObject({ refreshToken: 'new-refresh' });
    });

    it('bounds token response body parsing even when the transport never completes it', async () => {
        vi.useFakeTimers();
        try {
            const response = new Response(new ReadableStream());
            const { context, store, client } = setup(vi.fn().mockResolvedValue(response), -1, { timeout: 20 });
            const result = expect(runWithContext(context, () => client.getValidSessionAsync())).rejects.toThrow('timed out');
            await vi.advanceTimersByTimeAsync(20);
            await result;
            expect(store.get('tokenkit')).toMatchObject({ refreshToken: 'refresh-before' });
        } finally {
            vi.useRealTimers();
        }
    });


    it('reuses the stored operation after losing a response and validates the acknowledgement', async () => {
        const operation = '62970f5d-ae23-43b7-b6d2-955b59ddfc58';
        const publish = vi.fn();
        const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_, request) => {
            const form = new URLSearchParams(String(request?.body));
            expect(form.get('grant_type')).toBe('urn:lynx:oauth:grant-type:recoverable-refresh');
            expect(form.get('refresh_operation_id')).toBe(operation);
            expect(form.get('refresh_token')).toBe('refresh-before');
            if (fetchMock.mock.calls.length === 1) throw new TypeError('connection lost');
            return Response.json({
                access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 600,
                refresh_operation_id: fetchMock.mock.calls.length === 2 ? 'mismatched' : operation,
            });
        });
        const { context, client } = setup(fetchMock, -1, {
            recoverableRefresh: true,
            refreshRequestField: 'refresh_token',
            contentType: 'application/x-www-form-urlencoded',
            storage: {
                type: 'session',
                provider: {
                    get: async () => ({
                        accessToken: 'access-before', refreshToken: 'refresh-before',
                        expiresAt: 1, lastRefreshAt: 1,
                    }),
                    set: vi.fn(),
                    delete: vi.fn(),
                    renew: async (_, __, ___, exchange) => {
                        const credentials = await exchange(operation);
                        publish(credentials);
                        return credentials;
                    },
                },
            },
        });
        await expect(runWithContext(context, () => client.getValidSessionAsync())).rejects.toMatchObject({
            message: 'Refresh request failed', cause: { message: 'connection lost' },
        });
        await expect(runWithContext(context, () => client.getValidSessionAsync())).rejects.toThrow('Invalid refresh response');
        await expect(runWithContext(context, () => client.getValidSessionAsync())).resolves.toMatchObject({
            accessToken: 'new-access',
        });
        expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            accessToken: 'new-access', refreshToken: 'new-refresh',
        }));
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('fails before exchange when no durable provider supplies an operation', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        const { context, client } = setup(fetchMock, -1, { recoverableRefresh: true });
        await expect(runWithContext(context, () => client.getValidSessionAsync())).rejects.toThrow('shared session provider');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('keeps resource headers out of the token exchange', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 600 }))
            .mockResolvedValueOnce(Response.json({ ok: true }));
        const { context, client } = setup(fetchMock, -1, { contentType: 'application/x-www-form-urlencoded' });
        await runWithContext(context, () => client.get('/me', {
            headers: { 'Content-Type': 'application/json', 'X-Resource': 'resource-only' },
            auth: { headers: { 'X-Grant': 'authority-only' } },
        }));
        expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Grant': 'authority-only',
        });
        expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('X-Resource');
        expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty('X-Grant');
    });


    it('keeps login query values and returned credentials out of diagnostics', async () => {
        const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        try {
            const fetchMock = vi.fn().mockResolvedValue(Response.json({
                access_token: 'fixture-private-access', refresh_token: 'fixture-private-refresh', expires_in: 600,
            }));
            const { context, client } = setup(fetchMock, -1, { debug: true });
            await runWithContext(context, () => client.login(
                { username: 'fixture-user', password: 'fixture-private-password' },
                { params: { hint: 'fixture-private-hint' } },
            ));
            const diagnostics = JSON.stringify(spy.mock.calls);
            expect(diagnostics).toContain('sending login request');
            expect(diagnostics).not.toContain('fixture-private-');
        } finally {
            spy.mockRestore();
        }
    });

});
