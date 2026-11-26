import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import againlyDefault, {
  againly,
  wrap,
  RetryError,
  TimeoutError,
  StopError,
  type AttemptContext,
  type FailureContext,
  type RetryContext,
} from '../src/index';

/** Track a promise's outcome without leaving an unhandled rejection around. */
function track<T>(p: Promise<T>) {
  const r: { done: boolean; ok: boolean; value?: T; error?: unknown } = { done: false, ok: false };
  p.then(
    (v) => Object.assign(r, { done: true, ok: true, value: v }),
    (e) => Object.assign(r, { done: true, ok: false, error: e }),
  );
  return r;
}

/** A function that fails `n` times, then returns `value`. */
function failTimes<T>(n: number, value: T, error: unknown = new Error('boom')) {
  return vi.fn(async (_ctx: AttemptContext) => {
    if (n-- > 0) throw error;
    return value;
  });
}

const never = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('basics', () => {
  it('returns the result of the first successful attempt', async () => {
    const fn = vi.fn(async () => 42);
    await expect(againly(fn)).resolves.toBe(42);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('accepts sync functions and plain values', async () => {
    await expect(againly(() => 'sync')).resolves.toBe('sync');
  });

  it('passes a context to fn', async () => {
    const seen: AttemptContext[] = [];
    const fn = vi.fn(async (ctx: AttemptContext) => {
      seen.push(ctx);
      if (ctx.attempt < 3) throw new Error('x');
      return ctx.attempt;
    });
    const r = track(againly(fn, { jitter: 'none', minDelay: 100 }));
    await vi.runAllTimersAsync();
    expect(r.value).toBe(3);
    expect(seen.map((c) => c.attempt)).toEqual([1, 2, 3]);
    expect(seen.map((c) => c.retriesLeft)).toEqual([3, 2, 1]);
    expect(seen.map((c) => c.elapsed)).toEqual([0, 100, 300]);
    for (const c of seen) {
      expect(c.signal).toBeInstanceOf(AbortSignal);
      expect(c.signal.aborted).toBe(false);
      expect(typeof c.bail).toBe('function');
    }
    // every attempt gets its own signal
    expect(new Set(seen.map((c) => c.signal)).size).toBe(3);
  });

  it('retries until it succeeds', async () => {
    const fn = failTimes(2, 'ok');
    const r = track(againly(fn));
    await vi.runAllTimersAsync();
    expect(r.ok).toBe(true);
    expect(r.value).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('counts synchronous throws as failures', async () => {
    let n = 0;
    const r = track(
      againly(() => {
        if (n++ === 0) throw new Error('sync');
        return 'second';
      }),
    );
    await vi.runAllTimersAsync();
    expect(r.value).toBe('second');
  });

  it('defaults to 3 retries (4 attempts) and then throws a RetryError', async () => {
    const last = new Error('last');
    let n = 0;
    const fn = vi.fn(async () => {
      n++;
      throw n === 4 ? last : new Error(`fail ${n}`);
    });
    const r = track(againly(fn));
    await vi.runAllTimersAsync();
    expect(fn).toHaveBeenCalledTimes(4);
    expect(r.error).toBeInstanceOf(RetryError);
    expect(r.error).toBeInstanceOf(Error);
    const e = r.error as RetryError;
    expect(e.name).toBe('RetryError');
    expect(e.cause).toBe(last);
    expect(e.attempts).toBe(4);
    expect(e.reason).toBe('retries');
    expect(e.message).toBe('againly: gave up after 4 attempts (out of retries): last');
  });

  it('retries: 0 tries exactly once', async () => {
    const fn = failTimes(1, 'never');
    const r = track(againly(fn, { retries: 0 }));
    await vi.runAllTimersAsync();
    expect(fn).toHaveBeenCalledTimes(1);
    expect((r.error as RetryError).attempts).toBe(1);
    expect((r.error as RetryError).message).toContain('after 1 attempt (');
  });

  it('retries: Infinity keeps going until success', async () => {
    const fn = failTimes(50, 'done');
    const r = track(againly(fn, { retries: Infinity, minDelay: 1, maxDelay: 1 }));
    await vi.runAllTimersAsync();
    expect(r.value).toBe('done');
    expect(fn).toHaveBeenCalledTimes(51);
    expect(fn.mock.calls[0]![0].retriesLeft).toBe(Infinity);
  });

  it('does not run the next attempt synchronously, even with a 0ms delay', async () => {
    const fn = failTimes(1, 'ok');
    const r = track(againly(fn, { minDelay: 0 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(r.value).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not abort the attempt signal after success', async () => {
    let signal: AbortSignal | undefined;
    await againly(({ signal: s }) => {
      signal = s;
      return 1;
    }, { timeout: 1000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(signal!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('non-Error throws', () => {
  it.each([
    ['a string', 'nope', 'nope'],
    ['a number', 404, '404'],
    ['undefined', undefined, 'undefined'],
    ['null', null, 'null'],
    ['a plain object', { code: 'E' }, '[object Object]'],
  ])('keeps %s as the cause', async (_label, thrown, text) => {
    const r = track(againly(() => Promise.reject(thrown), { retries: 1 }));
    await vi.runAllTimersAsync();
    const e = r.error as RetryError;
    expect(e).toBeInstanceOf(RetryError);
    expect(e.cause).toBe(thrown);
    expect(e.message).toContain(`: ${text}`);
  });

  it('survives values whose toString throws', async () => {
    const evil = Object.create(null);
    const r = track(againly(() => Promise.reject(evil), { retries: 0 }));
    await vi.runAllTimersAsync();
    expect((r.error as RetryError).cause).toBe(evil);
    expect((r.error as RetryError).message).toContain('[object Object]');
  });

  it('handles symbols', async () => {
    const sym = Symbol('s');
    const r = track(againly(() => Promise.reject(sym), { retries: 0 }));
    await vi.runAllTimersAsync();
    expect((r.error as RetryError).message).toContain('Symbol(s)');
  });

  it('uses the error name when the message is empty', async () => {
    const r = track(againly(() => Promise.reject(new TypeError()), { retries: 0 }));
    await vi.runAllTimersAsync();
    expect((r.error as RetryError).message).toMatch(/: TypeError$/);
  });
});

describe('backoff', () => {
  async function delays(options: Parameters<typeof againly>[1], failures = 5) {
    const seen: number[] = [];
    const r = track(
      againly(failTimes(failures, 'ok'), { retries: failures, ...options, onRetry: (_e, ctx) => void seen.push(ctx.delay) }),
    );
    await vi.runAllTimersAsync();
    expect(r.ok).toBe(true);
    return seen;
  }

  it('doubles from 200ms by default (without jitter)', async () => {
    expect(await delays({ jitter: 'none' })).toEqual([200, 400, 800, 1600, 3200]);
  });

  it('respects minDelay, factor and maxDelay', async () => {
    expect(await delays({ jitter: 'none', minDelay: 100, factor: 3, maxDelay: 1000 })).toEqual([100, 300, 900, 1000, 1000]);
  });

  it('caps at 30s by default', async () => {
    expect(await delays({ jitter: false, minDelay: 10_000 }, 3)).toEqual([10_000, 20_000, 30_000]);
  });

  it('factor 1 gives a constant delay', async () => {
    expect(await delays({ jitter: 'none', minDelay: 50, factor: 1 }, 3)).toEqual([50, 50, 50]);
  });

  it('minDelay 0 retries without waiting', async () => {
    expect(await delays({ jitter: 'none', minDelay: 0 }, 3)).toEqual([0, 0, 0]);
  });

  it('actually waits for the delay', async () => {
    const fn = failTimes(1, 'ok');
    const r = track(againly(fn, { jitter: 'none', minDelay: 1000 }));
    await vi.advanceTimersByTimeAsync(999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(r.value).toBe('ok');
  });

  it("uses full jitter by default: random between 0 and the delay", async () => {
    const random = vi.spyOn(Math, 'random');
    random.mockReturnValue(0.5);
    expect(await delays({}, 3)).toEqual([100, 200, 400]);
    random.mockReturnValue(0);
    expect(await delays({ jitter: true }, 2)).toEqual([0, 0]);
    random.mockReturnValue(0.999999);
    expect(await delays({ jitter: 'full' }, 2)).toEqual([200, 400]);
  });

  it("equal jitter stays between half and all of the delay", async () => {
    const random = vi.spyOn(Math, 'random');
    random.mockReturnValue(0);
    expect(await delays({ jitter: 'equal' }, 3)).toEqual([100, 200, 400]);
    random.mockReturnValue(0.5);
    expect(await delays({ jitter: 'equal' }, 3)).toEqual([150, 300, 600]);
  });

  it('jitter with real randomness stays in range', async () => {
    const seen = await delays({ jitter: 'full', minDelay: 1000, maxDelay: 1000 }, 50);
    for (const d of seen) {
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(1000);
    }
    expect(new Set(seen).size).toBeGreaterThan(1);
  });

  it('does not overflow with maxDelay: Infinity and many retries', async () => {
    const seen = await delays({ jitter: 'none', minDelay: 1, maxDelay: Infinity }, 40);
    expect(seen.at(-1)).toBe(2_147_483_647);
    expect(seen.every(Number.isFinite)).toBe(true);
  });

  it('delay() overrides the backoff, undefined falls back to it', async () => {
    const delay = vi.fn((_e: unknown, ctx: FailureContext) => (ctx.attempt === 2 ? undefined : 5000));
    expect(await delays({ jitter: 'none', delay }, 3)).toEqual([5000, 400, 5000]);
    expect(delay).toHaveBeenCalledTimes(3);
    expect(delay.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect(delay.mock.calls[0]![1]).toMatchObject({ attempt: 1, retriesLeft: 3 });
  });

  it('delay() can read the error (e.g. Retry-After)', async () => {
    class RateLimited extends Error {
      constructor(readonly retryAfter: number) {
        super('429');
      }
    }
    const fn = vi.fn(async (ctx: AttemptContext) => {
      if (ctx.attempt === 1) throw new RateLimited(7);
      return 'ok';
    });
    const r = track(againly(fn, { delay: (e) => (e instanceof RateLimited ? e.retryAfter * 1000 : undefined) }));
    await vi.advanceTimersByTimeAsync(6999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.value).toBe('ok');
  });

  it('delay() values are not capped by maxDelay but are capped at the timer limit', async () => {
    expect(await delays({ maxDelay: 10, delay: () => 50 }, 1)).toEqual([50]);
    expect(await delays({ delay: () => 1e12 }, 1)).toEqual([2_147_483_647]);
  });

  it('rejects when delay() returns something invalid', async () => {
    for (const bad of [-1, NaN, '100']) {
      const r = track(againly(failTimes(1, 'ok'), { delay: () => bad as number }));
      await vi.runAllTimersAsync();
      expect(r.error).toBeInstanceOf(RangeError);
      expect((r.error as Error).message).toContain('delay() must return');
    }
  });
});

describe('timeout (per attempt)', () => {
  it('fails a slow attempt with a TimeoutError and aborts its signal', async () => {
    const signals: AbortSignal[] = [];
    const fn = vi.fn((ctx: AttemptContext) => {
      signals.push(ctx.signal);
      return never();
    });
    const r = track(againly(fn, { timeout: 1000, retries: 1, jitter: 'none', minDelay: 100 }));
    await vi.advanceTimersByTimeAsync(999);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[0]!.reason).toBeInstanceOf(TimeoutError);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    const e = r.error as RetryError;
    expect(e).toBeInstanceOf(RetryError);
    expect(e.cause).toBeInstanceOf(TimeoutError);
    expect((e.cause as TimeoutError).timeout).toBe(1000);
    expect((e.cause as TimeoutError).name).toBe('TimeoutError');
    expect((e.cause as TimeoutError).message).toBe('againly: attempt timed out after 1000ms');
    expect(e.attempts).toBe(2);
  });

  it('retries after a timeout and can then succeed', async () => {
    const fn = vi.fn(async (ctx: AttemptContext) => (ctx.attempt === 1 ? never() : 'fast'));
    const r = track(againly(fn, { timeout: 500 }));
    await vi.runAllTimersAsync();
    expect(r.value).toBe('fast');
  });

  it('ignores a late result or rejection from a timed-out attempt', async () => {
    let rejectLate!: (e: unknown) => void;
    let resolveLate!: (v: string) => void;
    const fn = vi.fn((ctx: AttemptContext) => {
      if (ctx.attempt === 1) return new Promise<string>((_, rej) => (rejectLate = rej));
      if (ctx.attempt === 2) return new Promise<string>((res) => (resolveLate = res));
      return 'third';
    });
    const r = track(againly(fn, { timeout: 100, jitter: 'none', minDelay: 10 }));
    await vi.advanceTimersByTimeAsync(110);
    rejectLate(new Error('late')); // must not cause an unhandled rejection
    await vi.advanceTimersByTimeAsync(110);
    resolveLate('too late');
    await vi.runAllTimersAsync();
    expect(r.value).toBe('third');
  });

  it('clears the timer when the attempt finishes in time', async () => {
    await againly(async () => 'quick', { timeout: 10_000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('timeout: Infinity means no timeout', async () => {
    const r = track(againly(() => never(), { timeout: Infinity }));
    await vi.advanceTimersByTimeAsync(1e9);
    expect(r.done).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('maxTime (total budget)', () => {
  it('aborts a running attempt when the budget runs out', async () => {
    let signal!: AbortSignal;
    const r = track(
      againly(
        (ctx) => {
          signal = ctx.signal;
          return never();
        },
        { maxTime: 2000 },
      ),
    );
    await vi.advanceTimersByTimeAsync(1999);
    expect(r.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    const e = r.error as RetryError;
    expect(e.reason).toBe('maxTime');
    expect(e.cause).toBeInstanceOf(TimeoutError);
    expect((e.cause as TimeoutError).timeout).toBe(2000);
  });

  it('uses the smaller of timeout and the remaining budget', async () => {
    const timeouts: number[] = [];
    const r = track(
      againly(() => never(), {
        timeout: 1000,
        maxTime: 2500,
        jitter: 'none',
        minDelay: 100,
        retries: 10,
        onRetry: (e) => void timeouts.push((e as TimeoutError).timeout),
      }),
    );
    await vi.runAllTimersAsync();
    // attempt 1: 0-1000, wait 100, attempt 2: 1100-2100, wait 200 would end at 2300 < 2500,
    // attempt 3 gets the remaining 200ms
    expect(timeouts).toEqual([1000, 1000]);
    const e = r.error as RetryError;
    expect(e.reason).toBe('maxTime');
    expect(e.attempts).toBe(3);
    expect((e.cause as TimeoutError).timeout).toBe(200);
  });

  it('does not start a retry whose delay would run past the budget', async () => {
    const fn = vi.fn(async () => {
      throw new Error('x');
    });
    const onRetry = vi.fn();
    const r = track(againly(fn, { maxTime: 1000, minDelay: 600, jitter: 'none', retries: 10, onRetry }));
    await vi.runAllTimersAsync();
    // attempt 1 at 0, waits 600, attempt 2 at 600, next wait 1200 would end past 1000
    expect(fn).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect((r.error as RetryError).reason).toBe('maxTime');
    expect(((r.error as RetryError).cause as Error).message).toBe('x');
  });

  it('retries out before the budget gives reason "retries"', async () => {
    const r = track(againly(failTimes(10, 'x'), { maxTime: 60_000, retries: 1 }));
    await vi.runAllTimersAsync();
    expect((r.error as RetryError).reason).toBe('retries');
  });
});

describe('signal', () => {
  it('does not call fn if the signal is already aborted', async () => {
    const fn = vi.fn();
    const ac = new AbortController();
    ac.abort(new Error('stop'));
    await expect(againly(fn, { signal: ac.signal })).rejects.toThrow('stop');
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects right away with the reason when aborted during an attempt', async () => {
    const ac = new AbortController();
    let attemptSignal!: AbortSignal;
    const r = track(
      againly(
        (ctx) => {
          attemptSignal = ctx.signal;
          return never();
        },
        { signal: ac.signal },
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    const reason = new Error('user cancelled');
    ac.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.error).toBe(reason);
    expect(attemptSignal.aborted).toBe(true);
    expect(attemptSignal.reason).toBe(reason);
  });

  it('uses the default AbortError reason', async () => {
    const ac = new AbortController();
    const r = track(againly(() => never(), { signal: ac.signal }));
    ac.abort();
    await vi.runAllTimersAsync();
    expect((r.error as DOMException).name).toBe('AbortError');
  });

  it('stops waiting when aborted during a delay', async () => {
    const ac = new AbortController();
    const fn = failTimes(10, 'x');
    const r = track(againly(fn, { signal: ac.signal, minDelay: 10_000, jitter: 'none' }));
    await vi.advanceTimersByTimeAsync(100);
    expect(fn).toHaveBeenCalledTimes(1);
    ac.abort('bye');
    await vi.advanceTimersByTimeAsync(0);
    expect(r.error).toBe('bye');
    await vi.runAllTimersAsync();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the abort reason wins over the attempt error', async () => {
    const ac = new AbortController();
    const r = track(
      againly(
        async () => {
          ac.abort('aborted');
          throw new Error('fn error');
        },
        { signal: ac.signal },
      ),
    );
    await vi.runAllTimersAsync();
    expect(r.error).toBe('aborted');
  });

  it('checks the signal after an async shouldRetry', async () => {
    const ac = new AbortController();
    const fn = failTimes(5, 'x');
    const r = track(
      againly(fn, {
        signal: ac.signal,
        shouldRetry: async () => {
          ac.abort('during shouldRetry');
          return true;
        },
      }),
    );
    await vi.runAllTimersAsync();
    expect(r.error).toBe('during shouldRetry');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('removes its abort listeners when done', async () => {
    const ac = new AbortController();
    const add = vi.spyOn(ac.signal, 'addEventListener');
    const remove = vi.spyOn(ac.signal, 'removeEventListener');
    const r = track(againly(failTimes(3, 'ok'), { signal: ac.signal }));
    await vi.runAllTimersAsync();
    expect(r.value).toBe('ok');
    expect(add.mock.calls.length).toBeGreaterThan(0);
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });
});

describe('shouldRetry', () => {
  it('stops with reason "shouldRetry" when it returns false', async () => {
    const err = new Error('404');
    const fn = vi.fn(async () => {
      throw err;
    });
    const shouldRetry = vi.fn(() => false);
    const r = track(againly(fn, { shouldRetry }));
    await vi.runAllTimersAsync();
    expect(fn).toHaveBeenCalledTimes(1);
    const e = r.error as RetryError;
    expect(e.reason).toBe('shouldRetry');
    expect(e.cause).toBe(err);
    expect(e.attempts).toBe(1);
    expect(e.message).toBe('againly: gave up after 1 attempt (not retryable): 404');
    expect(shouldRetry).toHaveBeenCalledWith(err, { attempt: 1, retriesLeft: 3, elapsed: 0 });
  });

  it('can be async and can depend on the error', async () => {
    let n = 0;
    const fn = vi.fn(async () => {
      throw new Error(++n < 3 ? 'retryable' : 'fatal');
    });
    const r = track(againly(fn, { retries: 10, shouldRetry: async (e) => (e as Error).message === 'retryable' }));
    await vi.runAllTimersAsync();
    expect(fn).toHaveBeenCalledTimes(3);
    expect(((r.error as RetryError).cause as Error).message).toBe('fatal');
  });

  it('is not called after the last attempt', async () => {
    const shouldRetry = vi.fn(() => true);
    const r = track(againly(failTimes(10, 'x'), { retries: 2, shouldRetry }));
    await vi.runAllTimersAsync();
    expect(shouldRetry).toHaveBeenCalledTimes(2);
    expect((r.error as RetryError).reason).toBe('retries');
  });

  it('a throwing shouldRetry rejects with its error', async () => {
    const bug = new Error('bug in shouldRetry');
    const r = track(
      againly(failTimes(1, 'x'), {
        shouldRetry: () => {
          throw bug;
        },
      }),
    );
    await vi.runAllTimersAsync();
    expect(r.error).toBe(bug);
  });
});

describe('onRetry', () => {
  it('is called before each retry with the error and context', async () => {
    const calls: [unknown, RetryContext][] = [];
    const r = track(
      againly(failTimes(2, 'ok'), { jitter: 'none', minDelay: 100, onRetry: (e, ctx) => void calls.push([e, ctx]) }),
    );
    await vi.runAllTimersAsync();
    expect(r.value).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(calls[0]![1]).toEqual({ attempt: 1, retriesLeft: 3, elapsed: 0, delay: 100 });
    expect(calls[1]![1]).toEqual({ attempt: 2, retriesLeft: 2, elapsed: 100, delay: 200 });
    expect(calls[0]![0]).toBeInstanceOf(Error);
  });

  it('is not called when giving up', async () => {
    const onRetry = vi.fn();
    const r = track(againly(failTimes(10, 'x'), { retries: 1, onRetry }));
    await vi.runAllTimersAsync();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(r.error).toBeInstanceOf(RetryError);
  });

  it('is awaited', async () => {
    const fn = failTimes(1, 'ok');
    const r = track(
      againly(fn, {
        jitter: 'none',
        minDelay: 0,
        onRetry: () => new Promise((res) => setTimeout(res, 5000)),
      }),
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(r.value).toBe('ok');
  });

  it('a throwing onRetry rejects with its error', async () => {
    const r = track(
      againly(failTimes(1, 'x'), {
        onRetry: async () => {
          throw new Error('log failed');
        },
      }),
    );
    await vi.runAllTimersAsync();
    expect((r.error as Error).message).toBe('log failed');
  });
});

describe('stopping early', () => {
  it('bail(error) rejects with that error, unwrapped', async () => {
    const fatal = new Error('fatal');
    const fn = vi.fn(async (ctx: AttemptContext) => {
      if (ctx.attempt === 2) ctx.bail(fatal);
      throw new Error('retry me');
    });
    const onRetry = vi.fn();
    const shouldRetry = vi.fn(() => true);
    const r = track(againly(fn, { onRetry, shouldRetry }));
    await vi.runAllTimersAsync();
    expect(r.error).toBe(fatal);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(shouldRetry).toHaveBeenCalledTimes(1);
  });

  it('bail() throws, so code after it does not run', async () => {
    const after = vi.fn();
    const r = track(
      againly((ctx) => {
        ctx.bail();
        after();
      }),
    );
    await vi.runAllTimersAsync();
    expect(after).not.toHaveBeenCalled();
    expect(r.error).toBeInstanceOf(StopError);
    expect((r.error as StopError).message).toBe('againly: stopped');
  });

  it('bail(message) rejects with a StopError carrying the message', async () => {
    const r = track(againly((ctx) => ctx.bail('not found')));
    await vi.runAllTimersAsync();
    expect(r.error).toBeInstanceOf(StopError);
    expect((r.error as StopError).name).toBe('StopError');
    expect((r.error as StopError).message).toBe('not found');
    expect((r.error as StopError).cause).toBeUndefined();
  });

  it('bail(value) with a non-Error value rejects with that value', async () => {
    const value = { status: 404 };
    const r = track(againly((ctx) => ctx.bail(value)));
    await vi.runAllTimersAsync();
    expect(r.error).toBe(value);
    expect(new StopError(value).message).toBe('againly: stopped: [object Object]');
  });

  it('throwing a StopError works the same', async () => {
    const fatal = new RangeError('bad input');
    const fn = vi.fn(async () => {
      throw new StopError(fatal);
    });
    const r = track(againly(fn));
    await vi.runAllTimersAsync();
    expect(r.error).toBe(fatal);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(new StopError(fatal).message).toBe('bad input');
    expect(new StopError(fatal).cause).toBe(fatal);
  });

  it('recognises a StopError from another copy of the library', async () => {
    class OtherStop extends Error {}
    Object.defineProperty(OtherStop.prototype, Symbol.for('againly.StopError'), { value: true });
    const fn = vi.fn(async () => {
      throw new OtherStop('other copy');
    });
    const r = track(againly(fn));
    await vi.runAllTimersAsync();
    expect(fn).toHaveBeenCalledTimes(1);
    expect((r.error as Error).message).toBe('other copy');
  });

  it('a synchronous bail works too', async () => {
    const fatal = new Error('sync bail');
    await expect(againly((ctx) => ctx.bail(fatal))).rejects.toBe(fatal);
  });
});

describe('option validation', () => {
  it.each([
    [{ retries: -1 }, RangeError, 'retries'],
    [{ retries: 1.5 }, RangeError, 'retries'],
    [{ retries: NaN }, RangeError, 'retries'],
    [{ retries: '3' }, RangeError, 'retries'],
    [{ minDelay: -1 }, RangeError, 'minDelay'],
    [{ minDelay: Infinity }, RangeError, 'minDelay'],
    [{ maxDelay: -5 }, RangeError, 'maxDelay'],
    [{ factor: 0.5 }, RangeError, 'factor'],
    [{ timeout: 0 }, RangeError, 'timeout'],
    [{ timeout: -1 }, RangeError, 'timeout'],
    [{ maxTime: 0 }, RangeError, 'maxTime'],
    [{ jitter: 'random' }, TypeError, 'jitter'],
    [{ shouldRetry: true }, TypeError, 'shouldRetry'],
    [{ onRetry: 'log' }, TypeError, 'onRetry'],
    [{ delay: 100 }, TypeError, 'delay'],
    [{ signal: {} }, TypeError, 'signal'],
  ])('rejects %j', async (options, type, word) => {
    const fn = vi.fn();
    const p = againly(fn, options as never);
    await expect(p).rejects.toBeInstanceOf(type);
    await expect(p).rejects.toThrow(word);
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects a non-function', async () => {
    await expect(againly('nope' as never)).rejects.toThrow(TypeError);
    expect(() => wrap(null as never)).toThrow(TypeError);
  });

  it('rejects non-object options', async () => {
    await expect(againly(() => 1, null as never)).rejects.toThrow('options must be an object');
  });

  it('accepts Infinity for retries, maxDelay, timeout and maxTime', async () => {
    await expect(
      againly(() => 1, { retries: Infinity, maxDelay: Infinity, timeout: Infinity, maxTime: Infinity }),
    ).resolves.toBe(1);
  });
});

describe('wrap', () => {
  it('returns a retrying function that forwards arguments', async () => {
    let n = 0;
    const add = vi.fn(async (a: number, b: number) => {
      if (n++ < 1) throw new Error('flaky');
      return a + b;
    });
    const safeAdd = wrap(add, { retries: 2 });
    const r = track(safeAdd(2, 3));
    await vi.runAllTimersAsync();
    expect(r.value).toBe(5);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add).toHaveBeenLastCalledWith(2, 3);
  });

  it('forwards `this`', async () => {
    const obj = {
      base: 10,
      get: wrap(function (this: { base: number }, x: number) {
        return this.base + x;
      }),
    };
    await expect(obj.get(5)).resolves.toBe(15);
  });

  it('each call retries independently', async () => {
    const fn = vi.fn(async () => {
      throw new Error('x');
    });
    const wrapped = wrap(fn, { retries: 1 });
    const a = track(wrapped());
    const b = track(wrapped());
    await vi.runAllTimersAsync();
    expect(fn).toHaveBeenCalledTimes(4);
    expect((a.error as RetryError).attempts).toBe(2);
    expect((b.error as RetryError).attempts).toBe(2);
  });
});

describe('default export', () => {
  it('is callable and carries the named exports', async () => {
    await expect(againlyDefault(() => 'x')).resolves.toBe('x');
    expect(againlyDefault.againly).toBe(againly);
    expect(againlyDefault.wrap).toBe(wrap);
    expect(againlyDefault.RetryError).toBe(RetryError);
    expect(againlyDefault.TimeoutError).toBe(TimeoutError);
    expect(againlyDefault.StopError).toBe(StopError);
  });
});

describe('types', () => {
  it('infers the result type', () => {
    expectTypeOf(againly(() => 1)).toEqualTypeOf<Promise<number>>();
    expectTypeOf(againly(async () => 'a')).toEqualTypeOf<Promise<string>>();
    expectTypeOf(againly(async ({ signal }) => (signal.aborted ? null : { id: 1 }))).toEqualTypeOf<
      Promise<{ id: number } | null>
    >();
  });

  it('types the context and hooks', () => {
    againly(
      (ctx) => {
        expectTypeOf(ctx).toEqualTypeOf<AttemptContext>();
        expectTypeOf(ctx.bail).returns.toBeNever();
        return 1;
      },
      {
        shouldRetry: (error, ctx) => {
          expectTypeOf(error).toBeUnknown();
          expectTypeOf(ctx).toEqualTypeOf<FailureContext>();
          return true;
        },
        onRetry: (_error, ctx) => {
          expectTypeOf(ctx.delay).toBeNumber();
        },
      },
    ).catch(() => {});
  });

  it('wrap keeps the parameters and unwraps the result', () => {
    const wrapped = wrap(async (id: string, opts?: { full: boolean }) => ({ id, full: opts?.full ?? false }));
    expectTypeOf(wrapped).parameters.toEqualTypeOf<[id: string, opts?: { full: boolean }]>();
    expectTypeOf(wrapped).returns.toEqualTypeOf<Promise<{ id: string; full: boolean }>>();
    // @ts-expect-error wrong argument type
    wrapped(1).catch(() => {});
  });

  it('RetryError exposes typed fields', () => {
    expectTypeOf<RetryError['attempts']>().toBeNumber();
    expectTypeOf<RetryError['reason']>().toEqualTypeOf<'retries' | 'shouldRetry' | 'maxTime'>();
    expectTypeOf<RetryError['cause']>().toBeUnknown();
    expectTypeOf<TimeoutError['timeout']>().toBeNumber();
  });
});

describe('real timers', () => {
  it('retries with real setTimeout and times out a real attempt', async () => {
    vi.useRealTimers();
    let n = 0;
    const result = await againly(
      ({ signal }) =>
        new Promise<string>((resolve, reject) => {
          n++;
          if (n === 1) {
            signal.addEventListener('abort', () => reject(signal.reason));
            return; // hangs until the 20ms timeout
          }
          if (n === 2) return reject(new Error('flaky'));
          resolve('done');
        }),
      { timeout: 20, minDelay: 1, jitter: 'none' },
    );
    expect(result).toBe('done');
    expect(n).toBe(3);
  });
});
