import { afterEach, describe, expect, it, vi } from 'vitest';
import * as tabs from '../../skills/browser/tab-manager.mjs';
import { commandNeedsHeadedBrowser, ensureHeadedBrowserForWebAi, runWebAiCli } from '../../web-ai/cli.mjs';
import { createTempBrowserEnv } from '../helpers/temp-env.mjs';

const ORIGINAL_AUTO_START = process.env.AGBROWSE_WEB_AI_AUTO_START;

afterEach(() => {
    if (ORIGINAL_AUTO_START === undefined) delete process.env.AGBROWSE_WEB_AI_AUTO_START;
    else process.env.AGBROWSE_WEB_AI_AUTO_START = ORIGINAL_AUTO_START;
});

describe('web-ai headed browser preflight', () => {
    it('requires a browser for provider commands but not render/context commands', () => {
        expect(commandNeedsHeadedBrowser('send')).toBe(true);
        expect(commandNeedsHeadedBrowser('query')).toBe(true);
        expect(commandNeedsHeadedBrowser('poll')).toBe(true);
        expect(commandNeedsHeadedBrowser('status')).toBe(true);
        expect(commandNeedsHeadedBrowser('watch')).toBe(true);
        expect(commandNeedsHeadedBrowser('doctor')).toBe(true);
        expect(commandNeedsHeadedBrowser('sessions', ['sessions', 'resume'])).toBe(true);
        expect(commandNeedsHeadedBrowser('render')).toBe(false);
        expect(commandNeedsHeadedBrowser('context-dry-run')).toBe(false);
        expect(commandNeedsHeadedBrowser('sessions', ['sessions', 'list'])).toBe(false);
    });

    it('auto-starts headed Chrome when provider command runs without CDP', async () => {
        const calls = [];
        const result = await ensureHeadedBrowserForWebAi({
            getPort: () => 9777,
            getBrowserStatus: async () => ({ running: false, tabs: 0 }),
            ensureStarted: async (options) => calls.push(options),
            readBrowserState: () => null,
        }, 'query', ['query']);
        expect(result).toEqual({ ok: true, status: 'started', port: 9777 });
        expect(calls).toEqual([{ port: 9777, headed: true }]);
    });

    it('requests startup blank reuse without activation and reports a failed CDP probe', async () => {
        const { homeDir, cleanup } = createTempBrowserEnv('agbrowse-provider-');
        vi.stubEnv('BROWSER_AGENT_HOME', homeDir);
        vi.stubEnv('CDP_PORT', '9333');
        vi.stubEnv('AGBROWSE_REUSE_TAB', undefined);
        vi.stubGlobal('fetch', async () => Response.json([]));
        const createTab = vi.spyOn(tabs, 'createTab').mockRejectedValue(new TypeError('fetch failed'));
        const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const args = ['send', '--inline-only', '--prompt', 'test', '--json'];
            await expect(runWebAiCli(args, { getPort: () => 9333 })).rejects.toMatchObject({
                errorCode: 'cdp.unreachable',
            });
            expect(createTab).toHaveBeenCalledWith(9333, 'https://chatgpt.com', { activate: false, reuseBlank: true });
            expect(JSON.parse(stderr.mock.calls.at(-1)[0]).error).toMatchObject({
                errorCode: 'cdp.unreachable',
                stage: 'connect',
                retryHint: 'restart-chrome',
                mutationAllowed: false,
                evidence: { port: 9333, reason: 'fetch failed' },
            });
        } finally {
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
            vi.unstubAllEnvs();
            cleanup();
        }
    });

    it('fails closed when auto-start is disabled', async () => {
        process.env.AGBROWSE_WEB_AI_AUTO_START = '0';
        await expect(ensureHeadedBrowserForWebAi({
            getPort: () => 9777,
            getBrowserStatus: async () => ({ running: false, tabs: 0 }),
            ensureStarted: async () => {
                throw new Error('should not start');
            },
        }, 'send', ['send'])).rejects.toMatchObject({
            errorCode: 'cdp.unreachable',
            retryHint: 'start-headed',
        });
    });

    it('rejects existing agbrowse headless Chrome for provider commands', async () => {
        await expect(ensureHeadedBrowserForWebAi({
            getPort: () => 9777,
            getBrowserStatus: async () => ({ running: true, tabs: 1 }),
            readBrowserState: () => ({ headless: true }),
        }, 'poll', ['poll'])).rejects.toMatchObject({
            errorCode: 'cdp.headless',
            retryHint: 'restart-headed',
        });
    });
});
