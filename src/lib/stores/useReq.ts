/**
 * @license Apache-2.0
 * @copyright 2023 Akiomi Kamakura
 */

import { createQuery, useQueryClient } from '@tanstack/svelte-query';
import type { RxReq } from 'rx-nostr';
import { createRxOneshotReq } from 'rx-nostr';
import type { Subscription } from 'rxjs';
import { derived, readable, writable } from 'svelte/store';

import type { ReqResult, ReqStatus, UseReqOpts } from './types.js';

/**
 * How many requests this module has named.
 *
 * rx-nostr names one with a random number below a million, so two requests
 * open at once could draw the same name, and one of them was then dropped or
 * fed the other's events. Counting cannot repeat a name.
 */
let named = 0;

// TODO: Add throttling support
// TODO: Add timeout support
export function useReq<A>({
  rxNostr,
  queryKey,
  filters,
  operator,
  req,
  initData
}: UseReqOpts<A>): ReqResult<A> {
  const queryClient = useQueryClient();

  // A relay that is only written to never receives a REQ. With no relay to
  // read from, nothing is asked, so nothing goes into the cache either: a
  // cached "no events" would stand in for the request once a relay is added.
  if (Object.keys(rxNostr.getDefaultRelays({ filter: 'read-all' })).length === 0) {
    return {
      data: readable<A>(initData),
      status: readable('success'),
      error: readable()
    };
  }

  const status = writable<ReqStatus>('loading');
  const error = writable<Error | undefined>();

  // The subscription of the latest attempt.
  let current: Subscription | undefined;

  const query = createQuery<A, Error>({
    queryKey,
    queryFn: ({ signal }) => {
      // Every attempt starts from a clean slate. These stores outlive a single
      // fetch, so without this a retry or refetch that succeeds still reports
      // the previous attempt's failure.
      status.set('loading');
      error.set(undefined);

      // The last attempt can still be open here: it resolves on its first
      // event, and its REQ stays until EOSE. Left alone, it would go on writing
      // to the entry this attempt fills.
      current?.unsubscribe();

      // Each attempt has a REQ of its own. rx-nostr drops one whose name is
      // still in use on the connection, so an attempt that took the last one's
      // name could reach no relay. A oneshot req carries its filters from the
      // start; a caller-supplied req is emitted to further down, once something
      // is listening.
      named += 1;
      const attempt: RxReq =
        req ?? createRxOneshotReq({ filters, rxReqId: `nosvelte-${String(named)}` });
      const obs = rxNostr.use(attempt).pipe(operator);

      return new Promise<A>((resolve, reject) => {
        let fulfilled = false;
        let latest: A;

        const subscription = obs.subscribe({
          next: (v) => {
            latest = v;

            if (fulfilled) {
              queryClient.setQueryData(queryKey, v);
            } else {
              fulfilled = true;
              // Resolving synchronously would pin the query to this first
              // value: anything the relays deliver in the same task reaches
              // `setQueryData()` before the resolution is processed, and is
              // then overwritten by it. Deferring to a microtask lets the whole
              // batch land first.
              queueMicrotask(() => resolve(latest));
            }
          },
          complete: () => {
            status.set('success');

            // A REQ that matches nothing completes on EOSE without ever
            // emitting: `latest()` scans without a seed and `scanArray()`'s
            // seed only surfaces once the source emits. Resolving here keeps
            // the query from staying pending forever, which would otherwise
            // leave `.status` reporting 'success' while `.data` never
            // settles. TanStack Query rejects `undefined` as query data, so
            // `null` stands in for "completed with no events" and is mapped
            // back to `initData` below.
            if (!fulfilled) {
              resolve((initData ?? null) as A);
              fulfilled = true;
            }
          },
          error: (e) => {
            console.error(e);
            status.set('error');
            error.set(e);

            if (!fulfilled) {
              reject(e);
              fulfilled = true;
            }
          }
        });

        current = subscription;

        // Reading `signal` opts this query into cancellation: when its last
        // observer goes away while the fetch is still in flight — a component
        // unmounting before the relays reach EOSE, or an explicit
        // `cancelQueries()` — the REQ is closed instead of being left open.
        signal.addEventListener('abort', () => subscription.unsubscribe());

        // Only now is there anything listening. Emitting when `useReq()` was
        // called happened before this subscription existed, so a forward req
        // dropped the filters on the floor and no REQ was ever sent.
        req?.emit(filters);
      });
    }
  });

  return {
    // `createQuery()`'s store emits synchronously on subscribe, so `derived()`'s
    // initial value is replaced by `$query.data` right away — including while
    // the query is still pending, when that data is `undefined`. Falling back
    // to `initData` makes it the value seen throughout a request, not just
    // before the first emission, and maps the `null` resolved above back to it.
    data: derived(query, ($query) => ($query.data ?? initData) as A, initData),
    status: derived([query, status], ([$query, $status]) => {
      // The local store wins when it holds an error: a stream that fails after
      // the query already resolved can't move `$query` off 'success', and
      // reporting success next to a set `.error` is a state consumers can't
      // make sense of.
      if ($status === 'error') {
        return 'error';
      } else if ($query.isSuccess) {
        return 'success';
      } else if ($query.isError) {
        return 'error';
      } else {
        return $status;
      }
    }),
    error: derived([query, error], ([$query, $error]) => {
      if ($query.isError) {
        return $query.error;
      } else {
        return $error as Error;
      }
    })
  };
}
