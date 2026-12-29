/**
 * @license Apache-2.0
 * @copyright 2023 Akiomi Kamakura
 */

import { render, screen } from '@testing-library/svelte';
import type Nostr from 'nostr-typedef';
import { getEventHash, getPublicKey, getSignature } from 'rx-nostr-crypto';
import { get } from 'svelte/store';
import { afterEach, describe, expect, it } from 'vitest';
import WS from 'vitest-websocket-mock';

import { app } from '$lib/stores/index.js';

import { nextReqSubId, respondWithEose, respondWithEvent } from '../helpers/relay.js';
import NostrAppHost from './fixtures/NostrAppHost.svelte';
import VerifiedEventHost from './fixtures/VerifiedEventHost.svelte';

const AUTHOR = '01'.repeat(32);
const RELAY = '02'.repeat(32);

/** An event signed by `seckey` over its own fields. */
function signedEvent(seckey: string, content: string): Nostr.Event {
  const fields = { kind: 1, pubkey: getPublicKey(seckey), created_at: 1, tags: [], content };
  const id = getEventHash(fields);
  return { ...fields, id, sig: getSignature(id, seckey) };
}

describe('NostrApp', () => {
  afterEach(() => {
    WS.clean();
  });

  it('exposes connections to the default slot and publishes rxNostr to the app store', () => {
    render(NostrAppHost, { relays: [] });

    expect(screen.getByTestId('connections')).toHaveTextContent('[]');
    expect(get(app)?.rxNostr).toBeDefined();
  });

  it('makes its QueryClientProvider context reachable by a descendant component', async () => {
    render(NostrAppHost, { relays: [] });

    // Resolves purely through the QueryClientProvider that NostrApp renders
    // internally — the test never calls setQueryClientContext() itself.
    expect(await screen.findByTestId('child-nodata')).toHaveTextContent('nodata');
  });

  it("refuses an event a relay signed itself and sent under another author's id", async () => {
    const url = 'ws://localhost:9491';
    const server = new WS(url, { jsonProtocol: true });
    const genuine = signedEvent(AUTHOR, 'genuine');
    const forged = { ...signedEvent(RELAY, 'forged'), id: genuine.id };

    render(VerifiedEventHost, { relays: [url], id: genuine.id });

    const subId = await nextReqSubId(server);
    respondWithEvent(server, subId, forged);
    respondWithEvent(server, subId, genuine);
    respondWithEose(server, subId);

    expect(await screen.findByTestId('content')).toHaveTextContent('genuine');
  });
});
