/**
 * @license Apache-2.0
 * @copyright 2023 Akiomi Kamakura
 */

import type Nostr from 'nostr-typedef';
import { getEventHash, schnorr } from 'rx-nostr-crypto';

/**
 * Whether `event.id` is the hash of the event's fields and its signature
 * verifies over that hash.
 *
 * `rx-nostr-crypto`'s own `verifier` checks the signature over the hash and
 * never compares the hash with `id`, so a relay could sign an event of its own
 * and serve it under the id of someone else's.
 *
 * `src/lib/v1/verify.ts` is the same check for v1. The two are apart because
 * the package leaves `dist/v1` out.
 */
export async function verifyEvent(event: Nostr.Event): Promise<boolean> {
  try {
    const hash = getEventHash(event);
    return hash === event.id && schnorr.verify(event.sig, hash, event.pubkey);
  } catch {
    // schnorr throws on a signature or a key that is not hex.
    return false;
  }
}
