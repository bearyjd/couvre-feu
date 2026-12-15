import { integrationConfig } from './integration-config.ts';
import { IntegrationStore } from './integration-db.ts';
import { Auth } from './auth.ts';
import { SSHRouter } from './ssh-router.ts';
import { wireIntegration, checkOwnerAccount } from './integration-wiring.ts';
import { AutomaticDispatch } from './integration-automatic.ts';
import { loadTLS } from './tls.ts';
import { startNotifications } from './push-runtime.ts';
import { digestBlockedReader } from './digest-blocked.ts';
import { PushSettings } from './push-settings.ts';
import { NtfyPush, ntfySettings } from './push-sender.ts';
import type { Server as HTTPSServer } from 'node:https';

if (process.argv.length !== 3) throw new Error('usage_integration_start_absolute_manifest');
// A refused start (manifest, database version/migration, key files) is deterministic: exit 78 (EX_CONFIG) so the systemd
// unit's RestartPreventExitStatus=78 stops instead of looping. Anything else keeps exit 1 and is restarted.
function refuseStart<T>(start: () => T): T {
    try { return start(); } catch (error) { process.stderr.write(`startup_refused ${(error as Error).message}\n`); process.exit(78); }
}
const config = refuseStart(() => integrationConfig(process.argv[2])), store = refuseStart(() => new IntegrationStore(config));
// SSH is disabled unless the private manifest explicitly enables a new owner epoch.
const {worker, prune, app, startWatch, startCounts} = refuseStart(() => wireIntegration(config, store, new SSHRouter(config)));
const automatic = config.dispatch?.enabled ? new AutomaticDispatch(worker) : null;
if (!automatic) store.stopDispatch();
const auth = new Auth(store, config.origin, undefined, {provenance: config.provenance, rpName: 'Couvre-feu private integration'});
refuseStart(() => checkOwnerAccount(config, store));
prune();
const pruneTimer = setInterval(prune, 3600000);
const stopWatch = startWatch();
const stopCounts = startCounts();
// Off unless push.enabled; a bad ntfy setting or any init failure is logged and leaves notifications off, and no later failure reaches request handling.
// The digest's household blocked-lookups line reads the counts store only, and only when contentFilter.counts.enabled is also true (push-runtime checks the flag).
const notifications = startNotifications(config, store, {blocked: digestBlockedReader(config, store)});
// The settings and test-push routes exist only when push.enabled. Bad ntfy settings (already logged by startNotifications) leave the routes answering not_configured.
// A test push is one attempt, so a click cannot hold the request for the retry back-off.
function pushSettingsRoutes(): PushSettings | undefined {
    if (config.push?.enabled !== true) return undefined;
    const options = {digestEnabled: config.digest?.enabled === true, db: store};
    try { return new PushSettings(new NtfyPush(ntfySettings(), config.origin, {maxAttempts: 1}), undefined, options); } catch {
        // Fixed tag only: the error text can carry the ntfy URL or topic.
        process.stderr.write('push_settings_init_failed\n');
        return new PushSettings(null, undefined, options);
    }
}
const server = app(auth, config.tls ? {...config, tlsMaterial: loadTLS(config.tls)} : config, pushSettingsRoutes());
server.listen(config.port, config.listen?.host ?? '127.0.0.1', () => {
    const where = config.trustedProxies ? `private LAN proxy HTTP ${config.origin} via ${config.trustedProxies.length} trusted proxies` : config.listen ? `private LAN HTTPS ${config.origin}` : 'loopback';
    process.stdout.write(automatic ? `Private integration listening on ${where}; manifest-enabled automatic dispatch active.\n` : `Private integration listening on ${where}; dispatch requires an exact one-use operator permit.\n`);
    automatic?.start();
});
let stopping = false;
async function stop() {
    if (stopping) return; stopping = true;
    clearInterval(pruneTimer);
    stopWatch?.();
    stopCounts?.();
    // Notifications abort their sends and are waited for at most two seconds, in parallel with the listener closing.
    const quiet = notifications?.stop();
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    if (automatic) await automatic.stop(); else store.stopDispatch();
    await closed;
    await quiet;
    store.close();
}
// Reload renewed certificates in place; a bad pair keeps the previous one.
process.on('SIGHUP', () => {
    try { if (config.tls) (server as HTTPSServer).setSecureContext(loadTLS(config.tls)); } catch (error) { process.stderr.write(`tls_reload_failed ${(error as Error).message}\n`); }
});
process.on('SIGINT', stop); process.on('SIGTERM', stop);
