/**
 * @file CPU-side mirrors of GPU uniform blocks that upload only changed bytes.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */

/** True when two equal-length arrays hold identical bits (Uint32 views). */
export function sameWords(a, b) {
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * CPU copy of one uniform block. `data` is what gets uploaded, `words` is the
 * same bytes as u32 for exact compares and integer fields, and `uploaded` holds
 * the bytes last sent to the queue, so flushUniformMirror can skip unchanged data.
 */
export function createUniformMirror(buffer, byteSize) {
    const data = new Float32Array(byteSize / 4);
    return {
        buffer,
        data,
        words: new Uint32Array(data.buffer),
        uploaded: new Uint32Array(byteSize / 4),
        written: false,
    };
}

/** Uploads the mirror only when its bytes differ from the last upload. */
export function flushUniformMirror(queue, mirror) {
    if (mirror.written && sameWords(mirror.words, mirror.uploaded)) return;
    mirror.uploaded.set(mirror.words);
    mirror.written = true;
    queue.writeBuffer(mirror.buffer, 0, mirror.data);
}
