import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { contextError, providerError, toErrorJson, WebAiError, wrapError } from '../../web-ai/errors.mjs';
import { isPageDeathError } from '../../web-ai/tab-recovery.mjs';
import { createTempBrowserEnv } from '../helpers/temp-env.mjs';

describe('web-ai WebAiError', () => {
    it('constructs with sane defaults when fields are missing', () => {
        const err = new WebAiError({ message: 'something' });
        expect(err.name).toBe('WebAiError');
        expect(err.errorCode).toBe('internal.unhandled');
        expect(err.stage).toBe('internal');
        expect(err.retryHint).toBe('report');
        expect(err.mutationAllowed).toBe(false);
        expect(err.selectorsTried).toEqual([]);
        expect(err.evidence).toBeNull();
        expect(err.message).toBe('something');
    });

    it('preserves all catalog fields and serializes them deterministically', () => {
        const err = new WebAiError({
            errorCode: 'cdp.target-mismatch',
            stage: 'connect',
            vendor: 'chatgpt',
            retryHint: 'tab-switch',
            message: 'active tab is not ChatGPT',
            mutationAllowed: false,
            selectorsTried: [],
            evidence: { url: 'https://example.com/' },
        });
        const json = err.toJSON();
        expect(json).toEqual({
            name: 'WebAiError',
            errorCode: 'cdp.target-mismatch',
            stage: 'connect',
            message: 'active tab is not ChatGPT',
            retryHint: 'tab-switch',
            vendor: 'chatgpt',
            mutationAllowed: false,
            selectorsTried: [],
            evidence: { url: 'https://example.com/' },
        });
    });

    it('omits undefined keys from the JSON envelope', () => {
        const err = new WebAiError({
            errorCode: 'context.symlink-rejected',
            stage: 'context-preflight',
            retryHint: 'path-list',
            message: 'symlink rejected',
        });
        const json = err.toJSON();
        expect(json.vendor).toBeUndefined();
        expect(Object.keys(json)).not.toContain('vendor');
        expect(json.evidence).toBeNull();
    });

    it('JSON.stringify(err) round-trips through toJSON', () => {
        const err = new WebAiError({
            errorCode: 'provider.composer-not-visible',
            stage: 'composer-prereq',
            vendor: 'grok',
            retryHint: 're-snapshot',
            message: 'grok composer not visible',
            selectorsTried: ['.ProseMirror'],
        });
        const parsed = JSON.parse(JSON.stringify(err));
        expect(parsed.errorCode).toBe('provider.composer-not-visible');
        expect(parsed.selectorsTried).toEqual(['.ProseMirror']);
        expect(parsed.vendor).toBe('grok');
    });
});

describe('web-ai wrapError', () => {
    it('passes through an existing WebAiError unchanged', () => {
        const original = new WebAiError({ errorCode: 'provider.poll-timeout', stage: 'poll', retryHint: 'poll-or-resume', message: 'timeout' });
        expect(wrapError(original)).toBe(original);
    });

    it('wraps a plain Error with internal.unhandled defaults', () => {
        const wrapped = wrapError(new Error('boom'));
        expect(wrapped).toBeInstanceOf(WebAiError);
        expect(wrapped.errorCode).toBe('internal.unhandled');
        expect(wrapped.stage).toBe('internal');
        expect(wrapped.retryHint).toBe('report');
        expect(wrapped.message).toBe('boom');
        expect(wrapped.cause).toBeInstanceOf(Error);
        expect(wrapped.cause.message).toBe('boom');
    });

    it('lets fallback init override the wrapping defaults', () => {
        const wrapped = wrapError(new Error('mismatch'), {
            errorCode: 'cdp.target-mismatch',
            stage: 'connect',
            retryHint: 'tab-switch',
            vendor: 'chatgpt',
        });
        expect(wrapped.errorCode).toBe('cdp.target-mismatch');
        expect(wrapped.vendor).toBe('chatgpt');
        expect(wrapped.message).toBe('mismatch');
    });

    it('handles non-Error throws (string, undefined) gracefully', () => {
        expect(wrapError('plain string').message).toBe('plain string');
        expect(wrapError(undefined).errorCode).toBe('internal.unhandled');
    });
});

describe('web-ai wrapError CDP diagnostics', () => {
    let lockPath;

    beforeEach(() => {
        const { homeDir, cleanup } = createTempBrowserEnv('agbrowse-cdp-');
        lockPath = join(homeDir, 'profile.lock');
        vi.stubEnv('BROWSER_AGENT_HOME', homeDir);
        vi.stubEnv('CDP_PORT', '9333');
        return () => {
            vi.unstubAllEnvs();
            cleanup();
        };
    });

    it('advises waiting when a fetch fails with a live profile owner', () => {
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'private' }));
        const cause = new TypeError('fetch failed');
        const wrapped = wrapError(cause);
        expect(wrapped.cause).toBe(cause);
        expect(wrapped.toJSON()).toMatchObject({
            errorCode: 'cdp.unreachable',
            stage: 'connect',
            mutationAllowed: false,
            retryHint: 'wait-or-retry-later',
        });
        expect(wrapped.evidence).toEqual({
            port: 9333,
            reason: 'fetch failed',
            profileLock: { path: lockPath, pid: process.pid, alive: true, stale: false },
        });
    });

    it('finds a refused connection in the cause chain and reports a dead lock owner', () => {
        const pid = 2147483647;
        writeFileSync(lockPath, JSON.stringify({ pid }));
        const cause = new Error('probe failed', { cause: { code: 'ECONNREFUSED' } });
        const wrapped = wrapError(new Error('connection failed', { cause }));
        expect(wrapped).toMatchObject({
            errorCode: 'cdp.unreachable',
            stage: 'connect',
            mutationAllowed: false,
            retryHint: 'restart-chrome',
            evidence: {
                port: 9333,
                reason: 'ECONNREFUSED',
                profileLock: { path: lockPath, pid, alive: false, stale: true },
            },
        });
    });

    it.each([
        ['connect ECONNREFUSED 127.0.0.1:9222', 'ECONNREFUSED'],
        ['browser.newBrowserCDPSession: Target page, context or browser has been closed', 'browser-closed'],
        ['Browser has been closed', 'browser-closed'],
        ['Protocol error: Target closed', 'browser-closed'],
        ['Browser has been disconnected', 'browser-closed'],
        ['Protocol error: Session closed.', 'browser-closed'],
    ])('reports %s on the default port without inferring a stale lock', (message, reason) => {
        vi.stubEnv('CDP_PORT', undefined);
        expect(wrapError(new Error(message))).toMatchObject({
            errorCode: 'cdp.unreachable',
            stage: 'connect',
            mutationAllowed: false,
            retryHint: 'restart-chrome',
            evidence: {
                port: 9222,
                reason,
                profileLock: { path: lockPath, pid: null, alive: null, stale: null },
            },
        });
    });

    it.each(['{', '{"pid":-1}', '{"pid":4294967296}'])('tolerates invalid profile.lock data (%s)', data => {
        writeFileSync(lockPath, data);
        expect(wrapError(new TypeError('fetch failed'))).toMatchObject({
            retryHint: 'restart-chrome',
            evidence: { profileLock: { pid: null, alive: null, stale: null } },
        });
    });

    it('keeps isPageDeathError working across wrapError cause chains', () => {
        expect(isPageDeathError(wrapError(new Error('Target closed')))).toBe(true);
        expect(isPageDeathError(wrapError(new Error('Target page, context or browser has been closed')))).toBe(true);
        expect(isPageDeathError(wrapError(new Error('connect ECONNREFUSED 127.0.0.1:9222')))).toBe(false);
    });

    it('does not misclassify DNS, TLS, prose fetch, or remote ECONNREFUSED as cdp.unreachable', () => {
        const dnsErr = new TypeError('fetch failed', {
            cause: Object.assign(new Error('getaddrinfo ENOTFOUND chatgpt.com'), { code: 'ENOTFOUND', hostname: 'chatgpt.com' }),
        });
        expect(wrapError(dnsErr).errorCode).toBe('internal.unhandled');

        const tlsErr = new TypeError('fetch failed', {
            cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
        });
        expect(wrapError(tlsErr).errorCode).toBe('internal.unhandled');

        expect(wrapError(new Error('artifact download fetch failed: HTTP 502')).errorCode).toBe('internal.unhandled');
        expect(wrapError(new Error('connect ECONNREFUSED 203.0.113.10:443')).errorCode).toBe('internal.unhandled');

        const remoteCause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', address: '203.0.113.10', port: 443 });
        expect(wrapError(new TypeError('fetch failed', { cause: remoteCause })).errorCode).toBe('internal.unhandled');
    });

    it('classifies AggregateError loopback ECONNREFUSED and respects explicit port + invalid CDP_PORT fallback', () => {
        const agg = new AggregateError([
            Object.assign(new Error('connect ECONNREFUSED ::1:9333'), { code: 'ECONNREFUSED', address: '::1', port: 9333 }),
            Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9333'), { code: 'ECONNREFUSED', address: '127.0.0.1', port: 9333 }),
        ], '');
        const wrapped = wrapError(new TypeError('fetch failed', { cause: agg }), { vendor: 'chatgpt', stage: 'poll' }, { port: 9444 });
        expect(wrapped).toMatchObject({
            errorCode: 'cdp.unreachable',
            stage: 'connect',
            vendor: 'chatgpt',
            evidence: { port: 9444, reason: 'ECONNREFUSED' },
        });

        vi.stubEnv('CDP_PORT', 'not-a-port');
        expect(wrapError(new TypeError('fetch failed')).evidence).toMatchObject({ port: 9222 });
    });

    it('preserves explicit error codes and terminates on unrelated cyclic causes', () => {
        const err = new Error('provider timed out');
        err.cause = err;
        expect(wrapError(err)).toMatchObject({ errorCode: 'internal.unhandled', evidence: null });
        const typed = { errorCode: 'provider.poll-timeout', message: 'Target closed' };
        expect(wrapError(typed).errorCode).toBe(typed.errorCode);
    });
});

describe('web-ai providerError + contextError factories', () => {
    it('providerError stamps the vendor field', () => {
        const err = providerError('gemini', {
            errorCode: 'provider.attachment-preflight',
            stage: 'attachment-preflight',
            retryHint: 'inline-only-or-file',
            message: 'gemini upload requested without a file',
        });
        expect(err.vendor).toBe('gemini');
        expect(err.errorCode).toBe('provider.attachment-preflight');
    });

    it('contextError leaves vendor unset by design', () => {
        const err = contextError({
            errorCode: 'context.over-budget',
            stage: 'context-preflight',
            retryHint: 'reduce-files',
            message: 'over budget',
        });
        expect(err.vendor).toBeUndefined();
    });
});

describe('web-ai toErrorJson', () => {
    it('serializes a WebAiError-like object whose own toJSON is bypassed', () => {
        const json = toErrorJson({
            name: 'WebAiError',
            errorCode: 'grok.context-pack-not-allowed',
            stage: 'grok-context-pack-not-allowed',
            message: 'override required',
            retryHint: 'inline-only-or-allow-flag',
            vendor: 'grok',
            mutationAllowed: false,
        });
        expect(json.errorCode).toBe('grok.context-pack-not-allowed');
        expect(json.vendor).toBe('grok');
    });
});
