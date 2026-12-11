import { createFrameCoalescer } from '../ui/src/lib/rafCoalesce.js'

/** Manual frame clock: requestFrame queues callbacks, runFrame() plays one frame. */
function frameClock() {
  let nextId = 1
  let queue = new Map()
  return {
    requestFrame: jest.fn((cb) => {
      const id = nextId++
      queue.set(id, cb)
      return id
    }),
    cancelFrame: jest.fn((id) => queue.delete(id)),
    runFrame() {
      const callbacks = [...queue.values()]
      queue = new Map()
      callbacks.forEach((cb) => cb())
    },
    size: () => queue.size,
  }
}

describe('createFrameCoalescer', () => {
  test('many pushes in one frame apply once, with the latest value', () => {
    const clock = frameClock()
    const apply = jest.fn()
    const c = createFrameCoalescer(apply, clock)
    c.push(1)
    c.push(2)
    c.push(3)
    expect(apply).not.toHaveBeenCalled()
    expect(clock.requestFrame).toHaveBeenCalledTimes(1)
    clock.runFrame()
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith(3)
  })

  test('a push after a frame schedules a new frame', () => {
    const clock = frameClock()
    const apply = jest.fn()
    const c = createFrameCoalescer(apply, clock)
    c.push('a')
    clock.runFrame()
    c.push('b')
    expect(clock.requestFrame).toHaveBeenCalledTimes(2)
    clock.runFrame()
    expect(apply.mock.calls).toEqual([['a'], ['b']])
  })

  test('flush applies the waiting value now and cancels its frame', () => {
    const clock = frameClock()
    const apply = jest.fn()
    const c = createFrameCoalescer(apply, clock)
    c.push('x')
    c.flush()
    expect(apply).toHaveBeenCalledWith('x')
    expect(clock.cancelFrame).toHaveBeenCalledTimes(1)
    expect(clock.size()).toBe(0)
    clock.runFrame()
    expect(apply).toHaveBeenCalledTimes(1)
  })

  test('flush with nothing waiting is a no-op', () => {
    const clock = frameClock()
    const apply = jest.fn()
    createFrameCoalescer(apply, clock).flush()
    expect(apply).not.toHaveBeenCalled()
    expect(clock.requestFrame).not.toHaveBeenCalled()
  })

  test('cancel drops the waiting value and its frame', () => {
    const clock = frameClock()
    const apply = jest.fn()
    const c = createFrameCoalescer(apply, clock)
    c.push('x')
    c.cancel()
    clock.runFrame()
    expect(apply).not.toHaveBeenCalled()
    expect(clock.cancelFrame).toHaveBeenCalledTimes(1)
  })

  test('cancel with nothing scheduled does not touch the frame clock', () => {
    const clock = frameClock()
    createFrameCoalescer(jest.fn(), clock).cancel()
    expect(clock.cancelFrame).not.toHaveBeenCalled()
  })

  test('a frame id of 0 is still treated as scheduled', () => {
    const requestFrame = jest.fn(() => 0)
    const cancelFrame = jest.fn()
    const apply = jest.fn()
    const c = createFrameCoalescer(apply, { requestFrame, cancelFrame })
    c.push(1)
    c.push(2)
    expect(requestFrame).toHaveBeenCalledTimes(1)
    c.cancel()
    expect(cancelFrame).toHaveBeenCalledWith(0)
  })
})
