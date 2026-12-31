/**
 * One operator runs a lane at a time, by a lease, as tea's claims (asks/claims.ts): a holder, when the lease runs out,
 * and a fence that goes up each time the lane changes hands.
 *
 *   claim    a lease no one holds, or one that ran out, or one already mine, is taken (or renewed). One another
 *            operator holds and that has not run out is refused, unless the owner takes it over, or starts a new lane
 *            on an issue whose last lane they closed: that lane's operator has nothing left to run.
 *   renew    while `next` runs code, its process renews the lease every third of its time, also beside a long command.
 *            A renewal that fails is tried again a third later. It only makes a lease longer that is still its own: it
 *            never takes a lane back. An agent's or a person's step leaves the lease held long enough for that step.
 *   lost     an operator that dies stops renewing. Once its lease runs out, the next operator takes the lane on its
 *            own: no take-over needed. One whose lease was taken keeps no event (`next` checks before each step, and
 *            before each event it keeps). One whose lease only ran out, with nobody on the lane, keeps the event of the
 *            step it is in, then stops.
 *   release  a lane that is over is let go at once.
 *
 * Pure: the store keeps the lease, and takes a new one only at the revision it was read at, so two claims never
 * both win.
 */
export type Lease = { readonly holder: string | null; readonly until: number; readonly fence: number };

/** How long a lease lives while code runs a step: renewed every third of it. */
export const CODE_TTL = 3 * 60_000;

/** How long it lives while an agent or a person has the step, and the operator waits on them. */
export const WAIT_TTL = 2 * 60 * 60_000;

/** Whether `lease` binds anyone but `id` at `at`. */
const heldByOther = (lease: Lease | null, id: string, at: number): lease is Lease & { readonly holder: string } =>
  lease !== null && lease.holder !== null && lease.holder !== id && lease.until > at;

/** The lease after `id` claims at `at` for `ttl`, or who holds it. Pure. */
export const claimOf = (
  lease: Lease | null,
  id: string,
  at: number,
  ttl: number,
  takeOver: boolean,
): { readonly lease: Lease } | { readonly held: string; readonly until: number } => {
  if (heldByOther(lease, id, at) && !takeOver) return { held: lease.holder, until: lease.until };
  const fence = lease === null ? 1 : lease.holder === id ? lease.fence : lease.fence + 1;
  return { lease: { holder: id, until: at + ttl, fence } };
};

/** Whether `lease` is still the one `id` got under `fence`, run out or not: nobody took or let go the lane since. Pure. */
export const isOwn = (lease: Lease | null, id: string, fence: number): lease is Lease =>
  lease !== null && lease.holder === id && lease.fence === fence;

/** Whether `id` still holds `lease` under `fence` at `at`. Pure. */
export const holds = (lease: Lease | null, id: string, fence: number, at: number): boolean =>
  isOwn(lease, id, fence) && lease.until > at;

/**
 * Why `id` no longer holds `lease` at `at`, in a person's words. Another holder took it over; otherwise its own lease
 * ran out or was let go. The same `id` with a lease that ran out is not a take-over: that operator stopped renewing,
 * for example while its machine slept or a usage limit held it. Pure.
 */
export const lostWhy = (lease: Lease | null, id: string, at: number): string =>
  lease !== null && lease.holder !== null && lease.holder !== id
    ? `operator ${lease.holder.slice(0, 8)} took it over`
    : lease !== null && lease.holder === id && lease.until <= at
      ? "its lease ran out while it was not renewed. If nothing else runs this lane, take it back: cirak operator --take-over"
      : "its lease ran out";
