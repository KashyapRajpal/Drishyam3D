import { createUniformMirror, flushUniformMirror, sameWords } from '../scripts/engine/renderers/uniform-mirror.js';

function fakeQueue() {
  return { writeBuffer: jest.fn() };
}

describe('createUniformMirror', () => {
  test('allocates a float view and a u32 view over the same bytes', () => {
    const buffer = { name: 'uniforms' };
    const mirror = createUniformMirror(buffer, 32);
    expect(mirror.buffer).toBe(buffer);
    expect(mirror.data).toBeInstanceOf(Float32Array);
    expect(mirror.data).toHaveLength(8);
    expect(mirror.words).toBeInstanceOf(Uint32Array);
    expect(mirror.words.buffer).toBe(mirror.data.buffer);
    expect(mirror.uploaded).toHaveLength(8);
    expect(mirror.written).toBe(false);
  });

  test('starts with nothing uploaded', () => {
    const mirror = createUniformMirror({}, 16);
    expect([...mirror.uploaded]).toEqual([0, 0, 0, 0]);
  });
});

describe('flushUniformMirror', () => {
  test('always uploads the first time, even when the bytes are all zero', () => {
    const queue = fakeQueue();
    const buffer = { name: 'uniforms' };
    const mirror = createUniformMirror(buffer, 16);
    flushUniformMirror(queue, mirror);
    expect(queue.writeBuffer).toHaveBeenCalledTimes(1);
    expect(queue.writeBuffer).toHaveBeenCalledWith(buffer, 0, mirror.data);
    expect(mirror.written).toBe(true);
  });

  test('skips the upload when the bytes have not changed since the last flush', () => {
    const queue = fakeQueue();
    const mirror = createUniformMirror({}, 16);
    mirror.data.set([1, 2, 3, 4]);
    flushUniformMirror(queue, mirror);
    flushUniformMirror(queue, mirror);
    flushUniformMirror(queue, mirror);
    expect(queue.writeBuffer).toHaveBeenCalledTimes(1);
  });

  test('uploads again when any element changes', () => {
    const queue = fakeQueue();
    const mirror = createUniformMirror({}, 16);
    mirror.data.set([1, 2, 3, 4]);
    flushUniformMirror(queue, mirror);
    mirror.data[2] = 3.5;
    flushUniformMirror(queue, mirror);
    expect(queue.writeBuffer).toHaveBeenCalledTimes(2);
    expect(queue.writeBuffer.mock.calls[1][2]).toBe(mirror.data);
    expect(mirror.uploaded).toEqual(mirror.words);
  });

  test('compares bits, so a sign change on zero counts as a change', () => {
    const queue = fakeQueue();
    const mirror = createUniformMirror({}, 8);
    mirror.data[0] = 0;
    flushUniformMirror(queue, mirror);
    mirror.data[0] = -0;
    flushUniformMirror(queue, mirror);
    expect(queue.writeBuffer).toHaveBeenCalledTimes(2);
  });

  test('a write of the same value does not re-upload', () => {
    const queue = fakeQueue();
    const mirror = createUniformMirror({}, 8);
    mirror.data[1] = 0.25;
    flushUniformMirror(queue, mirror);
    mirror.data[1] = 0.25;
    flushUniformMirror(queue, mirror);
    expect(queue.writeBuffer).toHaveBeenCalledTimes(1);
  });
});

describe('sameWords', () => {
  test('compares Uint32 arrays element by element', () => {
    expect(sameWords(new Uint32Array([1, 2, 3]), new Uint32Array([1, 2, 3]))).toBe(true);
    expect(sameWords(new Uint32Array([1, 2, 3]), new Uint32Array([1, 2, 4]))).toBe(false);
  });
});
