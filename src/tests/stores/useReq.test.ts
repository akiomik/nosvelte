import { QueryClient, setQueryClientContext } from '@tanstack/svelte-query';
import type { EventPacket } from 'rx-nostr';
import { createRxForwardReq, createRxNostr, latest } from 'rx-nostr';
import { map, pipe } from 'rxjs';
import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WS from 'vitest-websocket-mock';

import { scanArray } from '$lib/stores/operators.js';
import { useReq } from '$lib/stores/useReq.js';

import {
  createTestRelay,
  fakeEvent,
  nextReqSubId,
  respondWithEose,
  respondWithEvent
} from '../helpers/relay.js';
import { activate, toArray, waitFor } from '../helpers/store.js';

describe('useReq', () => {
  const queryKey = ['useReq'];
  const rxNostr = createRxNostr();
  const filters = [{}];
  const operator = pipe();
  const initData = undefined;

  beforeEach(() => {
    setQueryClientContext(new QueryClient());
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('when relays are empty', () => {
    it('emits initData as .data', async () => {
      const initData = {};
      const result = useReq({ rxNostr, queryKey, filters, operator, initData });
      const actual = await toArray(result.data, 250);
      expect(actual).toEqual([initData]);
    });

    it('emits "success" as .status', async () => {
      const result = useReq({ rxNostr, queryKey, filters, operator, initData });
      const actual = await toArray(result.status, 250);
      expect(actual).toEqual(['success']);
    });

    it('emits undefined as .error', async () => {
      const result = useReq({ rxNostr, queryKey, filters, operator, initData });
      const actual = await toArray(result.error, 250);
      expect(actual).toEqual([undefined]);
    });
  });

  describe('when relays are configured', () => {
    beforeEach(() => {
      setQueryClientContext(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    });

    afterEach(() => {
      WS.clean();
    });

    it('resolves .data with the first event and transitions .status to "success"', async () => {
      const { rxNostr, server } = createTestRelay('ws://localhost:9001');
      const result = useReq({
        rxNostr,
        queryKey: ['useReq', 'success'],
        filters: [{ kinds: [1] }],
        operator: pipe(),
        initData: undefined
      });
      activate(result.status);

      const subId = await nextReqSubId(server);
      const event = fakeEvent();
      respondWithEvent(server, subId, event);

      const data = await waitFor(result.data, (v) => v !== undefined);
      expect(data?.event).toEqual(event);
      // The underlying query resolves as soon as the first matching event
      // arrives; EOSE isn't required for .status to become "success".
      expect(await waitFor(result.status, (s) => s === 'success')).toBe('success');

      respondWithEose(server, subId);
    });

    it('updates .data with subsequent events received before EOSE', async () => {
      const { rxNostr, server } = createTestRelay('ws://localhost:9002');
      const result = useReq({
        rxNostr,
        queryKey: ['useReq', 'streaming'],
        filters: [{ kinds: [1] }],
        operator: pipe(),
        initData: undefined
      });
      activate(result.status);

      const subId = await nextReqSubId(server);
      const first = fakeEvent();
      const second = fakeEvent();
      respondWithEvent(server, subId, first);
      await waitFor(result.data, (v) => v?.event.id === first.id);

      respondWithEvent(server, subId, second);
      const data = await waitFor(result.data, (v) => v?.event.id === second.id);
      expect(data?.event).toEqual(second);

      respondWithEose(server, subId);
      expect(await waitFor(result.status, (s) => s === 'success')).toBe('success');
    });

    it('settles the query when the REQ completes without emitting anything', async () => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      setQueryClientContext(queryClient);

      const { rxNostr, server } = createTestRelay('ws://localhost:9005');
      const queryKey = ['useReq', 'empty'];
      const result = useReq({
        rxNostr,
        queryKey,
        filters: [{ kinds: [1] }],
        // `latest()` scans without a seed, so a REQ that matches nothing
        // reaches EOSE having emitted no value at all.
        operator: pipe(latest()),
        initData: undefined
      });
      activate(result.status);
      activate(result.data);

      const subId = await nextReqSubId(server);
      respondWithEose(server, subId);

      expect(await waitFor(result.status, (s) => s === 'success')).toBe('success');
      // The local `status` store reaching 'success' isn't enough: the query
      // behind it must settle too, or it stays pending (and fetching) forever
      // while .status already claims success.
      await vi.waitFor(() => {
        expect(queryClient.getQueryState(queryKey)?.status).toBe('success');
      });
      expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('idle');
      expect(get(result.data)).toBeUndefined();
    });

    it('resolves with initData when the REQ completes without emitting anything', async () => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      setQueryClientContext(queryClient);

      const { rxNostr, server } = createTestRelay('ws://localhost:9006');
      const queryKey = ['useReq', 'empty-list'];
      const result = useReq<EventPacket[]>({
        rxNostr,
        queryKey,
        filters: [{ kinds: [1] }],
        // `scanArray()`'s `[]` seed is only surfaced once the source emits, so
        // this operator is just as silent as `latest()` on an empty result.
        operator: pipe(scanArray()),
        initData: []
      });
      activate(result.status);
      activate(result.data);

      const subId = await nextReqSubId(server);
      respondWithEose(server, subId);

      expect(await waitFor(result.status, (s) => s === 'success')).toBe('success');
      // Asserted against the cache rather than `.data`, which falls back to
      // `initData` while pending and so can't tell resolution apart from it.
      await vi.waitFor(() => {
        expect(queryClient.getQueryData(queryKey)).toEqual([]);
      });
      expect(get(result.data)).toEqual([]);
    });

    it('closes the REQ when the last subscriber leaves before the fetch settles', async () => {
      const { rxNostr, server } = createTestRelay('ws://localhost:9007');
      const result = useReq({
        rxNostr,
        queryKey: ['useReq', 'cancel'],
        filters: [{ kinds: [1] }],
        operator: pipe(),
        initData: undefined
      });
      const unsubscribe = activate(result.status);

      const subId = await nextReqSubId(server);

      // Dropping the only subscriber while the query is still fetching stands
      // in for a component unmounting before the relay reaches EOSE.
      unsubscribe();

      await vi.waitFor(() => {
        expect(server.messages.at(-1)).toEqual(['CLOSE', subId]);
      });
    });

    it('keeps events that arrive in the same batch as the first one', async () => {
      const { rxNostr, server } = createTestRelay('ws://localhost:9010');
      const result = useReq<EventPacket[]>({
        rxNostr,
        queryKey: ['useReq', 'batch'],
        filters: [{ kinds: [1] }],
        operator: pipe(scanArray()),
        initData: []
      });
      activate(result.status);
      activate(result.data);

      // Delivered without yielding, the way a relay flushing a backlog can
      // reach the client. The second and third would land in the cache before
      // the query settled and be overwritten by the value it resolved with.
      const subId = await nextReqSubId(server);
      const events = [fakeEvent(), fakeEvent(), fakeEvent()];
      for (const event of events) {
        respondWithEvent(server, subId, event);
      }
      respondWithEose(server, subId);

      const data = await waitFor(result.data, (v) => v.length === events.length);
      expect(data.map((p) => p.event)).toEqual(events);
      expect(await waitFor(result.status, (s) => s === 'success')).toBe('success');
    });

    it('sets .status to "error" and .error when the operator throws', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { rxNostr, server } = createTestRelay('ws://localhost:9003');
      const result = useReq({
        rxNostr,
        queryKey: ['useReq', 'error'],
        filters: [{ kinds: [1] }],
        operator: pipe(
          map(() => {
            throw new Error('boom');
          })
        ),
        initData: undefined
      });
      activate(result.status);

      const subId = await nextReqSubId(server);
      respondWithEvent(server, subId, fakeEvent());

      const status = await waitFor(result.status, (s) => s === 'error');
      expect(status).toBe('error');
      const error = await waitFor(result.error, (e) => e !== undefined);
      expect(error?.message).toBe('boom');
      expect(consoleError).toHaveBeenCalled();
    });

    it('clears .error when a retried request succeeds', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      setQueryClientContext(
        new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } })
      );

      const { rxNostr, server } = createTestRelay('ws://localhost:9008');
      let attempt = 0;
      const result = useReq<EventPacket>({
        rxNostr,
        queryKey: ['useReq', 'recovered'],
        filters: [{ kinds: [1] }],
        operator: map((packet: EventPacket) => {
          if (attempt === 1) {
            throw new Error('boom');
          }
          return packet;
        })
      });
      activate(result.status);
      activate(result.data);
      activate(result.error);

      attempt = 1;
      respondWithEvent(server, await nextReqSubId(server), fakeEvent());
      await waitFor(result.error, (e) => e !== undefined);

      attempt = 2;
      const retrySubId = await nextReqSubId(server);
      const event = fakeEvent();
      respondWithEvent(server, retrySubId, event);
      respondWithEose(server, retrySubId);

      expect((await waitFor(result.data, (v) => v !== undefined))?.event).toEqual(event);
      expect(await waitFor(result.status, (s) => s === 'success')).toBe('success');
      // The failed attempt's error must not outlive it.
      expect(get(result.error)).toBeUndefined();
      expect(consoleError).toHaveBeenCalled();
    });

    it('reports "error" as .status when the stream fails after the query resolved', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { rxNostr, server } = createTestRelay('ws://localhost:9009');
      let poisoned = false;
      const result = useReq<EventPacket>({
        rxNostr,
        queryKey: ['useReq', 'late-error'],
        filters: [{ kinds: [1] }],
        operator: map((packet: EventPacket) => {
          if (poisoned) {
            throw new Error('late boom');
          }
          return packet;
        })
      });
      activate(result.status);
      activate(result.data);
      activate(result.error);

      const subId = await nextReqSubId(server);
      respondWithEvent(server, subId, fakeEvent());
      await waitFor(result.data, (v) => v !== undefined);

      // The query has already resolved, so this failure can never reach it.
      // `.status` has to follow the local store or it would claim success
      // while `.error` is set.
      poisoned = true;
      respondWithEvent(server, subId, fakeEvent());

      expect(await waitFor(result.status, (s) => s === 'error')).toBe('error');
      expect(get(result.error)?.message).toBe('late boom');
      expect(consoleError).toHaveBeenCalled();
    });

    it('sends the REQ once a relay is there, after a call made without one', async () => {
      const { rxNostr, server } = createTestRelay('ws://localhost:9012');
      setQueryClientContext(
        new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } })
      );
      const opts = {
        rxNostr,
        queryKey: ['useReq', 'late-relay'],
        filters: [{ kinds: [1] }],
        operator: scanArray<EventPacket>(),
        initData: []
      };

      const relays = rxNostr.getDefaultRelays();
      rxNostr.setDefaultRelays([]);
      const before = useReq(opts);
      expect(get(before.data)).toEqual([]);
      expect(get(before.status)).toBe('success');

      rxNostr.setDefaultRelays(relays);
      const after = useReq(opts);
      activate(after.status);
      activate(after.data);

      const event = fakeEvent();
      respondWithEvent(server, await nextReqSubId(server), event);
      expect((await waitFor(after.data, (v) => v.length > 0))[0]?.event).toEqual(event);
    });

    it('asks nothing of a relay that is only written to, and settles', () => {
      const { rxNostr } = createTestRelay('ws://localhost:9013');
      rxNostr.setDefaultRelays([{ url: 'ws://localhost:9013', read: false, write: true }]);

      const result = useReq({
        rxNostr,
        queryKey: ['useReq', 'write-only'],
        filters: [{ kinds: [1] }],
        operator: pipe(),
        initData: undefined
      });

      expect(get(result.status)).toBe('success');
      expect(get(result.data)).toBeUndefined();
    });

    it('sends a REQ of its own for a refetch made before EOSE, and closes the first', async () => {
      const { rxNostr, server } = createTestRelay('ws://localhost:9014');
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      setQueryClientContext(queryClient);
      const queryKey = ['useReq', 'refetch-open'];
      const result = useReq({
        rxNostr,
        queryKey,
        filters: [{ kinds: [1] }],
        operator: scanArray<EventPacket>(),
        initData: []
      });
      activate(result.status);
      activate(result.data);

      const first = await nextReqSubId(server);
      const old = fakeEvent();
      respondWithEvent(server, first, old);
      await waitFor(result.data, (v) => v.length === 1);

      void queryClient.refetchQueries({ queryKey });
      const next = [await server.nextMessage, await server.nextMessage] as string[][];
      expect(next).toContainEqual(['CLOSE', first]);
      const second = next.find(([type]) => type === 'REQ')?.[1] ?? '';
      expect(second).not.toBe('');
      expect(second).not.toBe(first);

      // The relay answers the new REQ from the start, so nothing is lost, and
      // the closed one no longer reaches the entry.
      const fresh = fakeEvent();
      respondWithEvent(server, first, fakeEvent());
      respondWithEvent(server, second, old);
      respondWithEvent(server, second, fresh);
      respondWithEose(server, second);
      const data = await waitFor(result.data, (v) => v.length === 2);
      expect(data.map(({ event }) => event)).toEqual([old, fresh]);
    });

    it('never names two requests alike, even where the random numbers repeat', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const { rxNostr, server } = createTestRelay('ws://localhost:9015');
      for (const kind of [1, 7]) {
        activate(
          useReq({
            rxNostr,
            queryKey: ['useReq', 'names', kind],
            filters: [{ kinds: [kind] }],
            operator: pipe(),
            initData: undefined
          }).status
        );
      }

      const names = [await nextReqSubId(server), await nextReqSubId(server)];
      expect(new Set(names).size).toBe(2);
      vi.restoreAllMocks();
    });

    it('sends a REQ through a given req instead of creating a new oneshot req', async () => {
      const { rxNostr, server } = createTestRelay('ws://localhost:9004');
      const req = createRxForwardReq('given');
      const filters = [{ kinds: [1] }];

      const result = useReq({
        rxNostr,
        queryKey: ['useReq', 'req-reuse'],
        filters,
        operator: pipe(),
        req,
        initData: undefined
      });
      activate(result.status);
      activate(result.data);

      // Asserted against the relay rather than the req's own packet stream:
      // `emit()` reaching the req says nothing about a REQ being sent, which is
      // how this went unnoticed while no request was going out at all.
      const subId = await nextReqSubId(server);
      expect(subId).toBe('given:0');
      expect(server.messages.at(-1)).toEqual(['REQ', subId, filters[0]]);

      const event = fakeEvent();
      respondWithEvent(server, subId, event);
      expect((await waitFor(result.data, (v) => v !== undefined))?.event).toEqual(event);
    });

    it('keeps a given forward req open past EOSE', async () => {
      const { rxNostr, server } = createTestRelay('ws://localhost:9011');
      const result = useReq({
        rxNostr,
        queryKey: ['useReq', 'req-forward'],
        filters: [{ kinds: [1] }],
        operator: pipe(),
        req: createRxForwardReq('live'),
        initData: undefined
      });
      activate(result.status);
      activate(result.data);

      const subId = await nextReqSubId(server);
      respondWithEvent(server, subId, fakeEvent());
      await waitFor(result.data, (v) => v !== undefined);

      // The point of passing a forward req: EOSE ends the stored-events phase
      // but not the subscription.
      respondWithEose(server, subId);
      const live = fakeEvent();
      respondWithEvent(server, subId, live);

      const data = await waitFor(result.data, (v) => v?.event.id === live.id);
      expect(data?.event).toEqual(live);
    });
  });
});
