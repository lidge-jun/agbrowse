// @ts-check
// Typed error taxonomy for agbrowse web-ai.
//
// Phase 2 PR1 — class shape, helpers, and JSON serializer only. PR2 converts
// every `throw new Error(` call site in `web-ai/**` to `WebAiError`.
//
// Catalog (devlog/_fin/mvp/01_foundation/03_phase2_errors.md is the source of truth):
//
//   cdp.unreachable                 connect              start-or-check-port|wait-or-retry-later|restart-chrome
//   cdp.target-mismatch             connect|poll|target-resolution
//                                                        tab-switch|poll-session
//   session.target-ambiguous        target-resolution    pass-session
//   provider.composer-not-visible   composer-prereq      re-snapshot
//   provider.interstitial           provider-interstitial wait-and-retry|login|navigate
//   provider.model-mismatch         provider-select-mode model-fallback
//   provider.attachment-preflight   attachment-preflight inline-only-or-file
//   provider.attachment-evidence-missing
//                                   attachment-verify    re-upload
//   provider.commit-not-verified    commit-verify        re-snapshot
//   provider.poll-timeout           poll                 poll-or-resume
//   provider.runtime-disabled       provider-runtime-gate enable-or-skip
//   capability.unsupported          capability-preflight feature-fallback
//   context.over-budget             context-preflight    reduce-files
//   context.symlink-rejected        context-preflight    path-list
//   context.transform-invalid       context-transform    use-supported-transform
//   context.transform-failed        context-transform    install-compatible-repomix
//   grok.context-pack-not-allowed   grok-context-pack-not-allowed
//                                                        inline-only-or-allow-flag
//   internal.unhandled              internal             report

import { homedir } from 'node:os';
import { join } from 'node:path';
import { isPidAlive, readProfileLock } from '../skills/browser/profile-lock.mjs';

/**
 * @typedef {{
 *   message?: string,
 *   errorCode?: string,
 *   stage?: string,
 *   retryHint?: string,
 *   vendor?: string,
 *   mutationAllowed?: boolean,
 *   selectorsTried?: string[],
 *   evidence?: unknown,
 *   traceId?: string,
 *   ruleId?: string,
 *   cause?: unknown,
 * }} WebAiErrorInit
 */

/** @type {Array<keyof (WebAiError & { name: string })>} */
const TO_JSON_KEYS = /** @type {any} */ ([
    'name',
    'errorCode',
    'stage',
    'message',
    'retryHint',
    'vendor',
    'mutationAllowed',
    'selectorsTried',
    'evidence',
    'traceId',
    'ruleId',
]);

export class WebAiError extends Error {
    /** @param {WebAiErrorInit} [init] */
    constructor(init = {}) {
        super(init.message || init.errorCode || 'web-ai error');
        /** @type {string} */
        this.name = 'WebAiError';
        /** @type {string} */
        this.errorCode = init.errorCode || 'internal.unhandled';
        /** @type {string} */
        this.stage = init.stage || 'internal';
        /** @type {string} */
        this.retryHint = init.retryHint || 'report';
        /** @type {string|undefined} */
        this.vendor = init.vendor;
        /** @type {boolean} */
        this.mutationAllowed = init.mutationAllowed === true;
        /** @type {string[]} */
        this.selectorsTried = Array.isArray(init.selectorsTried) ? init.selectorsTried : [];
        /** @type {unknown} */
        this.evidence = init.evidence ?? null;
        /** @type {string|undefined} */
        this.traceId = init.traceId;
        /** @type {string|undefined} */
        this.ruleId = init.ruleId;
        if (init.cause) this.cause = init.cause;
    }

    toJSON() {
        return toErrorJson(this);
    }
}

const NON_CDP_CODES = /^(ENOTFOUND|EAI_AGAIN|EAI_NONAME|ERR_INVALID_URL|ERR_TLS_|CERT_|UNABLE_TO_VERIFY|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT)/i;

/** @param {unknown} host */
function isLoopbackHost(host) {
    if (typeof host !== 'string' || !host.trim()) return true;
    const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === '::1' || h === 'localhost' || h === '::ffff:127.0.0.1';
}

/** @param {unknown} value */
function resolveCdpPort(value) {
    const raw = value !== undefined && value !== null && value !== '' ? value : process.env.CDP_PORT;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 9222;
}

/** @param {unknown} err */
function cdpFailureReason(err) {
    const queue = [err];
    const seen = new Set();
    /** @type {string|null} */
    let reason = null;
    while (queue.length > 0) {
        const cur = queue.shift();
        if (cur == null || seen.has(cur)) continue;
        seen.add(cur);
        const rec = /** @type {{ message?: string, code?: string, address?: string, hostname?: string, cause?: unknown, errors?: unknown[] }} */ (cur);
        const text = typeof cur === 'string' ? cur : (typeof rec.message === 'string' ? rec.message : '');
        const code = typeof rec.code === 'string' ? rec.code : '';
        if (NON_CDP_CODES.test(code) || /\b(ENOTFOUND|EAI_AGAIN|CERT_[A-Z_]+|ERR_TLS_[A-Z_]+)\b/i.test(text)) {
            return null;
        }
        if (!isLoopbackHost(rec.address) || !isLoopbackHost(rec.hostname)) return null;
        const refusedHost = text.match(/\bECONNREFUSED\s+(\[[^\]]+\]|[^\s:]+):\d+/i)?.[1];
        if (refusedHost && !isLoopbackHost(refusedHost)) return null;
        if (code === 'ECONNREFUSED' || /\bECONNREFUSED\b/i.test(text)) {
            reason = 'ECONNREFUSED';
        } else if (!reason && /^fetch failed$/i.test(text.trim())) {
            reason = 'fetch failed';
        } else if (!reason && /\b(browser has been (closed|disconnected)|target closed|session closed)\b/i.test(text)) {
            reason = 'browser-closed';
        }
        if (rec.cause != null) queue.push(rec.cause);
        if (Array.isArray(rec.errors)) queue.push(...rec.errors);
    }
    return reason;
}

// Read the current profile only on a connection failure. An unreadable lock
// gives us no evidence about its owner's liveness.
function profileLockEvidence() {
    const home = process.env.BROWSER_AGENT_HOME || join(homedir(), '.browser-agent');
    const lock = readProfileLock(home);
    const pid = lock && Number.isInteger(lock.pid) && lock.pid > 0 && lock.pid <= 0x7fffffff ? lock.pid : null;
    const alive = pid === null ? null : isPidAlive(pid);
    return { path: join(home, 'profile.lock'), pid, alive, stale: alive === null ? null : !alive };
}

/**
 * @param {unknown} err
 * @param {WebAiErrorInit} [fallback]
 * @param {{ port?: unknown }} [options]
 * @returns {WebAiError}
 */
export function wrapError(err, fallback = {}, options = {}) {
    if (err instanceof WebAiError) return err;
    if (err && typeof err === 'object' && typeof /** @type {{ errorCode?: unknown }} */ (err).errorCode === 'string') {
        const e = /** @type {{ message?: string, errorCode?: string, stage?: string, retryHint?: string, vendor?: string, mutationAllowed?: boolean, selectorsTried?: string[], evidence?: unknown, traceId?: string, ruleId?: string }} */ (err);
        return new WebAiError({
            errorCode: e.errorCode,
            stage: e.stage,
            retryHint: e.retryHint,
            vendor: e.vendor,
            mutationAllowed: e.mutationAllowed,
            selectorsTried: e.selectorsTried,
            evidence: e.evidence,
            traceId: e.traceId,
            ruleId: e.ruleId,
            message: e.message,
            ...fallback,
            cause: err,
        });
    }
    const reason = cdpFailureReason(err);
    if (reason) {
        const port = resolveCdpPort(options?.port);
        const profileLock = profileLockEvidence();
        const hint = profileLock.alive
            ? `Wait or check the process holding profile.lock (PID ${profileLock.pid}).`
            : 'Run "agbrowse start --headed" and retry.';
        return new WebAiError({
            ...fallback,
            errorCode: 'cdp.unreachable',
            stage: 'connect',
            retryHint: profileLock.alive ? 'wait-or-retry-later' : 'restart-chrome',
            message: `Chrome DevTools on port ${port} is unavailable (${reason}). ${hint}`,
            evidence: { port, reason, profileLock },
            mutationAllowed: false,
            cause: err,
        });
    }
    const e = /** @type {{ message?: string }} */ (err);
    return new WebAiError({
        errorCode: 'internal.unhandled',
        stage: 'internal',
        retryHint: 'report',
        message: e?.message || String(err),
        ...fallback,
        cause: err,
    });
}

/**
 * @param {string|undefined} vendor
 * @param {WebAiErrorInit} [init]
 * @returns {WebAiError}
 */
export function providerError(vendor, init = {}) {
    return new WebAiError({ ...init, vendor });
}

/**
 * @param {WebAiErrorInit} [init]
 * @returns {WebAiError}
 */
export function contextError(init = {}) {
    return new WebAiError(init);
}

/**
 * @param {WebAiError | (Error & Record<string, unknown>) | null | undefined} err
 * @returns {Record<string, unknown>}
 */
export function toErrorJson(err) {
    /** @type {Record<string, unknown>} */
    const out = {};
    const errRecord = /** @type {Record<string, unknown>} */ (err || {});
    for (const key of TO_JSON_KEYS) {
        if (err && errRecord[key] !== undefined) out[key] = errRecord[key];
    }
    if (!out.name) out.name = 'WebAiError';
    return out;
}
