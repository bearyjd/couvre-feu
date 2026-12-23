import type { Store } from './db.ts';

/**
 * Whether the owner account can sign in at all: it exists, is active and holds an active passkey. With `person`, also whether that child is in
 * its scope, as every decision requires. Throws when the database cannot be read; the caller chooses what that means.
 */
export function ownerCanDecide(store: Pick<Store, 'get'>, ownerAccountId: string, person?: string): boolean {
    const row = store.get<{person_ids: string}>("SELECT a.person_ids FROM accounts a WHERE a.id=? AND a.active=1 AND EXISTS(SELECT 1 FROM credentials c WHERE c.account_id=a.id AND c.state='active')", ownerAccountId);
    return row !== undefined && (person === undefined || (JSON.parse(row.person_ids) as string[]).includes(person));
}
