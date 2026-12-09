import { createDebouncer } from '../ui/src/lib/debounce.js'

describe('createDebouncer', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  test('runs once, after the delay, with the latest arguments', () => {
    const fn = jest.fn()
    const d = createDebouncer(fn, 300)
    d.call('a.frag', 1)
    jest.advanceTimersByTime(200)
    d.call('a.frag', 2)
    jest.advanceTimersByTime(299)
    expect(fn).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenCalledWith('a.frag', 2)
  })

  test('pending() reports the queued arguments until the call runs', () => {
    const d = createDebouncer(() => {}, 300)
    expect(d.pending()).toBeNull()
    d.call('x')
    expect(d.pending()).toEqual(['x'])
    jest.advanceTimersByTime(300)
    expect(d.pending()).toBeNull()
  })

  test('flush runs the queued call immediately and only once', () => {
    const fn = jest.fn()
    const d = createDebouncer(fn, 300)
    d.call('x')
    d.flush()
    expect(fn).toHaveBeenCalledWith('x')
    jest.advanceTimersByTime(1000)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  test('flush with nothing queued is a no-op', () => {
    const fn = jest.fn()
    const d = createDebouncer(fn, 300)
    d.flush()
    expect(fn).not.toHaveBeenCalled()
  })

  test('cancel drops the queued call', () => {
    const fn = jest.fn()
    const d = createDebouncer(fn, 300)
    d.call('x')
    d.cancel()
    jest.advanceTimersByTime(1000)
    expect(fn).not.toHaveBeenCalled()
    expect(d.pending()).toBeNull()
  })

  test('uses injected timers', () => {
    const timers = { setTimeout: jest.fn(() => 7), clearTimeout: jest.fn() }
    const fn = jest.fn()
    const d = createDebouncer(fn, 50, timers)
    d.call()
    expect(timers.setTimeout).toHaveBeenCalledWith(expect.any(Function), 50)
    d.cancel()
    expect(timers.clearTimeout).toHaveBeenCalledWith(7)
  })
})
