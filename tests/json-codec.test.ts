import { describe, expect, it, vi } from 'vitest';
import { createClient, runWithContext, TimeoutError, type TokenKitContext } from '../src';

const context = { cookies: {} } as TokenKitContext;
const exact = '1234567890123456789012.123456';
const options = { baseURL: 'https://example.test', retry: false as const };

describe('request JSON codecs', () => {
    it('passes original numeric tokens to the decoder and serializes request data once', async () => {
        const body = `{"amount":${exact}}`;
        const fetch = vi.fn().mockImplementation(async () =>
            new Response(body, { headers: { 'content-type': 'application/vnd.example+json' } }));
        const client = createClient({ ...options, fetch });
        const serialize = vi.fn(() => body);
        const deserialize = vi.fn((text: string) => text);

        await runWithContext(context, async () => {
            const response = await client.post<string>('/values', { amount: exact }, {
                json: { serialize, deserialize }
            });
            expect(response.data).toBe(body);
            expect(serialize).toHaveBeenCalledExactlyOnceWith({ amount: exact });
            expect(deserialize).toHaveBeenCalledExactlyOnceWith(body);
            expect(fetch).toHaveBeenCalledWith('https://example.test/values', expect.objectContaining({
                body, headers: expect.objectContaining({ 'Content-Type': 'application/json' })
            }));
            await client.send('/values', body, { contentType: 'application/json', json: { serialize } });
            expect(serialize).toHaveBeenCalledTimes(1);
        });
    });

    it('uses standard error parsing and skips empty responses', async () => {
        const fetch = vi.fn()
            .mockResolvedValueOnce(new Response('{"errors":{"amount":["Invalid"]}}', {
                status: 422, headers: { 'content-type': 'application/problem+json' }
            }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const client = createClient({ ...options, fetch });
        const deserialize = vi.fn();
        await runWithContext(context, async () => {
            await expect(client.get('/values', { json: { deserialize } })).rejects.toMatchObject({
                status: 422, response: { errors: { amount: ['Invalid'] } }
            });
            await expect(client.get('/values', { json: { deserialize } })).resolves.toMatchObject({
                status: 204, data: undefined
            });
            expect(deserialize).not.toHaveBeenCalled();
        });
    });

    it('does not reuse a different decoding mode in the ETag body cache', async () => {
        const fetch = vi.fn()
            .mockImplementationOnce(async () => Response.json({ amount: 1 }, { headers: { etag: '"v1"' } }))
            .mockImplementationOnce(async () => new Response(`{"amount":${exact}}`, {
                headers: { 'content-type': 'application/json', etag: '"v1"' }
            }))
            .mockResolvedValueOnce(new Response(null, { status: 304 }));
        const client = createClient({ ...options, fetch });
        await runWithContext(context, async () => {
            await client.get('/values', { etag: true });
            const json = { deserialize: (text: string) => text };
            const decoded = await client.get('/values', { etag: true, json });
            expect(decoded.data).toContain(exact);
            expect(new Headers(fetch.mock.calls[1][1].headers).has('if-none-match')).toBe(false);
            const validated = await client.get('/values', { etag: true, json, headers: { 'If-None-Match': '"v1"' } });
            expect(validated).toMatchObject({ status: 304, data: undefined });
            expect(new Headers(fetch.mock.calls[2][1].headers).get('if-none-match')).toBe('"v1"');
        });
    });

    it('retains timeout and cancellation during custom body decoding', async () => {
        const deserialize = vi.fn();
        const fetch = vi.fn(async (_url: string, init: RequestInit) => {
            const body = new ReadableStream({
                start(controller) {
                    init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
                }
            });
            return new Response(body, { headers: { 'content-type': 'application/json' } });
        });
        const client = createClient({ ...options, fetch });
        await runWithContext(context, async () => {
            await expect(client.get('/values', { timeout: 5, json: { deserialize } })).rejects.toBeInstanceOf(TimeoutError);
            const controller = new AbortController();
            const pending = client.get('/values', { signal: controller.signal, json: { deserialize } });
            await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
            const reason = new Error('navigation');
            controller.abort(reason);
            await expect(pending).rejects.toBe(reason);
            expect(deserialize).not.toHaveBeenCalled();
        });
    });

    it.each(['CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'])(
        'treats %s as a transport failure and leaves the session usable',
        async (code) => {
            const credentials = { accessToken: 'available', refreshToken: 'available-refresh', expiresAt: Date.now() / 1000 + 3600 };
            const destroy = vi.fn();
            const sessionContext = {
                ...context,
                session: { get: async () => credentials, set: vi.fn(), delete: vi.fn(), destroy }
            };
            const certificateError = new TypeError('fetch failed', { cause: { code } });
            const fetch = vi.fn()
                .mockRejectedValueOnce(certificateError)
                .mockRejectedValueOnce(certificateError)
                .mockRejectedValueOnce(certificateError)
                .mockImplementationOnce(async () => Response.json({ active: true }));
            const client = createClient({
                ...options, fetch, retry: { attempts: 2, delay: 1 },
                auth: { login: '/login', refresh: '/refresh', requireSession: true, storage: { type: 'session' } }
            });
            await runWithContext(sessionContext, async () => {
                await expect(client.get('/values')).rejects.toMatchObject({ name: 'NetworkError' });
                expect(fetch).toHaveBeenCalledTimes(2);
                await expect(client.post('/values', {})).rejects.toMatchObject({ name: 'NetworkError' });
                expect(fetch).toHaveBeenCalledTimes(3);
                await expect(client.get('/values')).resolves.toMatchObject({ data: { active: true } });
                expect(fetch.mock.calls.every(([url]) => url === 'https://example.test/values')).toBe(true);
                expect(destroy).not.toHaveBeenCalled();
                expect(sessionContext.session.delete).not.toHaveBeenCalled();
            });
        }
    );
});
