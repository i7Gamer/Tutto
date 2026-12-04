import { envLimitOr } from './envLimits';

const SOCKET_ATTEMPT_WINDOW_MS = 10_000;
const DEFAULT_ATTEMPTS_PER_ADDRESS = 30;
const MAX_TRACKED_SOCKET_ADDRESSES = 10_000;

export interface SocketAttemptBudgetOptions {
  windowMs: number;
  max: number;
  maxTrackedAddresses?: number;
  now?: () => number;
}

export const socketAttemptDefaults = (): SocketAttemptBudgetOptions => ({
  windowMs: SOCKET_ATTEMPT_WINDOW_MS,
  max: envLimitOr(process.env.SOCKET_CONN_LIMIT_MAX, DEFAULT_ATTEMPTS_PER_ADDRESS),
});

/** Fixed windows in insertion order. At capacity, forget only the oldest
 * pace window rather than refusing every new address. Active transport limits
 * are accounted separately and never evicted here. */
export const createSocketAddressAttemptBudget = ({
  windowMs,
  max,
  maxTrackedAddresses = MAX_TRACKED_SOCKET_ADDRESSES,
  now = () => performance.now(),
}: SocketAttemptBudgetOptions): ((address: string) => boolean) => {
  const windows = new Map<string, { end: number; count: number }>();
  return address => {
    const time = now();
    const prior = windows.get(address);
    if (prior && prior.end > time) {
      if (prior.count + 1 > max) return false;
      prior.count += 1;
      return true;
    }
    if (prior) windows.delete(address);
    if (windows.size >= maxTrackedAddresses) {
      const oldest = windows.keys().next();
      if (!oldest.done) windows.delete(oldest.value);
    }
    windows.set(address, { end: time + windowMs, count: 1 });
    return true;
  };
};

/** Each physical transport already paid for its first namespace connection.
 * Only later attaches on that transport spend this independent address budget. */
export const createSocketNamespaceAdmission = (options = socketAttemptDefaults()) => {
  const attached = new WeakSet<object>();
  const admitRenewal = createSocketAddressAttemptBudget(options);
  return (transport: object, address: string): boolean => {
    if (attached.has(transport)) return admitRenewal(address);
    attached.add(transport);
    return true;
  };
};
