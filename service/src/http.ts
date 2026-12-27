import { readDigestPreview } from './digest-preview.ts';
import { readDeviceCoverage } from './device-coverage.ts';
import { parseOsControl, readOsControls, writeOsControl } from './os-controls.ts';
import { readOnlineTime } from './online-time.ts';
import { ChildAdmin, childrenGet, childrenPost } from './admin-children.ts';
import { BulkOps, bulkPost } from './integration-bulk.ts';
import { ScheduleStepUp, scheduleStepUpPost } from './integration-schedule-stepup.ts';
import { IntegrationPolicy } from './integration-policy.ts';
import { dohListReview } from './doh-list.ts';
import { IntegrationGrants } from './integration-allowance.ts';
import { scheduleAllowance } from './integration-schedule-allowance.ts';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Auth } from './auth.ts';
import type { PolicyService } from './policy.ts';
import type { DemoConfig } from './config.ts';
import type { ActivityStore } from './activity-store.ts';
import { provenance } from '../../shared/src/contracts.ts';
import type { Actor } from '../../shared/src/contracts.ts';
import { timeRequestMode } from './integration-config.ts';
import { ownerCanDecide } from './owner-account.ts';
import { AppError } from '../../shared/src/errors.ts';
import { object, parseJSON } from '../../shared/src/json.ts';
import type { ParentAlerts } from './parent-alerts.ts';
import { TimeRequestService } from './time-requests.ts';
import { childRoute, parentGet, parentPost } from './time-requests-http.ts';
import { AccountAdmin } from './admin-accounts.ts';
import { accountGet, accountPost } from './admin-accounts-http.ts';
import { INVENTORY_LINK_PATH, inventoryDelete, inventoryGet, inventoryPost } from './inventory-http.ts';
import type { InventoryStore } from './inventory-store.ts';
import type { InstallReadiness } from './install-readiness.ts';
import type { PushSettings } from './push-settings.ts';
import { auditFor } from './parent-audit.ts';
import { FILTER_PATH } from './content-filter-http.ts';
import type { ContentFilterRoutes } from './content-filter-http.ts';
import { Health } from './health.ts';
import { buildServiceWorker } from './sw-shell.ts';
import { applyRewrites, fictionalHTMLRewrites, fictionalManifestRewrites, integrationHTMLRewrites, integrationManifestRewrites, replaceEvery } from './integration-copy.ts';
import type { SessionDTO, SessionInfoDTO } from '../../shared/src/contracts.ts';
const STATIC: Record<string, [
    string,
    string
]> = {
    '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/auth-client.js': ['auth-client.js', 'text/javascript; charset=utf-8'], '/status-cache.js': ['status-cache.js', 'text/javascript; charset=utf-8'],
    '/operational-alerts.js': ['operational-alerts.js', 'text/javascript; charset=utf-8'],
    '/schedule-editor.js': ['schedule-editor.js', 'text/javascript; charset=utf-8'], '/schedule-editor.css': ['schedule-editor.css', 'text/css; charset=utf-8'],
    '/schedule-templates.js': ['schedule-templates.js', 'text/javascript; charset=utf-8'],
    '/parent-alerts.js': ['parent-alerts.js', 'text/javascript; charset=utf-8'], '/activity.js': ['activity.js', 'text/javascript; charset=utf-8'],
    '/time-requests.js': ['time-requests.js', 'text/javascript; charset=utf-8'], '/reward-time.js': ['reward-time.js', 'text/javascript; charset=utf-8'],  '/focus-window.js': ['focus-window.js', 'text/javascript; charset=utf-8'], '/router-refusals.js': ['router-refusals.js', 'text/javascript; charset=utf-8'], '/audit.js': ['audit.js', 'text/javascript; charset=utf-8'], '/install-readiness.js': ['install-readiness.js', 'text/javascript; charset=utf-8'], '/digest-preview.js': ['digest-preview.js', 'text/javascript; charset=utf-8'], '/coverage.js': ['coverage.js', 'text/javascript; charset=utf-8'], '/os-controls.js': ['os-controls.js', 'text/javascript; charset=utf-8'], '/online-time.js': ['online-time.js', 'text/javascript; charset=utf-8'], '/push-settings.js': ['push-settings.js', 'text/javascript; charset=utf-8'], '/content-filter.js': ['content-filter.js', 'text/javascript; charset=utf-8'], '/accounts.js': ['accounts.js', 'text/javascript; charset=utf-8'], '/children.js': ['children.js', 'text/javascript; charset=utf-8'], '/kids-card.js': ['kids-card.js', 'text/javascript; charset=utf-8'], '/kids-model.js': ['kids-model.js', 'text/javascript; charset=utf-8'], '/tabs.js': ['tabs.js', 'text/javascript; charset=utf-8'], '/inventory-triage.js': ['inventory-triage.js', 'text/javascript; charset=utf-8'], '/inventory-wizard.js': ['inventory-wizard.js', 'text/javascript; charset=utf-8'], '/inventory-wizard-model.js': ['inventory-wizard-model.js', 'text/javascript; charset=utf-8'], '/request.html': ['request.html', 'text/html; charset=utf-8'], '/request.js': ['request.js', 'text/javascript; charset=utf-8'],
    '/styles.css': ['styles.css', 'text/css; charset=utf-8'], '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
    '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/icon.svg': ['icon.svg', 'image/svg+xml'],
    '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'], '/pwa-update.js': ['pwa-update.js', 'text/javascript; charset=utf-8'],
};
function cookies(request: IncomingMessage): Record<string, string> {
    const result: Record<string, string> = Object.create(null);
    for (const item of (request.headers.cookie ?? '').split(';')) {
        const equal = item.indexOf('=');
        if (equal < 0) {
            continue;
        }
        const name = item.slice(0, equal).trim(), value = item.slice(equal + 1).trim();
        if (Object.hasOwn(result, name)) {
            throw new AppError(400, 'duplicate_cookie');
        }
        result[name] = value;
    }
    return result;
}
async function body(request: IncomingMessage): Promise<unknown> {
    if (Number(request.headers['content-length'] ?? 0) > 65536) {
        request.resume();
        throw new AppError(413, 'body_too_large');
    }
    if (request.headers['content-type'] !== 'application/json') {
        throw new AppError(415, 'json_required');
    }
    if (request.headers['content-encoding']) {
        throw new AppError(415, 'content_encoding_rejected');
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of request) {
        length += chunk.length;
        if (length > 65536) {
            throw new AppError(413, 'body_too_large');
        }
        chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw.includes('\uFFFD')) {
        throw new AppError(400, 'invalid_utf8');
    }
    return parseJSON(raw);
}
function send(response: ServerResponse, status: number, value: unknown) {
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8'
    });
    response.end(JSON.stringify(value));
}
function healthSend(response: ServerResponse, request: IncomingMessage, status: number, value: object) {
    response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify(value));
}
type PolicyAPI = Pick<PolicyService, 'people' | 'devices' | 'mutate' | 'operation' | 'reconcile'> & Partial<Pick<PolicyService, 'scheduleMutate'>>;
type AlertsAPI = Pick<ParentAlerts, 'list' | 'acknowledge'> & Partial<Pick<ParentAlerts, 'reconcile'>>;
/** Node reports IPv4 peers on dual-stack sockets as ::ffff:a.b.c.d; compare the plain IPv4 literal. */
export function remoteIPv4(address: string | undefined): string | undefined {
    return address?.startsWith('::ffff:') ? address.slice(7) : address;
}
/** The Idempotency-Key header, dropped when it uses the `tr-` prefix reserved for the time-request service (the route then reports the key as missing). */
const clientKey = (value: string | string[] | undefined): string | undefined => typeof value === 'string' && !value.startsWith('tr-') ? value : undefined;
const alertId = (text: string) => { const id = Number(text); if (!/^[1-9][0-9]{0,15}$/.test(text) || !Number.isSafeInteger(id)) throw new AppError(404, 'alert_not_found'); return id; };
export function appServer(auth: Auth, policy: PolicyAPI, config: DemoConfig, alerts?: AlertsAPI, activity?: ActivityStore, timeRequests?: TimeRequestService, inventory?: InventoryStore, contentFilter?: ContentFilterRoutes, installReadiness?: InstallReadiness, pushSettings?: PushSettings) {
    // Demo: always on. Real-router integration: per the private manifest's timeRequests mode (default off); child routes and the timer run in any mode but off.
    const gated = timeRequests === undefined && auth.provenance.source === 'real-router-integration';
    const mode = timeRequestMode((config as {timeRequests?: unknown}).timeRequests), ownerAccountId = (config as {ownerAccountId?: string}).ownerAccountId;
    const timeRequestsEnabled = !gated || mode !== 'off';
    // Who may see and decide requests (parent routes) and read their alert: everyone unless the manifest narrows it to the owner account.
    const mayDecide = (actor: Actor) => !gated || mode === 'parents' || (mode === 'owner' && actor.id === ownerAccountId);
    const hiddenAlerts = (actor: Actor): readonly string[] => [...(mayDecide(actor) ? [] : ['time_request_pending']), ...(contentFilter?.visibleTo(actor) === true ? [] : ['filter_drift'])];
    const clock = (policy as {now?: () => number}).now ?? auth.now;
    // Real router: approvals are router-side allowances (grants), confirmed only from router observations.
    const grants = policy instanceof IntegrationPolicy ? new IntegrationGrants(policy) : undefined;
    // Reward time: off (the manifest default), time requests off, or a parent the owner-mode gate excludes is a route that does not exist.
    const focusOn = (actor: Actor) => Boolean(grants && timeRequestsEnabled && mayDecide(actor) && grants.policy.store.config.focus?.enabled === true);
    const rewardOn = (actor: Actor) => Boolean(grants && timeRequestsEnabled && mayDecide(actor) && grants.policy.store.config.rewardTime?.enabled === true);
    // Owner mode only: false once the one account that may decide cannot. Everywhere else the child page makes no claim.
    const canDecide = gated && mode === 'owner' && ownerAccountId !== undefined ? (person: string) => ownerCanDecide(auth.store, ownerAccountId, person) : undefined;
    const requests = !timeRequestsEnabled ? null : timeRequests ?? new TimeRequestService(auth.store, policy, clock, undefined, grants, canDecide);
    // Switched off after approvals were made: no routes, but owed restores of lifted pauses still drain (fail-closed).
    const drain = requests ? null : new TimeRequestService(auth.store, policy, clock, undefined, grants);
    // The demo feeds its alerts from main.ts; on the real path only the time-request rule is reconciled here, nothing else.
    const reconcileAlerts = alerts?.reconcile?.bind(alerts);
    const pendingAlerts = requests && grants && reconcileAlerts ? () => reconcileAlerts({now: clock(), timeRequests: requests.pendingForAlerts()}) : null;
    const provenance = auth.provenance;
    const accounts = new AccountAdmin(auth, gated && mode === 'owner' ? ownerAccountId : undefined);
    // Children/device groups and their devices are database-managed only against a real router integration.
    const children = policy instanceof IntegrationPolicy ? new ChildAdmin(auth, policy) : null;
    const bulk = policy instanceof IntegrationPolicy ? new BulkOps(auth, policy) : null;
    const scheduleStepUp = policy instanceof IntegrationPolicy ? new ScheduleStepUp(auth, policy) : null;
    // Audit log of parent actions: real-router integration only, and only when the manifest turns it on (read per request).
    const audit = policy instanceof IntegrationPolicy ? auditFor(policy.store) : null;
    // The one gate for the audit routes and for the per-viewer auditLog signal on GET /people.
    const auditOn = () => audit?.enabled === true;
    // Device coverage counts: real-router integration only, and only when the manifest turns it on (read per request).
    // Present only for an admin once the hand re-check of the DoH list is due, and only while the list is on; otherwise the response is unchanged.
    const dohReview = (actor: SessionDTO['actor']) => {
        if (actor.role !== 'admin' || !(policy instanceof IntegrationPolicy) || policy.store.config.dnsHardening?.dohList !== true) return {};
        const {verifiedOn, dueOn, due} = dohListReview(clock());
        return due ? {dohListReview: {verifiedOn, dueOn}} : {};
    };
    const coverageOn = () => policy instanceof IntegrationPolicy && policy.store.config.deviceCoverage?.enabled === true;
    const osControlsOn = () => policy instanceof IntegrationPolicy && policy.store.config.osControls?.enabled === true;
    // Online-time estimate: real-router integration with activity polling wired, and only when the manifest turns it on (read per request).
    const onlineTimeOn = () => policy instanceof IntegrationPolicy && activity !== undefined && policy.store.config.quota?.enabled === true;
    const automatic = (config as DemoConfig & {dispatch?: {enabled: boolean}}).dispatch?.enabled === true;
    // The bytes of index.html and the manifest as served (rewritten for the integration variant).
    const integration = provenance.source === 'real-router-integration';
    // Only the demo launcher sets this; the served copy then says the router is fictional.
    const fictional = (config as DemoConfig & {fictionalRouter?: true}).fictionalRouter === true;
    const servedBytes = (name: string, data: Buffer<ArrayBufferLike>): Buffer<ArrayBufferLike> => {
        if (!integration) return data;
        if (name === 'index.html') return Buffer.from(integrationHTML(data.toString('utf8'), provenance.integrationScope!, automatic, fictional));
        if (name === 'manifest.webmanifest') return Buffer.from(applyRewrites(applyRewrites(data.toString('utf8'), integrationManifestRewrites(automatic), name), fictional ? fictionalManifestRewrites(automatic) : [], name));
        return data;
    };
    // Computed once at startup (a missing shipped asset fails here, not per request): the cache name follows the bytes actually served, so flipping automatic dispatch renames it too. The integration variant keeps a scope-specific name.
    const serviceWorker = buildServiceWorker(fileURLToPath(new URL('../../web/public/', import.meta.url)), integration ? `integration-${provenance.integrationScope}` : undefined, servedBytes);
    const secure = config.origin.startsWith('https:') ? '; Secure' : '';
    // Plain-HTTP LAN proxy mode: X-Forwarded-* and Forwarded are never read; only the TCP source address is trusted.
    const trusted = config.trustedProxies;
    const untrusted = (address: string | undefined) => trusted !== undefined && !trusted.includes(remoteIPv4(address) ?? '');
    // Unauthenticated and content-free by design; see service/src/health.ts for the only fields it may carry.
    const health = new Health(auth.store, () => inventory?.lastOkAt() ?? null, clock);
    // Build identity for every signed-in caller; the exact inventory age only for admins.
    const sessionInfo = (dto: SessionDTO): SessionInfoDTO => ({...dto, version: health.version, schemaVersion: health.schemaVersion(), ...(dto.actor.role === 'admin' ? {lastInventoryOkAgeSeconds: health.inventoryAge()} : {})});
    const handler = async (request: IncomingMessage, response: ServerResponse) => {
        if (untrusted(request.socket.remoteAddress)) {
            request.socket.destroy();
            return;
        }
        response.setHeader('Cache-Control', 'no-store');
        // Browsers honour HSTS only over HTTPS, i.e. the TLS listener or the TLS-terminating proxy in front of this one.
        if (secure) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        try {
            if (request.headers.host !== config.host) {
                throw new AppError(403, 'host_rejected');
            }
            if (request.headers.origin && request.headers.origin !== config.origin) {
                throw new AppError(403, 'origin_rejected');
            }
            // A link from mail or chat marks the page load cross-site. Only the public HTML pages may be opened that way; data routes stay refused.
            const openingPage = request.method === 'GET' && request.headers['sec-fetch-mode'] === 'navigate'
                && ['document', 'empty'].includes(String(request.headers['sec-fetch-dest'])) && STATIC[request.url ?? '']?.[1].startsWith('text/html');
            if (request.headers['sec-fetch-site'] === 'cross-site' && !openingPage) {
                throw new AppError(403, 'cross_site_rejected');
            }
            if (request.headers['x-cf-actor'] || request.headers['x-user-id'] || request.headers['x-role'] || request.headers['x-test-identity'] || request.headers['x-forwarded-user']) {
                throw new AppError(400, 'identity_headers_rejected');
            }
            const path = request.url ?? '';
            if (path.includes('?') || path.includes('%') || path.includes('#')) {
                throw new AppError(400, 'invalid_path');
            }
            if (path === '/health') {
                if (request.method !== 'GET' && request.method !== 'HEAD') {
                    response.setHeader('Allow', 'GET, HEAD');
                    healthSend(response, request, 405, {ok: false});
                    return;
                }
                if (health.limited()) { healthSend(response, request, 429, {ok: false}); return; }
                const answer = health.answer();
                healthSend(response, request, answer ? 200 : 503, answer ?? {ok: false});
                return;
            }
            if (!requests && ['/request.html', '/request.js'].includes(path)) {
                throw new AppError(404, 'route_not_found');
            }
            if (request.method === 'GET' && STATIC[path]) {
                const [name, type] = STATIC[path];
                const file = readFileSync(fileURLToPath(new URL(`../../web/public/${name}`, import.meta.url)));
                const data = name === 'sw.js' ? Buffer.from(serviceWorker.source) : servedBytes(name, file);
                response.setHeader('Content-Type', type);
                response.end(data);
                return;
            }
            const jar = cookies(request), sessionToken = jar.cf_session;
            if (request.method === 'POST') {
                if (request.headers.origin !== config.origin) {
                    throw new AppError(403, 'origin_rejected');
                }
                const payload = await body(request);
                if (path.startsWith('/child/')) {
                    if (!requests) {
                        throw new AppError(404, 'route_not_found');
                    }
                    // Capability token in the body is the only credential: no cookies, no ambient authority, so no CSRF surface.
                    const routed = childRoute(requests, path, payload, remoteIPv4(request.socket.remoteAddress));
                    send(response, routed.status, routed.body);
                    return;
                }
                if (path.startsWith('/auth/') && path !== '/auth/logout') {
                    const browserToken = /^[A-Za-z0-9_-]{43}$/.test(jar.cf_browser ?? '') ? jar.cf_browser : randomBytes(32).toString('base64url');
                    response.setHeader('Set-Cookie', `cf_browser=${browserToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600${secure}`);
                    if (path === '/auth/register/options') {
                        send(response, 200, await auth.registrationOptions(payload, browserToken));
                        return;
                    }
                    if (path === '/auth/login/options') {
                        send(response, 200, await auth.loginOptions(payload, browserToken));
                        return;
                    }
                    if (path === '/auth/register/verify' || path === '/auth/login/verify') {
                        const result = path === '/auth/register/verify' ? await auth.enroll(payload, browserToken, sessionToken) : await auth.loginVerify(payload, browserToken, sessionToken);
                        if ('pending' in result) {
                            // An add-device passkey cannot sign in until an admin approves it: no session cookie.
                            send(response, 202, {...provenance, pending: true, pairingCode: result.pending.pairingCode});
                            return;
                        }
                        response.setHeader('Set-Cookie', [`cf_session=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600${secure}`, `cf_browser=${browserToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600${secure}`]);
                        send(response, 200, sessionInfo(result.dto));
                        return;
                    }
                }
                if (path === '/auth/logout') {
                    object(payload, []);
                    response.setHeader('Set-Cookie', `cf_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
                    auth.logoutRequest(sessionToken, jar.cf_browser, request.headers['x-csrf-token']);
                    send(response, 200, {
                        ...provenance, loggedOut: true
                    });
                    return;
                }
                const session = auth.session(sessionToken, jar.cf_browser);
                auth.csrf(session, request.headers['x-csrf-token']);
                const child = await childrenPost(children, session, path, payload, clientKey(request.headers['idempotency-key']));
                if (child) {
                    send(response, child.status, {...provenance, ...child.body as object});
                    return;
                }
                const bulkRoute = await bulkPost(bulk, session, path, payload, clientKey(request.headers['idempotency-key']));
                if (bulkRoute) {
                    send(response, bulkRoute.status, {...provenance, ...bulkRoute.body as object});
                    return;
                }
                const scheduleStep = await scheduleStepUpPost(scheduleStepUp, session, path, payload);
                if (scheduleStep) {
                    send(response, scheduleStep.status, {...provenance, ...scheduleStep.body as object});
                    return;
                }
                const inventoryWrite = inventoryPost(inventory ?? null, session, path, payload);
                if (inventoryWrite) {
                    send(response, inventoryWrite.status, {...provenance, ...inventoryWrite.body as object});
                    return;
                }
                const pushWrite = await pushSettings?.post(session, path);
                if (pushWrite) {
                    send(response, pushWrite.status, {...provenance, ...pushWrite.body as object});
                    return;
                }
                const readinessWrite = await installReadiness?.post(session, path, payload);
                if (readinessWrite) {
                    send(response, readinessWrite.status, {...provenance, ...readinessWrite.body as object});
                    return;
                }
                const filterStepUp = await contentFilter?.post(session, path, payload);
                if (filterStepUp) {
                    send(response, filterStepUp.status, {...provenance, ...filterStepUp.body as object});
                    return;
                }
                const account = await accountPost(accounts, session, path, payload);
                if (account) {
                    send(response, account.status, {...provenance, ...account.body as object});
                    return;
                }
                const reward = /^\/people\/([a-z][a-z0-9_]{0,31})\/reward$/.exec(path);
                if (reward && grants && rewardOn(session.dto.actor)) {
                    const result = grants.reward(session.dto.actor, reward[1], object(payload, ['minutes']).minutes, request.headers['if-match'], clientKey(request.headers['idempotency-key']));
                    response.setHeader('Location', result.result.operationUrl);
                    send(response, result.status, result.result);
                    return;
                }
                const scheduleTime = /^\/people\/([a-z][a-z0-9_]{0,31})\/schedule-(extra-time|skip-tonight)$/.exec(path);
                if (scheduleTime && grants) {
                    const result = scheduleAllowance(grants.policy, session.dto.actor, scheduleTime[1], scheduleTime[2] === 'extra-time' ? 'schedule_extra_time' : 'schedule_skip_tonight',
                        payload, request.headers['if-match'], clientKey(request.headers['idempotency-key']));
                    response.setHeader('Location', result.result.operationUrl);
                    send(response, result.status, result.result);
                    return;
                }
                // Focus window: the same gates as Reward Time, plus its own flag.
                const focus = /^\/people\/([a-z][a-z0-9_]{0,31})\/focus$/.exec(path);
                if (focus && grants && focusOn(session.dto.actor)) {
                    const result = grants.policy.focus(session.dto.actor, focus[1], object(payload, ['minutes']).minutes, request.headers['if-match'], clientKey(request.headers['idempotency-key']));
                    response.setHeader('Location', result.result.operationUrl);
                    send(response, result.status, result.result);
                    return;
                }
                const match = /^\/people\/([a-z][a-z0-9_]{0,31})\/(pause|resume)$/.exec(path);
                if (match) {
                    const result = await policy.mutate(session.dto.actor, match[1], match[2] as 'pause' | 'resume', payload, request.headers['if-match'], clientKey(request.headers['idempotency-key']));
                    response.setHeader('Location', result.result.operationUrl);
                    send(response, result.status, result.result);
                    return;
                }
                const schedule = /^\/people\/([a-z][a-z0-9_]{0,31})\/schedules(?:\/([a-z][a-z0-9_]{0,31})(\/delete)?)?$/.exec(path);
                if (schedule) {
                    // Integration installs (S2b): a loosening or deleting edit needs a passkey step-up first. Demo installs keep the direct dispatch.
                    if (!policy.scheduleMutate) {
                        throw new AppError(403, 'schedule_editing_unavailable', 'Schedules are owner-configured in this installation.');
                    }
                    const action = !schedule[2] ? 'schedule_create' : schedule[3] ? 'schedule_delete' : 'schedule_update';
                    const result = scheduleStepUp
                        ? await scheduleStepUp.mutate(session, schedule[1], action, payload, schedule[2], request.headers['if-match'], clientKey(request.headers['idempotency-key']))
                        : await policy.scheduleMutate(session.dto.actor, schedule[1], action, payload, schedule[2], request.headers['if-match'], clientKey(request.headers['idempotency-key']));
                    response.setHeader('Location', result.result.operationUrl);
                    send(response, result.status, result.result);
                    return;
                }
                const acknowledge = /^\/alerts\/([0-9]+)\/acknowledge$/.exec(path);
                if (acknowledge && alerts) {
                    object(payload, []);
                    send(response, 200, {...provenance, alert: alerts.acknowledge(session.dto.actor, alertId(acknowledge[1]), hiddenAlerts(session.dto.actor))});
                    return;
                }
                const parent = requests && mayDecide(session.dto.actor) && await parentPost(requests, session.dto.actor, path, payload);
                if (parent) {
                    send(response, parent.status, parent.body);
                    return;
                }
                throw new AppError(404, 'route_not_found');
            }
            if (request.method === 'PUT' && contentFilter && FILTER_PATH.test(path)) {
                // No filter service, mode off or an excluded actor: like any other PUT path (405).
                if (request.headers.origin !== config.origin) throw new AppError(403, 'origin_rejected');
                const payload = await body(request);
                const session = auth.session(sessionToken, jar.cf_browser);
                auth.csrf(session, request.headers['x-csrf-token']);
                const written = await contentFilter.put(session, path, payload);
                if (!written) throw new AppError(405, 'method_not_allowed');
                send(response, written.status, {...provenance, ...written.body as object});
                return;
            }
            const osControlPath = /^\/coverage\/os-controls\/([A-Za-z0-9_-]{1,64})$/.exec(path);
            if (request.method === 'PUT' && osControlPath && osControlsOn()) {
                // Flag off: like any other PUT path (405). Origin, session and CSRF first, then the strict body.
                if (request.headers.origin !== config.origin) throw new AppError(403, 'origin_rejected');
                const payload = await body(request);
                const session = auth.session(sessionToken, jar.cf_browser);
                auth.csrf(session, request.headers['x-csrf-token']);
                writeOsControl(policy as IntegrationPolicy, session.dto.actor, osControlPath[1]!, parseOsControl(payload));
                send(response, 200, {ok: true});
                return;
            }
            if (request.method === 'DELETE' && inventory && INVENTORY_LINK_PATH.test(path)) {
                // Session and CSRF first, so an anonymous caller learns nothing about the flag; then without inventoryUi.triage this is any other DELETE (405).
                // No body is read: the row id in the path is the whole request.
                if (request.headers.origin !== config.origin) throw new AppError(403, 'origin_rejected');
                request.resume();
                const session = auth.session(sessionToken, jar.cf_browser);
                auth.csrf(session, request.headers['x-csrf-token']);
                const removed = inventoryDelete(inventory, session, path);
                if (!removed) throw new AppError(405, 'method_not_allowed');
                send(response, removed.status, {...provenance, ...removed.body as object});
                return;
            }
            if (request.method !== 'GET') {
                throw new AppError(405, 'method_not_allowed');
            }
            const session = auth.session(sessionToken, jar.cf_browser);
            if (path === '/auth/session') {
                send(response, 200, sessionInfo(session.dto));
                return;
            }
            if (path === '/digest/preview') {
                if (!(policy instanceof IntegrationPolicy) || policy.store.config.digestPreview?.enabled !== true || session.dto.actor.role !== 'admin') {
                    throw new AppError(404, 'route_not_found');
                }
                const actor = session.dto.actor;
                send(response, 200, readDigestPreview(policy.store.config, policy.store, clock(), actor.id, {
                    canSee: person => { try { policy.authorized(actor, person); return true; } catch { return false; } },
                }));
                return;
            }
            if (path === '/people') {
                // rewardTime: one viewer-level boolean, present only when the reward route would answer for this viewer (never per child).
                send(response, 200, {...await policy.people(session.dto.actor), ...(rewardOn(session.dto.actor) ? {rewardTime: true} : {}), ...(focusOn(session.dto.actor) ? {focusWindow: true} : {}), ...(auditOn() ? {auditLog: true} : {}), ...(coverageOn() ? {deviceCoverage: true} : {}), ...(osControlsOn() ? {osControls: true} : {}), ...(onlineTimeOn() ? {onlineTime: true} : {}), ...(installReadiness && session.dto.actor.role === 'admin' ? {installReadiness: true} : {}), ...dohReview(session.dto.actor)});
                return;
            }
            if (path === '/coverage') {
                if (!(policy instanceof IntegrationPolicy) || !coverageOn()) throw new AppError(404, 'route_not_found');
                send(response, 200, readDeviceCoverage(policy, session.dto.actor));
                return;
            }
            if (path === '/coverage/os-controls') {
                if (!(policy instanceof IntegrationPolicy) || !osControlsOn()) throw new AppError(404, 'route_not_found');
                send(response, 200, readOsControls(policy, session.dto.actor));
                return;
            }
            if (path === '/online-time') {
                if (!(policy instanceof IntegrationPolicy) || !activity || !onlineTimeOn()) throw new AppError(404, 'route_not_found');
                send(response, 200, readOnlineTime(policy, activity, session.dto.actor));
                return;
            }
            const childRead = childrenGet(children, session, path);
            if (childRead) {
                send(response, childRead.status, {...provenance, ...childRead.body as object});
                return;
            }
            const inventoryRead = inventoryGet(inventory ?? null, session, path);
            if (inventoryRead) {
                send(response, inventoryRead.status, {...provenance, ...inventoryRead.body as object});
                return;
            }
            const pushRead = pushSettings?.get(session, path);
            if (pushRead) {
                send(response, pushRead.status, {...provenance, ...pushRead.body as object});
                return;
            }
            const readinessRead = installReadiness?.get(session, path);
            if (readinessRead) {
                send(response, readinessRead.status, {...provenance, ...readinessRead.body as object});
                return;
            }
            const filterRead = contentFilter?.get(session, path);
            if (filterRead) {
                send(response, filterRead.status, {...provenance, ...filterRead.body as object});
                return;
            }
            const accountRead = accountGet(accounts, session, path);
            if (accountRead) {
                send(response, accountRead.status, {...provenance, ...accountRead.body as object});
                return;
            }
            const activityMatch = /^\/people\/([a-z][a-z0-9_]{0,31})\/activity$/.exec(path);
            if (activityMatch && activity) {
                send(response, 200, activity.report(session.dto.actor, activityMatch[1]));
                return;
            }
            if (path === '/devices') {
                send(response, 200, await policy.devices(session.dto.actor));
                return;
            }
            const page = /^\/alerts(?:\/before\/([0-9]+))?$/.exec(path);
            if (page && alerts) {
                send(response, 200, {...provenance, ...alerts.list(session.dto.actor, page[1] === undefined ? undefined : alertId(page[1]), hiddenAlerts(session.dto.actor))});
                return;
            }
            // Off (the default) is indistinguishable from a route that does not exist. No query strings: the page size and cursor are path segments, like /alerts/before/:id.
            const auditPage = /^\/audit(?:\/limit\/([0-9]{1,4}))?(?:\/before\/([0-9]{1,15}))?$/.exec(path);
            if (auditPage && audit && auditOn()) {
                const limit = auditPage[1] === undefined ? undefined : Number(auditPage[1]);
                if (limit === 0) throw new AppError(400, 'invalid_limit');
                send(response, 200, {...provenance, ...audit.list(session.dto.actor, {limit, before: auditPage[2] === undefined ? undefined : Number(auditPage[2])})});
                return;
            }
            const parent = requests && mayDecide(session.dto.actor) && await parentGet(requests, session.dto.actor, path);
            if (parent) {
                send(response, parent.status, parent.body);
                return;
            }
            const operation = /^\/operations\/([0-9a-f-]{36})$/.exec(path);
            if (operation) {
                await policy.reconcile();
                send(response, 200, await policy.operation(session.dto.actor, operation[1]));
                return;
            }
            throw new AppError(404, 'route_not_found');
        }
        catch (error) {
            const app = error instanceof AppError ? error : new AppError(503, 'service_unavailable');
            if (!response.headersSent) {
                send(response, app.status, {
                    ...provenance, error: {
                        code: app.code, message: app.message
                    }
                });
            }
            else {
                response.end();
            }
        }
    };
    const server = config.tlsMaterial ? createSecureServer({...config.tlsMaterial, minVersion: 'TLSv1.2'}, handler) : createServer(handler);
    // Drop any other source before a single request byte is parsed; nothing about the connection is logged.
    if (trusted !== undefined) server.prependListener('connection', socket => { if (untrusted(socket.remoteAddress)) socket.destroy(); });
    // Allowance follow-ups (restoring a lifted pause) must not depend on a parent having the app open.
    let timer: NodeJS.Timeout | undefined;
    server.on('listening', () => {
        if (requests) {
            timer = setInterval(() => requests.advance().catch(() => void process.stderr.write('time_request_advance_failed\n')).then(() => {
                try { pendingAlerts?.(); } catch { process.stderr.write('time_request_alert_failed\n'); }
            }), 5000);
            timer.unref();
        } else if (drain?.hasObligations()) {
            timer = setInterval(() => drain.drain().then(({remaining, overdue}) => {
                if (overdue) process.stderr.write('time_request_restore_overdue\n');
                if (!remaining) { clearInterval(timer); timer = undefined; }
            }).catch(() => void process.stderr.write('time_request_advance_failed\n')), 5000);
            timer.unref();
        }
    });
    server.on('close', () => clearInterval(timer));
    server.requestTimeout = 10000;
    server.headersTimeout = 5000;
    server.maxHeadersCount = 40;
    return server;
}
function integrationHTML(html: string, scope: string, automatic: boolean, fictional = false): string {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error('invalid_integration_scope');
    const text = applyRewrites(html, integrationHTMLRewrites(scope, automatic), 'index.html');
    if (!fictional) return text;
    // The pilot label sits in two places and is replaced in both.
    return replaceEvery(applyRewrites(text, fictionalHTMLRewrites(automatic), 'index.html'), 'Private one-device pilot', 'Fictional router demo', 'index.html');
}
