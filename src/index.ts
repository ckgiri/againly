/**
 * againly - retry async functions with exponential backoff, jitter, per-attempt timeouts,
 * a total time budget and AbortSignal support. Zero dependencies.
 */

/** Largest delay `setTimeout` can hold (about 24.8 days). Longer delays are clamped to this. */
const MAX_TIMER = 2_147_483_647;

const STOP: unique symbol = Symbol.for('againly.StopError');

/** Passed to your function on every attempt. */
export interface AttemptContext {
  /** Attempt number, starting at 1. */
  readonly attempt: number;
  /** Retries still available after this attempt (`Infinity` with `retries: Infinity`). */
  readonly retriesLeft: number;
  /** Milliseconds since `againly()` was called. */
  readonly elapsed: number;
  /**
   * Aborted when this attempt times out, the total `maxTime` runs out, or the `signal` you
   * passed is aborted. Pass it to `fetch()` and friends so a stuck attempt is really cancelled.
   */
  readonly signal: AbortSignal;
  /**
   * Stop retrying right away. `againly()` rejects with `reason` if it is an Error (or any
   * non-string value), otherwise with a `StopError`. Throws, so code after it does not run.
   */
  bail(reason?: unknown): never;
}

/** Passed to `shouldRetry` and `delay` after a failed attempt. */
export interface FailureContext {
  /** The attempt that just failed, starting at 1. */
  readonly attempt: number;
  /** Retries still available (at least 1 when these hooks are called). */
  readonly retriesLeft: number;
  /** Milliseconds since `againly()` was called. */
  readonly elapsed: number;
}

/** Passed to `onRetry`. */
export interface RetryContext extends FailureContext {
  /** Milliseconds `againly` will wait before the next attempt. */
  readonly delay: number;
}

export type Jitter = 'full' | 'equal' | 'none';

export interface AgainlyOptions {
  /** How many times to retry after the first attempt. `0` means try once. Default `3` (4 attempts). */
  retries?: number;
  /** Delay before the first retry, in ms (before jitter). Default `200`. */
  minDelay?: number;
  /** Upper limit for any backoff delay, in ms (before jitter). Default `30000`. */
  maxDelay?: number;
  /** Each retry waits `factor` times longer than the one before. Default `2`. */
  factor?: number;
  /**
   * Randomise delays so many clients do not retry at the same moment.
   * - `'full'` (default): random between 0 and the backoff delay
   * - `'equal'`: random between half and all of the backoff delay
   * - `'none'` / `false`: exact backoff delays
   *
   * `true` means `'full'`.
   */
  jitter?: Jitter | boolean;
  /**
   * Choose the delay yourself, e.g. from a `Retry-After` header. Return a number of ms, or
   * `undefined` to use the normal backoff. The value is used as is (no jitter, no `maxDelay`).
   */
  delay?: (error: unknown, ctx: FailureContext) => number | undefined | void;
  /**
   * Time limit for each attempt, in ms. When it runs out the attempt's `signal` is aborted and
   * the attempt fails with a `TimeoutError` (which is retried like any other error). Default: none.
   */
  timeout?: number;
  /**
   * Time limit for the whole operation (all attempts and delays), in ms. A running attempt is
   * aborted when it runs out, and no retry is started that could not begin in time. Default: none.
   */
  maxTime?: number;
  /** Abort everything. `againly()` then rejects with `signal.reason`. */
  signal?: AbortSignal;
  /**
   * Return `false` (or a promise of `false`) to stop retrying this error. `againly()` then
   * rejects with a `RetryError` whose `cause` is the error. Not called once retries run out.
   */
  shouldRetry?: (error: unknown, ctx: FailureContext) => boolean | PromiseLike<boolean>;
  /** Called before waiting for each retry. May return a promise, which is awaited. */
  onRetry?: (error: unknown, ctx: RetryContext) => void | PromiseLike<void>;
}

export type RetryErrorReason = 'retries' | 'shouldRetry' | 'maxTime';

/** Thrown when `againly` gives up. `cause` is the last error, `attempts` how many attempts ran. */
export class RetryError extends Error {
  override name = 'RetryError';
  /** The error from the last attempt, exactly as thrown (it may not be an Error). */
  override readonly cause: unknown;
  /** How many attempts were made. */
  readonly attempts: number;
  /**
   * Why retrying stopped: `'retries'` (all retries used), `'shouldRetry'` (it returned false)
   * or `'maxTime'` (the time budget ran out).
   */
  readonly reason: RetryErrorReason;

  constructor(cause: unknown, attempts: number, reason: RetryErrorReason) {
    const why = reason === 'shouldRetry' ? 'not retryable' : reason === 'maxTime' ? 'time budget used up' : 'out of retries';
    super(`againly: gave up after ${attempts} attempt${attempts === 1 ? '' : 's'} (${why}): ${describe(cause)}`);
    this.cause = cause;
    this.attempts = attempts;
    this.reason = reason;
  }
}

/** An attempt took longer than `timeout` (or the rest of `maxTime`). */
export class TimeoutError extends Error {
  override name = 'TimeoutError';
  /** The time limit that ran out, in ms. */
  readonly timeout: number;

  constructor(timeout: number) {
    super(`againly: attempt timed out after ${timeout}ms`);
    this.timeout = timeout;
  }
}

/**
 * Throw this from your function to stop retrying (the same as calling `ctx.bail()`).
 * `new StopError(err)` makes `againly()` reject with `err`; `new StopError('message')` makes it
 * reject with the StopError itself.
 */
export class StopError extends Error {
  override name = 'StopError';

  constructor(reason?: unknown) {
    super(
      typeof reason === 'string'
        ? reason
        : reason instanceof Error
          ? reason.message
          : reason === undefined
            ? 'againly: stopped'
            : `againly: stopped: ${describe(reason)}`,
    );
    if (typeof reason !== 'string' && reason !== undefined) this.cause = reason;
  }
}
// A shared symbol (not just instanceof) so a StopError from another copy of againly still works.
Object.defineProperty(StopError.prototype, STOP, { value: true });

function isStop(e: unknown): e is StopError {
  return typeof e === 'object' && e !== null && (e as { [STOP]?: unknown })[STOP] === true;
}

function describe(value: unknown): string {
  if (value instanceof Error) return value.message || value.name;
  try {
    return typeof value === 'string' ? value : String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

interface Settings {
  retries: number;
  minDelay: number;
  maxDelay: number;
  factor: number;
  jitter: Jitter;
  timeout: number;
  maxTime: number;
}

function check(name: string, value: unknown, fallback: number, min: number, allowInfinity: boolean, integer = false): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    Number.isNaN(value) ||
    value < min ||
    (!allowInfinity && value === Infinity) ||
    (integer && value !== Infinity && !Number.isInteger(value))
  ) {
    const kind = integer ? 'an integer' : 'a number';
    throw new RangeError(`againly: ${name} must be ${kind} >= ${min}${allowInfinity ? ' (or Infinity)' : ''}, got ${describe(value)}`);
  }
  return value;
}

function settings(o: AgainlyOptions): Settings {
  if (o === null || typeof o !== 'object') throw new TypeError('againly: options must be an object');
  let jitter: Jitter;
  if (o.jitter === undefined || o.jitter === true) jitter = 'full';
  else if (o.jitter === false) jitter = 'none';
  else if (o.jitter === 'full' || o.jitter === 'equal' || o.jitter === 'none') jitter = o.jitter;
  else throw new TypeError(`againly: jitter must be 'full', 'equal', 'none' or a boolean, got ${describe(o.jitter)}`);
  for (const k of ['delay', 'shouldRetry', 'onRetry'] as const) {
    if (o[k] !== undefined && typeof o[k] !== 'function') throw new TypeError(`againly: ${k} must be a function`);
  }
  const s: Settings = {
    retries: check('retries', o.retries, 3, 0, true, true),
    minDelay: check('minDelay', o.minDelay, 200, 0, false),
    maxDelay: check('maxDelay', o.maxDelay, 30_000, 0, true),
    factor: check('factor', o.factor, 2, 1, false),
    jitter,
    timeout: check('timeout', o.timeout, Infinity, Number.MIN_VALUE, true),
    maxTime: check('maxTime', o.maxTime, Infinity, Number.MIN_VALUE, true),
  };
  return s;
}

function backoff(s: Settings, attempt: number): number {
  const base = Math.min(s.maxDelay, s.minDelay * Math.pow(s.factor, attempt - 1), MAX_TIMER);
  if (s.jitter === 'full') return Math.round(Math.random() * base);
  if (s.jitter === 'equal') return Math.round(base / 2 + (Math.random() * base) / 2);
  return Math.round(base);
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function bail(reason?: unknown): never {
  throw new StopError(reason);
}

/** Run one attempt with its own AbortSignal, time limit and external abort handling. */
function attemptOnce<T>(
  fn: (ctx: AttemptContext) => T | PromiseLike<T>,
  base: Omit<AttemptContext, 'signal' | 'bail'>,
  limit: number,
  outer: AbortSignal | undefined,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (ok: boolean, value: unknown) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      outer?.removeEventListener('abort', onAbort);
      if (ok) resolve(value as T);
      else reject(value);
    };
    const onAbort = () => {
      controller.abort(outer!.reason);
      settle(false, outer!.reason);
    };
    outer?.addEventListener('abort', onAbort, { once: true });
    if (limit !== Infinity) {
      timer = setTimeout(() => {
        const error = new TimeoutError(limit);
        controller.abort(error);
        settle(false, error);
      }, Math.min(limit, MAX_TIMER));
    }
    let result: T | PromiseLike<T>;
    try {
      result = fn({ ...base, signal: controller.signal, bail });
    } catch (error) {
      settle(false, error);
      return;
    }
    // Always attach handlers, so a late rejection after a timeout is never "unhandled".
    Promise.resolve(result).then(
      (value) => settle(true, value),
      (error) => settle(false, error),
    );
  });
}

/**
 * Call `fn` until it succeeds, waiting longer between each try.
 *
 * ```ts
 * const user = await againly(async ({ signal }) => {
 *   const res = await fetch('/api/user', { signal })
 *   if (!res.ok) throw new Error(`HTTP ${res.status}`) // fetch does not reject on 500s
 *   return res.json()
 * }, { retries: 5, timeout: 2000 })
 * ```
 *
 * Rejects with a `RetryError` (the last error is its `cause`) when it gives up, with the
 * `signal`'s reason when aborted, or with your error when you `bail()` / throw a `StopError`.
 */
export async function againly<T>(fn: (ctx: AttemptContext) => T | PromiseLike<T>, options: AgainlyOptions = {}): Promise<T> {
  if (typeof fn !== 'function') throw new TypeError('againly: fn must be a function');
  const s = settings(options);
  const { signal, shouldRetry, onRetry, delay } = options;
  if (signal !== undefined && !(signal && typeof signal.addEventListener === 'function' && 'aborted' in signal)) {
    throw new TypeError('againly: signal must be an AbortSignal');
  }
  const start = Date.now();
  const elapsed = () => Date.now() - start;
  const abortCheck = () => {
    if (signal?.aborted) throw signal.reason;
  };

  for (let attempt = 1; ; attempt++) {
    abortCheck();
    const retriesLeft = s.retries - (attempt - 1);
    const spent = elapsed();
    const limit = Math.min(s.timeout, Math.max(s.maxTime - spent, 0));
    let error: unknown;
    try {
      return await attemptOnce(fn, { attempt, retriesLeft, elapsed: spent }, limit, signal);
    } catch (e) {
      error = e;
    }
    abortCheck();
    if (isStop(error)) throw error.cause !== undefined ? error.cause : error;

    if (retriesLeft <= 0) throw new RetryError(error, attempt, 'retries');
    if (elapsed() >= s.maxTime) throw new RetryError(error, attempt, 'maxTime');

    const failure: FailureContext = { attempt, retriesLeft, elapsed: elapsed() };
    if (shouldRetry && !(await shouldRetry(error, failure))) throw new RetryError(error, attempt, 'shouldRetry');
    abortCheck();

    const custom = delay?.(error, failure);
    let wait: number;
    if (custom === undefined || custom === null) {
      wait = backoff(s, attempt);
    } else if (typeof custom !== 'number' || Number.isNaN(custom) || custom < 0) {
      throw new RangeError(`againly: delay() must return a number >= 0 or undefined, got ${describe(custom)}`);
    } else {
      wait = Math.min(custom, MAX_TIMER);
    }
    if (s.maxTime !== Infinity && elapsed() + wait >= s.maxTime) throw new RetryError(error, attempt, 'maxTime');

    if (onRetry) await onRetry(error, { ...failure, elapsed: elapsed(), delay: wait });
    // Always go through a timer, even for 0ms, so a failing loop still yields to the event loop.
    await sleep(wait, signal);
  }
}

/**
 * Make a retrying version of `fn`. Each call retries independently with the same options.
 *
 * ```ts
 * const getUser = wrap((id: string) => api.get(`/users/${id}`), { retries: 3 })
 * await getUser('42')
 * ```
 */
export function wrap<A extends unknown[], R, This = unknown>(
  fn: (this: This, ...args: A) => R,
  options?: AgainlyOptions,
): (this: This, ...args: A) => Promise<Awaited<R>> {
  if (typeof fn !== 'function') throw new TypeError('againly: fn must be a function');
  return function (this: This, ...args: A) {
    return againly(() => fn.apply(this, args) as Awaited<R> | PromiseLike<Awaited<R>>, options);
  };
}

type Againly = typeof againly & {
  againly: typeof againly;
  wrap: typeof wrap;
  RetryError: typeof RetryError;
  TimeoutError: typeof TimeoutError;
  StopError: typeof StopError;
};

/** `againly(fn, options)` retries `fn`. Everything else is also available as a property. */
const defaultExport: Againly = Object.assign(
  <T>(fn: (ctx: AttemptContext) => T | PromiseLike<T>, options?: AgainlyOptions) => againly(fn, options),
  { againly, wrap, RetryError, TimeoutError, StopError },
);

export default defaultExport;
