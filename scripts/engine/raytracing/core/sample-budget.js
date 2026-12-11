export const MIN_SAMPLE_CAP = 1;
export const MAX_SAMPLE_CAP = 100000;
export const DEFAULT_SAMPLE_CAP = 100000;

/** Rounds to an integer in [MIN_SAMPLE_CAP, MAX_SAMPLE_CAP]; non-finite input yields `fallback`. */
export function clampSampleCap(value, fallback = DEFAULT_SAMPLE_CAP) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(MAX_SAMPLE_CAP, Math.max(MIN_SAMPLE_CAP, Math.round(numeric)));
}

/** Samples a progressive pass may add: at most samplesPerFrame, never past maxSamples. */
export function samplesThisFrame(sampleCount, samplesPerFrame, maxSamples) {
    return Math.max(0, Math.min(samplesPerFrame, maxSamples - sampleCount));
}
