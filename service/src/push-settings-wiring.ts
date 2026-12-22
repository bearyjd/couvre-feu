import type { IntegrationConfig } from './integration-config.ts';
import type { IntegrationStore } from './integration-db.ts';
import { heldKinds } from './push-runtime.ts';
import { PushSettings } from './push-settings.ts';
import { NtfyPush, ntfySettings } from './push-sender.ts';
import type { PushEnv } from './push-sender.ts';

/**
 * The settings and test-push routes exist only when push.enabled. Bad ntfy settings leave the routes answering not_configured.
 * A test push is one attempt, so a click cannot hold the request for the retry back-off. The digest flag is the manifest's digest.enabled.
 */
export function pushSettingsRoutes(config: Pick<IntegrationConfig, 'push' | 'digest' | 'origin'>, store: IntegrationStore, env: PushEnv = process.env): PushSettings | undefined {
    if (config.push?.enabled !== true) return undefined;
    const options = {digestEnabled: config.digest?.enabled === true, db: store, heldKinds: heldKinds(config.push)};
    try { return new PushSettings(new NtfyPush(ntfySettings(env), config.origin, {maxAttempts: 1}), undefined, options); } catch {
        // Fixed tag only: the error text can carry the ntfy URL or topic.
        process.stderr.write('push_settings_init_failed\n');
        return new PushSettings(null, undefined, options);
    }
}
