import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ORIGINAL_HOME = process.env.BROWSER_AGENT_HOME;
let tmpHome;

beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'agbrowse-provider-session-'));
    process.env.BROWSER_AGENT_HOME = tmpHome;
});

afterEach(() => {
    if (ORIGINAL_HOME === undefined) delete process.env.BROWSER_AGENT_HOME;
    else process.env.BROWSER_AGENT_HOME = ORIGINAL_HOME;
    rmSync(tmpHome, { recursive: true, force: true });
});

describe('web-ai resolveDeadlineAt', () => {
    it('uses explicit deadline when provided', async () => {
        const { resolveDeadlineAt } = await import('../../web-ai/session.mjs');
        const iso = '2026-12-31T00:00:00.000Z';
        expect(resolveDeadlineAt({ deadline: iso }, 'chatgpt')).toBe(iso);
    });

    it('derives from --timeout when deadline missing', async () => {
        const { resolveDeadlineAt } = await import('../../web-ai/session.mjs');
        const before = Date.now();
        const out = resolveDeadlineAt({ timeout: 60 }, 'chatgpt');
        const computed = Date.parse(out);
        expect(computed - before).toBeGreaterThanOrEqual(58_000);
        expect(computed - before).toBeLessThanOrEqual(62_000);
    });

    it('falls back to vendor default (chatgpt 1200, gemini 1200, grok 600)', async () => {
        const { resolveDeadlineAt } = await import('../../web-ai/session.mjs');
        const before = Date.now();
        const cg = Date.parse(resolveDeadlineAt({}, 'chatgpt')) - before;
        const gm = Date.parse(resolveDeadlineAt({}, 'gemini')) - before;
        const gk = Date.parse(resolveDeadlineAt({}, 'grok')) - before;
        expect(cg).toBeGreaterThanOrEqual(1199_000);
        expect(cg).toBeLessThanOrEqual(1201_000);
        expect(gm).toBeGreaterThanOrEqual(1199_000);
        expect(gm).toBeLessThanOrEqual(1201_000);
        expect(gk).toBeGreaterThanOrEqual(599_000);
        expect(gk).toBeLessThanOrEqual(601_000);
    });
});

describe('web-ai summarizeEnvelope', () => {
    it('captures model + attachmentPolicy + filePath + contextPack stats', async () => {
        const { summarizeEnvelope } = await import('../../web-ai/session.mjs');
        const summary = summarizeEnvelope(
            { model: 'pro', attachmentPolicy: 'upload', filePath: '/tmp/x.txt' },
            { files: [{}, {}], transport: 'upload' },
        );
        expect(summary).toEqual({
            model: 'pro',
            attachmentPolicy: 'upload',
            filePath: '/tmp/x.txt',
            fileCount: 2,
            contextTransport: 'upload',
        });
    });

    it('persists a require-all file artifact policy so later polls inherit it', async () => {
        const { summarizeEnvelope } = await import('../../web-ai/session.mjs');
        expect(summarizeEnvelope({ fileArtifactPolicy: 'require-all' }).fileArtifactPolicy).toBe('require-all');
        // The default is not stored: absence means best-effort.
        expect(summarizeEnvelope({ fileArtifactPolicy: 'best-effort' }).fileArtifactPolicy).toBeUndefined();
    });
});

describe('web-ai file artifact policy inheritance', () => {
    it('does not let a poll without the flag relax a stored requirement', async () => {
        const { resolveFileArtifactPolicy } = await import('../../web-ai/session.mjs');
        const strictSession = { envelopeSummary: { fileArtifactPolicy: 'require-all' } };

        // poll/watch/resume never repeat the flag, so an input-only reading
        // would silently downgrade the session the send established.
        expect(resolveFileArtifactPolicy({}, strictSession)).toBe('require-all');
        expect(resolveFileArtifactPolicy({ fileArtifactPolicy: 'best-effort' }, strictSession)).toBe('require-all');
        // Raising it for one call is still allowed.
        expect(resolveFileArtifactPolicy({ fileArtifactPolicy: 'require-all' }, null)).toBe('require-all');
        // And the default stays best-effort when nobody asked.
        expect(resolveFileArtifactPolicy({}, null)).toBe('best-effort');
        expect(resolveFileArtifactPolicy({}, { envelopeSummary: {} })).toBe('best-effort');
    });
});

describe('web-ai durable conversation URL persistence', () => {
    it('omits a non-durable initial ChatGPT URL while preserving originalUrl', async () => {
        const { createSession } = await import('../../web-ai/session.mjs');
        const session = createSession(
            { vendor: 'chatgpt', prompt: 'x' },
            { originalUrl: 'https://chatgpt.com/', conversationUrl: 'https://chatgpt.com/c/WEB:req-1' },
        );

        expect(session.originalUrl).toBe('https://chatgpt.com/');
        expect(session.conversationUrl).toBeNull();
    });

    it('preserves the last durable ChatGPT URL and applies sibling fields on rejected update', async () => {
        const { createSession, updateSession } = await import('../../web-ai/session.mjs');
        const durableUrl = 'https://chatgpt.com/c/abc-123';
        const session = createSession({ vendor: 'chatgpt', prompt: 'x' }, { conversationUrl: durableUrl });
        const updated = updateSession(session.sessionId, {
            conversationUrl: 'https://chatgpt.com/',
            status: 'polling',
            answer: 'partial',
        });

        expect(updated.conversationUrl).toBe(durableUrl);
        expect(updated.status).toBe('polling');
        expect(updated.answer).toBe('partial');
    });

    it('accepts a later durable ChatGPT URL after an initial root URL', async () => {
        const { createSession, updateSession } = await import('../../web-ai/session.mjs');
        const session = createSession(
            { vendor: 'chatgpt', prompt: 'x' },
            { originalUrl: 'https://chatgpt.com/' },
        );
        const updated = updateSession(session.sessionId, { conversationUrl: 'https://chatgpt.com/c/later-123' });

        expect(updated.conversationUrl).toBe('https://chatgpt.com/c/later-123');
    });

    it('passes a Gemini conversation URL update through ungated', async () => {
        const { createSession, updateSession } = await import('../../web-ai/session.mjs');
        const session = createSession(
            { vendor: 'gemini', prompt: 'x' },
            { conversationUrl: 'https://gemini.google.com/app/initial' },
        );
        const updated = updateSession(session.sessionId, { conversationUrl: 'https://gemini.google.com/app/next' });

        expect(updated.conversationUrl).toBe('https://gemini.google.com/app/next');
    });
});

describe('web-ai session timeout monotonicity', () => {
    it('does not downgrade completed sessions when a later poll times out', async () => {
        const { createSession, markSessionTimeout, updateSession, getSession } = await import('../../web-ai/session.mjs');
        const session = createSession({ vendor: 'chatgpt', prompt: 'x', attachmentPolicy: 'inline-only' });
        updateSession(session.sessionId, {
            status: 'complete',
            answer: 'done',
            completedAt: '2026-06-21T00:00:00.000Z',
            warnings: ['kept'],
        });

        const updated = markSessionTimeout(session.sessionId, {
            lastError: { errorCode: 'provider.poll-timeout', message: 'late timeout' },
        });

        expect(updated.status).toBe('complete');
        expect(updated.answer).toBe('done');
        expect(updated.warnings).toEqual(['kept', 'timeout-after-complete-ignored']);
        expect(getSession(session.sessionId).status).toBe('complete');
    });

    it('marks incomplete sessions as timeout with merged warning and lastError', async () => {
        const { createSession, markSessionTimeout } = await import('../../web-ai/session.mjs');
        const session = createSession({ vendor: 'chatgpt', prompt: 'x', attachmentPolicy: 'inline-only' });

        const updated = markSessionTimeout(session.sessionId, {
            warning: 'poll-timeout',
            lastError: { errorCode: 'provider.poll-timeout', message: 'timeout' },
        });

        expect(updated.status).toBe('timeout');
        expect(updated.warnings).toEqual(['poll-timeout']);
        expect(updated.lastError).toMatchObject({ errorCode: 'provider.poll-timeout' });
    });
});

describe('web-ai provider timeout envelope', () => {
    it('ChatGPT poll timeout remains recoverable and keeps session evidence', async () => {
        const { createSession } = await import('../../web-ai/session.mjs');
        const { pollWebAi } = await import('../../web-ai/chatgpt.mjs');
        const session = createSession(
            { vendor: 'chatgpt', prompt: 'slow', attachmentPolicy: 'inline-only' },
            {
                targetId: 'target-1',
                conversationUrl: 'https://chatgpt.com/c/slow',
                deadlineAt: '2026-06-21T01:00:00.000Z',
                envelopeSummary: { assistantCount: 0 },
            },
        );

        const result = await pollWebAi({
            getPage: async () => createTimeoutChatGptPage(),
            getTargetId: async () => 'target-1',
        }, {
            vendor: 'chatgpt',
            session: session.sessionId,
            timeout: 1,
        });

        expect(result).toMatchObject({
            ok: false,
            vendor: 'chatgpt',
            status: 'timeout',
            sessionId: session.sessionId,
            recoverable: true,
            retryHint: 'poll-or-resume',
            deadlineAt: '2026-06-21T01:00:00.000Z',
            conversationUrl: 'https://chatgpt.com/c/slow',
        });
    });

    it('ChatGPT timeout recovery defers completion while stop button is visible', async () => {
        const { createSession, getSession } = await import('../../web-ai/session.mjs');
        const { pollWebAi } = await import('../../web-ai/chatgpt.mjs');
        const session = createSession(
            { vendor: 'chatgpt', prompt: 'slow', attachmentPolicy: 'inline-only' },
            {
                targetId: 'target-streaming',
                conversationUrl: 'https://chatgpt.com/c/streaming',
                deadlineAt: new Date(Date.now() + 60_000).toISOString(),
                envelopeSummary: { assistantCount: 0 },
            },
        );

        const result = await pollWebAi({
            getPage: async () => createStreamingRecoveryChatGptPage('partial but not final yet'),
            getTargetId: async () => 'target-streaming',
        }, {
            vendor: 'chatgpt',
            session: session.sessionId,
            timeout: 1,
            skipFinalize: true,
        });

        expect(result).toMatchObject({
            ok: true,
            vendor: 'chatgpt',
            status: 'polling',
            sessionId: session.sessionId,
            answerText: 'partial but not final yet',
            warnings: ['recovery-deferred-streaming'],
            recoverable: true,
            retryHint: 'watch-or-poll',
        });
        expect(getSession(session.sessionId).status).toBe('polling');
    });

    it('ChatGPT copy-markdown timeout fallback defers completion if stop button becomes visible', async () => {
        const { createSession, getSession } = await import('../../web-ai/session.mjs');
        const { pollWebAi } = await import('../../web-ai/chatgpt.mjs');
        const session = createSession(
            { vendor: 'chatgpt', prompt: 'slow', attachmentPolicy: 'inline-only' },
            {
                targetId: 'target-copy-streaming',
                conversationUrl: 'https://chatgpt.com/c/copy-streaming',
                deadlineAt: new Date(Date.now() + 60_000).toISOString(),
                envelopeSummary: { assistantCount: 0 },
            },
        );

        const result = await pollWebAi({
            getPage: async () => createCopyMarkdownDeferredChatGptPage('stable text before stop returns'),
            getTargetId: async () => 'target-copy-streaming',
        }, {
            vendor: 'chatgpt',
            session: session.sessionId,
            timeout: 1,
            allowCopyMarkdownFallback: true,
            skipFinalize: true,
        });

        expect(result).toMatchObject({
            ok: true,
            vendor: 'chatgpt',
            status: 'polling',
            sessionId: session.sessionId,
            answerText: 'stable text before stop returns',
            warnings: ['copy-markdown-deferred-streaming'],
            recoverable: true,
            retryHint: 'watch-or-poll',
        });
        expect(getSession(session.sessionId).status).toBe('polling');
    });
});

describe('web-ai provider integration (source-string contracts)', () => {
    const root = process.cwd();
    const chatgptSrc = readFileSync(join(root, 'web-ai/chatgpt.mjs'), 'utf8');
    const geminiSrc = readFileSync(join(root, 'web-ai/gemini-live.mjs'), 'utf8');
    const grokSrc = readFileSync(join(root, 'web-ai/grok-live.mjs'), 'utf8');
    const finalizerSrc = readFileSync(join(root, 'web-ai/tab-finalizer.mjs'), 'utf8');

    it('all three providers create a session on send and return sessionId', () => {
        for (const src of [chatgptSrc, geminiSrc, grokSrc]) {
            // Phase 9.1: targetId may be extracted to a variable before createSession
            expect(src).toMatch(/createSession\(envelope, \{[\s\S]*?(targetId|targetId,)[\s\S]*?conversationUrl:[\s\S]*?deadlineAt: resolveDeadlineAt/);
            expect(src).toMatch(/sessionId: session\.sessionId/);
        }
    });

    it('all three providers resolve session on poll via input.session > findActiveSession', () => {
        for (const src of [chatgptSrc, geminiSrc, grokSrc]) {
            // ONE regex spanning both branches of the ternary, so it pins the
            // ORDER and not merely the presence of each half. Split assertions
            // also accepted the reverse — `findActiveSession(...) || (input.session
            // ? read : null)` — which is a different lookup wearing the same parts.
            //
            // Either read form is fine. Gemini and Grok read asynchronously
            // because the blocking one waits under a lock that stops the event
            // loop, which put their poll deadline outside its own bound.
            expect(src).toMatch(
                /input\.session\s*\n?\s*\?\s*(?:await\s+readSessionAsync\(input\.session\)|getSession\(input\.session\))[\s\S]{0,400}?:\s*(?:\/\/[^\n]*\n\s*)*(?:await\s+)?findActiveSession(?:Async)?\(\{[\s\S]{0,200}?vendor[\s\S]{0,200}?targetId[\s\S]{0,200}?conversationUrl/,
            );
            expect(src).toMatch(/session && sessionToBaseline\(session\)/);
        }
    });

    /**
     * Gemini and Grok specifically must NOT go back to the blocking reads.
     * Both take the session-store lock, whose wait stops the event loop, which
     * is what put their poll deadline outside its own bound: a held lock
     * turned a 50ms budget into a 6.4s return. The shared precedence contract
     * above permits either form — deliberately, since ChatGPT still uses the
     * synchronous one — so it cannot catch that regression on its own.
     */
    it('gemini and grok resolve the poll session without blocking the event loop', () => {
        for (const [vendor, src] of [['gemini', geminiSrc], ['grok', grokSrc]]) {
            const pollBody = src.slice(src.indexOf(`async function run${vendor === 'gemini' ? 'Gemini' : 'Grok'}PollWebAi`));
            expect(pollBody).toMatch(/await\s+readSessionAsync\(input\.session\)/);
            expect(pollBody).toMatch(/await\s+findActiveSessionAsync\(/);
            // Neither blocking form may reappear on the poll path.
            expect(pollBody).not.toMatch(/\bgetSession\(/);
            expect(pollBody).not.toMatch(/\bfindActiveSession\(/);
        }
    });

    it('all three providers finalize completion and markSessionTimeout on timeout', () => {
        for (const src of [chatgptSrc, geminiSrc, grokSrc]) {
            expect(src).toMatch(/finalizeProviderTab\(deps, \{[\s\S]*?session[\s\S]*?answerText/);
            // The awaited form is the contract now: the sync call took the
            // blocking store lock inside the poll deadline.
            expect(src).toMatch(/await\s+markSessionTimeoutAsync\(session\.sessionId/);
            expect(src).not.toMatch(/[^cn]\bmarkSessionTimeout\(session\.sessionId/);
            expect(src).toContain("retryHint: 'poll-or-resume'");
            expect(src).toContain('recoverable: true');
        }
        expect(finalizerSrc).toMatch(/updateSessionAsync\(session\.sessionId, \{[\s\S]*?status: 'complete'/);
        expect(finalizerSrc).toMatch(/completedAt: new Date\(\)\.toISOString\(\)/);
    });

    it('queryWebAi forwards sent.sessionId into pollWebAi to keep one session record', () => {
        for (const src of [chatgptSrc, geminiSrc, grokSrc]) {
            expect(src).toMatch(/session: sent\.sessionId/);
            expect(src).toMatch(/sessionId: result\.sessionId \|\| sent\.sessionId/);
        }
    });
});

describe('createTab with startup blank reuse', () => {
    beforeEach(() => {
        // The tab manager captures BROWSER_AGENT_HOME and caches connections at import.
        vi.resetModules();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.doUnmock('playwright-core');
        vi.resetModules();
    });

    it.each([
        ['the sole startup blank', ['about:blank'], 'tab-0'],
        ['a non-blank page', ['https://example.com/'], 'new'],
        ['a blank alongside another session', ['about:blank', 'https://example.com/'], 'new'],
        ['two blank pages', ['about:blank', 'about:blank'], 'new'],
    ])('selects the right target for %s without activating it', async (_label, urls, expectedId) => {
        const vendorUrl = 'https://chatgpt.com';
        const targets = urls.map((url, i) => ({ id: `tab-${i}`, type: 'page', url }));
        const goto = vi.fn();
        const context = {
            pages: () => targets.map(tab => ({
                id: tab.id,
                context: () => context,
                url: () => tab.url,
                title: async () => 'Tab',
                goto: async url => { goto(tab.id, url); tab.url = url; },
            })),
            newCDPSession: async page => ({
                send: async (method, params) => {
                    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: page.id } };
                    if (method === 'Target.createTarget') {
                        expect(params).toMatchObject({ url: vendorUrl, background: true });
                        targets.push({ id: 'new', type: 'page', url: params.url });
                        return { targetId: 'new' };
                    }
                    throw new Error(`Unexpected CDP command: ${method}`);
                },
                detach: async () => {},
            }),
        };
        const browser = { contexts: () => [context], on: vi.fn(), isConnected: () => true };
        vi.doMock('playwright-core', () => ({ chromium: { connectOverCDP: async () => browser } }));
        vi.stubGlobal('fetch', async () => Response.json(targets));
        const { createTab } = await import('../../skills/browser/tab-manager.mjs');

        const result = await createTab(9333, vendorUrl, { activate: false, reuseBlank: true });
        expect(result).toMatchObject({ targetId: expectedId, url: vendorUrl, activated: false });
        if (expectedId === 'new') {
            expect(goto).not.toHaveBeenCalled();
            expect(targets.slice(0, -1).map(tab => tab.url)).toEqual(urls);
        } else {
            expect(result.reusedBlank).toBe(true);
            expect(goto).toHaveBeenCalledWith(expectedId, vendorUrl);
            expect(targets).toHaveLength(1);
        }
    });
});

describe('web-ai cli session flags', () => {
    const cliSrc = readFileSync(join(process.cwd(), 'web-ai/cli.mjs'), 'utf8');
    it('declares --session, --deadline, --navigate options', () => {
        expect(cliSrc).toMatch(/session: \{ type: 'string' \}/);
        expect(cliSrc).toMatch(/deadline: \{ type: 'string' \}/);
        expect(cliSrc).toMatch(/navigate: \{ type: 'boolean', default: false \}/);
    });

    it('passes them into the input object as session/deadline/navigate', () => {
        expect(cliSrc).toMatch(/session: values\.session/);
        expect(cliSrc).toMatch(/deadline: values\.deadline/);
        expect(cliSrc).toMatch(/navigate: values\.navigate === true/);
    });

    it('binds send/query --session to the saved session tab instead of creating a new provider tab', () => {
        expect(cliSrc).toMatch(/async function runBoundSendOrQuery\(command, deps, input\)/);
        expect(cliSrc).toMatch(/withSessionCommandLock\(input\.session/);
        expect(cliSrc).toMatch(/withSessionPage\(deps, input\.session/);
        expect(cliSrc).toMatch(/url: undefined/);
        expect(cliSrc).toMatch(/newTab: false/);
        expect(cliSrc).toMatch(/reuseTab: true/);
        expect(cliSrc).toMatch(/const boundSendOrQuery = await runBoundSendOrQuery\(command, deps, input\)/);
    });

    it('session-bound poll retries recoverable tab crashes through tab recovery', () => {
        const recoverySrc = readFileSync(join(process.cwd(), 'web-ai/tab-recovery.mjs'), 'utf8');
        expect(cliSrc).toContain('isRecoverableTabCrash');
        expect(cliSrc).toContain('target closed during session-bound web-ai command');
        expect(recoverySrc).toContain("session.conversationUrl || session.originalUrl || 'about:blank'");
        expect(recoverySrc).toContain('(needsRecovery || forceRecover) && recoveryTargetUrl');
        expect(recoverySrc).toContain('Fall through to a fresh tab recovery');
    });

    it('keeps live post-submit conversation URLs instead of navigating back to provider root', () => {
        const recoverySrc = readFileSync(join(process.cwd(), 'web-ai/tab-recovery.mjs'), 'utf8');
        expect(recoverySrc).toContain('shouldPreferCurrentProviderUrl');
        expect(recoverySrc).toContain("savedPath === '/' && currentPath !== '/'");
        expect(recoverySrc).toContain('do not');
        expect(recoverySrc).toContain('navigate it back to the stale root');
    });

    it('wraps session-bound and provider web-ai mutations in active command ownership', () => {
        expect(cliSrc).toContain("withActiveCommand } from './active-command-store.mjs'");
        expect(cliSrc).toMatch(/async function withWebAiActiveCommand\(command, deps, input, fn\)/);
        expect(cliSrc).toMatch(/command: `web-ai \$\{command\}`/);
        expect(cliSrc).toMatch(/owner: 'cli'/);
        expect(cliSrc).toMatch(/await deps\.prepareProviderPage\?\.\(\)/);
        expect(cliSrc).toMatch(/return withWebAiActiveCommand\(command, sessionDeps, sessionInput/);
        expect(cliSrc).toMatch(/case 'send': return withWebAiActiveCommand/);
        expect(cliSrc).toMatch(/case 'query': return withWebAiActiveCommand/);
    });

    it('wraps MCP wait/resume in session command lock, session page recovery, and MCP active command', () => {
        const mcpSrc = readFileSync(join(process.cwd(), 'web-ai/mcp-server.mjs'), 'utf8');
        expect(mcpSrc).toContain("import { withSessionCommandLock } from './session-store.mjs'");
        // The guarded form threads the stored-deadline predicate into the
        // recovery writes; the plain form would let a binding write land after
        // the session's own deadline passed while the store lock was waited on.
        expect(mcpSrc).toContain("import { storedDeadlineStillActive, withSessionPageGuarded } from './tab-recovery.mjs'");
        expect(mcpSrc).toMatch(/if \(name === 'web_ai_wait_response' \|\| name === 'web_ai_session_resume'\) \{[\s\S]*?return runMcpSessionPoll\(name, args, deps\)/);
        expect(mcpSrc).toMatch(/async function runMcpSessionPoll\(name, args, deps\)/);
        expect(mcpSrc).toMatch(/withSessionCommandLock\(sessionId/);
        expect(mcpSrc).toMatch(/withSessionPageGuarded\(deps, sessionId/);
        expect(mcpSrc).toMatch(/stillActive: storedDeadlineStillActive\(stored\)/);
        expect(mcpSrc).toMatch(/withMcpActiveCommand\(name, provider, sessionDeps, sessionArgs/);
    });

    it('reuses inactive provider tabs before creating another ChatGPT tab', () => {
        expect(cliSrc).toContain("import { createTab, listManagedTabs, waitForPageByTargetId }");
        expect(cliSrc).toMatch(/async function findReusableProviderTab\(port, vendor, targetUrl\)/);
        expect(cliSrc).toMatch(/activeCommandTargetIds\(\{ browserProfileKey: String\(port\) \}\)/);
        expect(cliSrc).toMatch(/listSessions\(\{ active: true \}\)/);
        expect(cliSrc).toMatch(/listLeases\(\)/);
        expect(cliSrc).toMatch(/!isPinned\(tab\.targetId\)/);
        expect(cliSrc).toMatch(/isReusableByLease\(tab\.targetId, leaseByTargetId\)/);
        expect(cliSrc).toMatch(/!shouldNavigateToRequestedProviderUrl\(tab\.url, targetUrl\)/);
        expect(cliSrc).toMatch(/input\.forceNewTab !== true/);
        expect(cliSrc).toMatch(/const reusable = await findReusableProviderTab/);
        expect(cliSrc).toMatch(/pooled && !shouldNavigateToRequestedProviderUrl\(pooled\.url, vendorUrl\)/);
        expect(cliSrc).toMatch(/bindReusableProviderPage\(deps, port, pooled, vendorUrl\)/);
        expect(cliSrc).toMatch(/isProviderPageDriveable\(page, vendorUrl\)/);
        expect(cliSrc).toMatch(/prepareProviderPage: async \(\) =>/);
        expect(cliSrc).toMatch(/shouldNavigateToRequestedProviderUrl\(currentUrl, vendorUrl\)/);
        expect(cliSrc).toMatch(/page\.goto\(vendorUrl/);
        expect(cliSrc).toMatch(/if \(input\.forceNewTab !== true\) \{\s*\/\/ Phase 9\.2: try tab pool first/s);
    });

    it('repairs bound session pages that are alive but navigated to another conversation', () => {
        const recoverySrc = readFileSync(join(process.cwd(), 'web-ai/tab-recovery.mjs'), 'utf8');
        expect(recoverySrc).toMatch(/current\.conversationUrl && page\.url\(\) !== current\.conversationUrl/);
        expect(recoverySrc).toMatch(/page\.goto\(current\.conversationUrl/);
    });

    it('exports resolveSessionPage and gates doctor as a browser-required session subcommand', () => {
        const recoverySrc = readFileSync(join(process.cwd(), 'web-ai/tab-recovery.mjs'), 'utf8');
        expect(cliSrc).toContain("BROWSER_REQUIRED_SESSION_COMMANDS = new Set(['resume', 'reattach', 'doctor'])");
        expect(recoverySrc).toContain('export async function resolveSessionPage');
    });
});

function createTimeoutChatGptPage() {
    return {
        url: () => 'https://chatgpt.com/c/slow',
        evaluate: async () => [],
        waitForTimeout: async () => undefined,
        locator: () => ({
            first: () => ({
                isVisible: async () => false,
            }),
            all: async () => [],
        }),
    };
}

function createStreamingRecoveryChatGptPage(text) {
    const node = {
        innerText: text,
        textContent: text,
        contains: () => false,
    };
    return {
        url: () => 'https://chatgpt.com/c/streaming',
        evaluate: async (fn, selectors) => {
            const previous = globalThis.document;
            globalThis.document = {
                querySelectorAll: (selector) => selector === selectors[0] ? [node] : [],
            };
            try {
                return fn(selectors);
            } finally {
                if (previous === undefined) delete globalThis.document;
                else globalThis.document = previous;
            }
        },
        waitForTimeout: async (ms) => new Promise(resolve => setTimeout(resolve, Math.min(Number(ms) || 0, 10))),
        // A real locator lists its matches; the stop probe reads `all()` and
        // treats an empty list as "no stop button", not as a hidden one.
        locator: (selector) => {
            const matches = selector.includes('stop-button') || selector.includes('Stop');
            return {
                first: () => ({ isVisible: async () => matches }),
                all: async () => (matches ? [{ isVisible: async () => true }] : []),
            };
        },
    };
}

function createCopyMarkdownDeferredChatGptPage(text) {
    const node = {
        innerText: text,
        textContent: text,
        contains: () => false,
    };
    const placeholderNode = {
        innerText: 'Answer now',
        textContent: 'Answer now',
        contains: () => false,
    };
    let evaluateCount = 0;
    let stopVisible = false;
    return {
        url: () => 'https://chatgpt.com/c/copy-streaming',
        evaluate: async (fn, selectors) => {
            // The split-source reader is a separate acquisition; it must not consume
            // the first-call slot this fixture uses to stage its text sequence.
            if (String(fn).startsWith('function readAssistantSnapshotSources')) {
                return { ok: false, wrapped: [], wrapperless: [] };
            }
            evaluateCount += 1;
            const currentNode = evaluateCount === 1 ? node : placeholderNode;
            const previous = globalThis.document;
            globalThis.document = {
                querySelectorAll: (selector) => selector === selectors[0] ? [currentNode] : [],
            };
            try {
                return fn(selectors);
            } finally {
                if (previous === undefined) delete globalThis.document;
                else globalThis.document = previous;
            }
        },
        waitForTimeout: async () => {
            // Flip the stop button and let the loop budget lapse. Sleeping past
            // the whole `--timeout` used to be harmless because nothing enforced
            // it; now it races the hard deadline and, under load, the poll
            // correctly expires before reaching the copy path this test is
            // about. 800ms clears the 750ms loop budget with room to spare while
            // staying inside the 1s bound.
            stopVisible = true;
            await new Promise(resolve => setTimeout(resolve, 800));
        },
        locator: (selector) => ({
            first: () => ({
                isVisible: async () => stopVisible && (selector.includes('stop-button') || selector.includes('Stop')),
            }),
            all: async () => (stopVisible && (selector.includes('stop-button') || selector.includes('Stop'))
                ? [{ isVisible: async () => true }]
                : []),
        }),
    };
}
