import { composeTRSMatrix, createIdentityMatrix, matrixEquals, multiplyMatrices, multiplyMatricesInto, createPerspectiveMatrix, translateMatrix, rotateMatrix, createLookAtMatrix, invertMatrix, transformPoint, transformDirection } from '../scripts/engine/matrix.js';

describe('Matrix Functions', () => {
  test('createIdentityMatrix should return an identity matrix', () => {
    const matrix = createIdentityMatrix();
    const expected = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]);
    expect(matrix).toEqual(expected);
  });

  test('multiplyMatrices should correctly multiply two matrices', () => {
    const m1 = new Float32Array([
      1, 2, 3, 4,
      5, 6, 7, 8,
      9, 10, 11, 12,
      13, 14, 15, 16,
    ]);
    const m2 = createIdentityMatrix();
    const result = multiplyMatrices(m1, m2);
    expect(result).toEqual(m1);
  });

  test('createPerspectiveMatrix should create a valid perspective matrix', () => {
    const fov = Math.PI / 4;
    const aspect = 16 / 9;
    const zNear = 1;
    const zFar = 100;
    const matrix = createPerspectiveMatrix(fov, aspect, zNear, zFar);
    const f = 1.0 / Math.tan(fov / 2);
    const rangeInv = 1 / (zNear - zFar);
    const expected = new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (zNear + zFar) * rangeInv, -1,
      0, 0, zNear * zFar * rangeInv * 2, 0
    ]);
    expect(matrix).toEqual(expected);
  });

  test('translateMatrix should correctly translate a matrix', () => {
    const matrix = createIdentityMatrix();
    const vector = [2, 3, 4];
    translateMatrix(matrix, vector);
    const expected = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      2, 3, 4, 1,
    ]);
    expect(matrix).toEqual(expected);
  });

  test('rotateMatrix should correctly rotate a matrix', () => {
    const matrix = createIdentityMatrix();
    const angle = Math.PI / 2;
    const axis = [0, 1, 0];
    rotateMatrix(matrix, angle, axis);
    const expected = new Float32Array([
      Math.cos(angle), 0, -Math.sin(angle), 0,
      0, 1, 0, 0,
      Math.sin(angle), 0, Math.cos(angle), 0,
      0, 0, 0, 1,
    ]);
    // Use toBeCloseTo for floating point comparisons
    for (let i = 0; i < expected.length; i++) {
      expect(matrix[i]).toBeCloseTo(expected[i]);
    }
  });

  test('createLookAtMatrix should create a valid look-at matrix', () => {
    const eye = [0, 0, 5];
    const target = [0, 0, 0];
    const up = [0, 1, 0];
    const matrix = createLookAtMatrix(eye, target, up);
    const expected = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, -5, 1,
    ]);
    for (let i = 0; i < expected.length; i++) {
      expect(matrix[i]).toBeCloseTo(expected[i]);
    }
  });

  test('invertMatrix returns a multiplicative inverse', () => {
    const matrix = createIdentityMatrix();
    translateMatrix(matrix, [2, -3, 4]);
    rotateMatrix(matrix, 0.37, [0, 1, 0]);
    const inverse = invertMatrix(matrix);
    const product = multiplyMatrices(matrix, inverse);
    const identity = createIdentityMatrix();
    for (let i = 0; i < 16; i += 1) expect(product[i]).toBeCloseTo(identity[i], 5);
  });

  test('invertMatrix rejects singular matrices', () => {
    expect(() => invertMatrix(new Float32Array(16))).toThrow(/singular/i);
  });

  test('point and direction transforms distinguish translation', () => {
    const matrix = createIdentityMatrix();
    translateMatrix(matrix, [2, 3, 4]);
    expect(transformPoint(matrix, [1, 1, 1])).toEqual([3, 4, 5]);
    expect(transformDirection(matrix, [1, 1, 1])).toEqual([1, 1, 1]);
  });

  test('composeTRSMatrix follows glTF T * R * S order', () => {
    const matrix = composeTRSMatrix(
      [10, 0, 0],
      [0, 0, Math.SQRT1_2, Math.SQRT1_2],
      [2, 3, 4],
    );
    const point = transformPoint(matrix, [1, 1, 1]);
    expect(point[0]).toBeCloseTo(7);
    expect(point[1]).toBeCloseTo(2);
    expect(point[2]).toBeCloseTo(4);
  });
});

function seededMatrix(seed, asFloat64) {
  let state = seed;
  const values = Array.from({ length: 16 }, () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return (state / 2147483648) * 20 - 10;
  });
  return asFloat64 ? values : new Float32Array(values);
}

describe('multiplyMatricesInto', () => {
  test('writes the same bits as multiplyMatrices for float32 and float64 inputs', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const a = seededMatrix(seed, seed % 2 === 0);
      const b = seededMatrix(seed + 100, seed % 3 === 0);
      const out = new Float32Array(16);
      expect(multiplyMatricesInto(out, a, b)).toBe(out);
      expect(out).toEqual(multiplyMatrices(a, b));
    }
  });

  test('writes into a view of a larger buffer without touching its neighbours', () => {
    const big = new Float32Array(32).fill(-7);
    const view = big.subarray(16, 32);
    const a = seededMatrix(3, false);
    const b = seededMatrix(4, false);
    multiplyMatricesInto(view, a, b);
    expect(view).toEqual(multiplyMatrices(a, b));
    expect([...big.subarray(0, 16)].every((value) => value === -7)).toBe(true);
  });
});

/** Old unrolled loop order, written per element: left-to-right sum over k, stored into Float32Array. */
function referenceMultiply(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let sum = b[c * 4] * a[r];
      for (let k = 1; k < 4; k++) sum = sum + b[c * 4 + k] * a[k * 4 + r];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

function bitsOf(matrix) {
  return [...new Uint32Array(Float32Array.from(matrix).buffer)];
}

describe('multiplyMatrices reference equality', () => {
  test('matches the element-by-element reference bit for bit on random matrices', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const a = seededMatrix(seed * 7, false);
      const b = seededMatrix(seed * 13 + 5, seed % 2 === 0);
      expect(bitsOf(multiplyMatrices(a, b))).toEqual(bitsOf(referenceMultiply(a, b)));
    }
  });

  test('still returns a Float32Array', () => {
    const result = multiplyMatrices(seededMatrix(1, true), seededMatrix(2, true));
    expect(result).toBeInstanceOf(Float32Array);
    expect(result).toHaveLength(16);
  });
});

describe('matrixEquals', () => {
  test('is true for identical contents in a Float32Array and a plain array', () => {
    expect(matrixEquals(createIdentityMatrix(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])).toBe(true);
  });

  test('detects a single differing element', () => {
    for (let i = 0; i < 16; i++) {
      const a = seededMatrix(9, false);
      const b = Float32Array.from(a);
      b[i] += 1;
      expect(matrixEquals(a, b)).toBe(false);
    }
  });

  test('distinguishes -0 from +0 (SameValue), so a sign flip of zero counts as a change', () => {
    const a = createIdentityMatrix();
    const b = Float32Array.from(a);
    b[1] = -0;
    expect(matrixEquals(a, b)).toBe(false);
    expect(matrixEquals(b, Float32Array.from(b))).toBe(true);
  });

  test('treats NaN as equal to NaN', () => {
    const a = new Float32Array(16).fill(NaN);
    expect(matrixEquals(a, new Float32Array(16).fill(NaN))).toBe(true);
    const b = new Float32Array(16);
    expect(matrixEquals(a, b)).toBe(false);
  });
});
