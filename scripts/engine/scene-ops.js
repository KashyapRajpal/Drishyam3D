/**
 * @file Pure scene operations (shape loading, GLTF import, reset) driven by UI.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */

import { parseGltfForBackend } from './gltf-parser.js';

const IMAGE_RE = /\.(jpe?g|png|webp)$/i;

export const SAMPLE_GLTF_MODEL = Object.freeze({
    name: 'Chronograph Watch',
    creator: 'Eric Chadwick / Darmstadt Graphics Group GmbH',
    url: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/ChronographWatch/glTF/ChronographWatch.gltf',
    sourceUrl: 'https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/ChronographWatch',
    license: 'CC BY 4.0',
    licenseUrl: 'https://github.com/KhronosGroup/glTF-Sample-Assets/blob/main/Models/ChronographWatch/LICENSE.md',
    cameraZoomScale: 3.2,
});

/**
 * Finds a texture file that pairs with a model file by basename.
 * For example, "Bear.ply" matches "Bear_0.jpg", "Bear_diffuse.jpg", or just "Bear.jpg".
 * Returns the first match, or null if none found.
 */
export function findTextureByBasename(modelFile, candidateFiles) {
    const modelBase = modelFile.name.replace(/\.[^.]+$/, '');
    const textures = candidateFiles.filter((f) => IMAGE_RE.test(f.name));
    // Exact base match: "Bear.ply" + "Bear.jpg" or "Bear_*.jpg"
    return textures.find((f) => {
        const texBase = f.name.replace(/\.[^.]+$/, '');
        return texBase === modelBase || texBase.startsWith(modelBase + '_');
    }) || null;
}

/**
 * Infers what a `.ply` actually contains from its ASCII header — the extension
 * alone is ambiguous (3D-Gaussian-splat clouds and triangle meshes both use it).
 * @param {string} headerText decoded header (through `end_header`)
 * @returns {'splat' | 'mesh'}
 */
export function detectPlyKind(headerText) {
    // 3DGS clouds carry per-splat SH/rotation attributes; meshes carry faces.
    if (/\bf_dc_0\b/.test(headerText) || (/\bscale_0\b/.test(headerText) && /\brot_0\b/.test(headerText))) {
        return 'splat';
    }
    if (/\belement\s+face\b/.test(headerText)) return 'mesh';
    // Bare xyz point cloud with neither signal — render it as (grey) splats.
    return 'splat';
}

/**
 * Single entry point for loading a user-picked asset. Infers the format and
 * routes to the splat / mesh / glTF path.
 * @param {{ engine: object, files: File[]|FileList, flipY?: boolean }} args
 * @returns {Promise<{ kind: 'splat'|'mesh'|'gltf', drawable: object }>}
 */
export async function loadAssetFiles({ engine, files, flipY = true }) {
    const list = Array.from(files);
    const zipFile = list.find((f) => /\.zip$/i.test(f.name));
    const gltfFile = list.find((f) => /\.(gltf|glb)$/i.test(f.name));
    const plyFile = list.find((f) => /\.ply$/i.test(f.name));
    const spzFile = list.find((f) => /\.spz$/i.test(f.name));

    if (zipFile) {
        const drawable = await importZipFile({ engine, file: zipFile });
        return { kind: 'gltf', drawable };
    }

    if (gltfFile) {
        const fileMap = new Map(list.map((f) => [f.name, f])); // let it resolve companion .bin / textures
        const drawable = await parseGltfForBackend(engine, fileMap);
        engine.scene.loadGeometry(drawable);
        frameCamera(engine.camera, drawable);
        return { kind: 'gltf', drawable };
    }

    if (plyFile) {
        const headerText = new TextDecoder('ascii').decode(
            new Uint8Array(await plyFile.slice(0, 64 * 1024).arrayBuffer()),
        );
        if (detectPlyKind(headerText) === 'splat') {
            const drawable = await loadSplatFile({ engine, file: plyFile, flipY });
            return { kind: 'splat', drawable };
        }
        const texture = findTextureByBasename(plyFile, list);
        const drawable = await loadMeshFile({ engine, files: texture ? [plyFile, texture] : [plyFile] });
        return { kind: 'mesh', drawable };
    }

    // Lowest precedence: a mesh .ply picked alongside a .spz keeps its old behaviour.
    if (spzFile) {
        const drawable = await loadSplatFile({ engine, file: spzFile, flipY });
        return { kind: 'splat', drawable };
    }

    throw new Error('Unsupported file. Select a .gltf/.glb/.zip, or (on WebGPU) a .ply or .spz splat — plus a texture image if the mesh needs one.');
}

/**
 * Loads an asset from a picked directory: finds the primary `.gltf`/`.ply` and
 * pulls its companion files (`.bin`, textures) straight from the same folder.
 *
 * A directory grant is what makes "select the model, auto-load its neighbours"
 * possible — a single-file pick can't read sibling files — and it preserves the
 * relative paths (`textures/…`) that external glTF resources reference.
 *
 * @param {{ engine: object, dirHandle: FileSystemDirectoryHandle, flipY?: boolean }} args
 * @returns {Promise<{ kind: 'splat'|'mesh'|'gltf', drawable: object }>}
 */
export async function loadAssetFromDirectory({ engine, dirHandle, flipY = true }) {
    const dirMap = await buildFileMapFromDirectory(dirHandle);
    const paths = Array.from(dirMap.keys());
    const gltfPath = paths.find((p) => /\.gltf$/i.test(p));
    const plyPath = paths.find((p) => /\.ply$/i.test(p));
    const spzPath = paths.find((p) => /\.spz$/i.test(p));

    if (gltfPath) {
        // Order the glTF first so parseGltfAsset picks it as the main file and
        // derives baseUrl from its folder; the rest resolve as companions.
        const orderedMap = new Map();
        orderedMap.set(gltfPath, dirMap.get(gltfPath));
        dirMap.forEach((file, path) => { if (path !== gltfPath) orderedMap.set(path, file); });
        const drawable = await parseGltfForBackend(engine, orderedMap);
        engine.scene.loadGeometry(drawable);
        frameCamera(engine.camera, drawable);
        return { kind: 'gltf', drawable };
    }

    if (plyPath) {
        const plyFile = dirMap.get(plyPath);
        const headerText = new TextDecoder('ascii').decode(
            new Uint8Array(await plyFile.slice(0, 64 * 1024).arrayBuffer()),
        );
        if (detectPlyKind(headerText) === 'splat') {
            const drawable = await loadSplatFile({ engine, file: plyFile, flipY });
            return { kind: 'splat', drawable };
        }
        const texture = findTextureByBasename(plyFile, Array.from(dirMap.values()));
        const files = texture ? [plyFile, texture] : [plyFile];
        const drawable = await loadMeshFile({ engine, files });
        return { kind: 'mesh', drawable };
    }

    // Precedence: .gltf > .ply > .spz (a folder holding both is assumed to be a
    // mesh/splat export whose .ply is the primary asset).
    if (spzPath) {
        const drawable = await loadSplatFile({ engine, file: dirMap.get(spzPath), flipY });
        return { kind: 'splat', drawable };
    }

    throw new Error('No .gltf, .ply or .spz found in the selected folder.');
}

/**
 * Distance limits fall back to this when a drawable carries no bounds — the
 * primitives in geometry.js don't. Without a fallback, `frameCamera` returned
 * early for cube/sphere and the camera kept the *previous* asset's limits, which
 * is how switching back from a 0.18-radius splat cloud stranded it inside the cube.
 */
const DEFAULT_BOUNDS_RADIUS = 1;

/**
 * A drawable's bounds as `{ center, radius }`, with the defaults frameCamera
 * uses when they are missing (origin, DEFAULT_BOUNDS_RADIUS). `center` is a
 * fresh copy: keeping the drawable's array by reference would let a caller
 * (camera panning, a gizmo) mutate the bounds it was derived from.
 */
export function boundsFrame(bounds) {
    const radius = bounds?.radius > 0 ? bounds.radius : DEFAULT_BOUNDS_RADIUS;
    const c = bounds?.center;
    return { center: c ? [c[0], c[1], c[2]] : [0, 0, 0], radius };
}

/**
 * Points the camera at a drawable and derives its whole distance range from the
 * asset's own scale.
 *
 * Every limit is **assigned**, never accumulated. `maxZoom` used to be raised via
 * Math.max and `minZoom` was left at a fixed 1 forever, so limits leaked between
 * scenes and small captures could not be inspected: 1 is ~5.5x the radius of a
 * 0.18-radius capture, so it read as "zoom is capped".
 */
export function frameCamera(camera, drawable, { zoomScale = 2.5 } = {}) {
    if (!camera) return;
    const { center, radius } = boundsFrame(drawable?.bounds);

    camera.target = center;
    camera.zoom = radius * zoomScale; // whole asset comfortably in frame
    camera.minZoom = radius * 0.1;   // close enough to inspect detail
    camera.maxZoom = radius * 10;    // far enough for context, not lost in space
    camera.updateViewMatrix();
}

export async function loadShape({ engine, geometryFactory, shape, textured }) {
    if (!engine || !geometryFactory) return;
    const key = (textured ? 'createTextured' : 'create') + shape.charAt(0).toUpperCase() + shape.slice(1);
    const factoryFn = geometryFactory[key];
    if (typeof factoryFn !== 'function') {
        throw new Error(`Geometry factory has no method '${key}'`);
    }
    const drawable = await factoryFn();
    engine.scene.loadGeometry(drawable);
}

export async function resetScene({ engine, geometryFactory }) {
    const cube = geometryFactory.createCube();
    engine.scene.loadGeometry(cube);
    engine.camera?.reset?.();
}

export async function loadSplatFile({ engine, file, flipY = true }) {
    if (typeof engine.loadSplats !== 'function') {
        throw new Error(
            /\.spz$/i.test(file?.name ?? '')
                ? '.spz splats require the WebGPU renderer.'
                : 'Splat loading requires the WebGPU backend.',
        );
    }
    const arrayBuffer = await file.arrayBuffer();
    const drawable = await engine.loadSplats(arrayBuffer, { flipY });
    // null when a newer load superseded this one; that load frames the camera.
    if (drawable) frameCamera(engine.camera, drawable);
    return drawable;
}

/**
 * Loads a triangle-mesh `.ply` plus an optional companion image texture.
 * @param {{ engine: object, files: File[]|FileList }} args `files` should
 *        contain the `.ply` and (for textured meshes) its image.
 */
export async function loadMeshFile({ engine, files }) {
    if (typeof engine.loadMesh !== 'function') {
        throw new Error('Mesh loading requires the WebGPU backend.');
    }
    const list = Array.from(files);
    const plyFile = list.find((f) => /\.ply$/i.test(f.name));
    if (!plyFile) throw new Error('Select a .ply mesh file.');
    const imgFile = list.find((f) => IMAGE_RE.test(f.name));

    // Parsed off-thread by the shared splat worker (inline when Workers are unavailable).
    // Imported lazily: splat-loader-client.js uses import.meta, which Jest's babel graph cannot load.
    const { getSharedSplatLoader } = await import('./splat-loader-client.js');
    const meshData = await getSharedSplatLoader().parseMeshPly(await plyFile.arrayBuffer());
    meshData.name = plyFile.name.replace(/\.ply$/i, '');

    let textureBitmap = null;
    if (imgFile) textureBitmap = await createImageBitmap(imgFile);
    else if (meshData.hasTexture) {
        throw new Error(`"${plyFile.name}" is a textured mesh — also select its image file (e.g. the companion .jpg).`);
    }

    const drawable = engine.loadMesh({ meshData, textureBitmap });
    frameCamera(engine.camera, drawable);
    return drawable;
}

export async function loadSampleGltf({ engine }) {
    // Use the external-file glTF distribution. The equivalent GLB embeds its
    // PNGs in bufferViews, which the loader does not support yet.
    const drawable = await parseGltfForBackend(engine, SAMPLE_GLTF_MODEL.url);
    engine.scene.loadGeometry(drawable);
    // The editor viewport is narrower than its height at common desktop sizes;
    // leave extra room for the watch and its long strap along the horizontal axis.
    frameCamera(engine.camera, drawable, { zoomScale: SAMPLE_GLTF_MODEL.cameraZoomScale });
    return drawable;
}

async function getJSZip() {
    if (typeof JSZip !== 'undefined') return JSZip;
    if (typeof window !== 'undefined' && window.JSZip) return window.JSZip;
    const mod = await import('jszip');
    return mod.default || mod;
}

async function buildFileMapFromDirectory(dirHandle, prefix = '') {
    const fileMap = new Map();
    for await (const entry of dirHandle.values()) {
        if (entry.kind === 'file') {
            const file = await entry.getFile();
            fileMap.set(prefix + entry.name, file);
        } else if (entry.kind === 'directory') {
            const subMap = await buildFileMapFromDirectory(entry, `${prefix}${entry.name}/`);
            subMap.forEach((file, path) => fileMap.set(path, file));
        }
    }
    return fileMap;
}

export async function importZipFile({ engine, file }) {
    const JSZipLib = await getJSZip();
    if (!JSZipLib) throw new Error('JSZip library is not loaded. Cannot process .zip file.');

    const zip = await JSZipLib.loadAsync(file);
    const fileMap = new Map();
    const filePromises = [];
    zip.forEach((relativePath, zipEntry) => {
        if (!zipEntry.dir) {
            filePromises.push(
                zipEntry.async('blob').then((blob) => {
                    fileMap.set(relativePath, new File([blob], zipEntry.name));
                })
            );
        }
    });
    await Promise.all(filePromises);

    const drawable = await parseGltfForBackend(engine, fileMap);
    engine.scene.loadGeometry(drawable);
    frameCamera(engine.camera, drawable);
    return drawable;
}

export async function importFolderHandle({ engine, dirHandle, preferredGltfName }) {
    const dirMap = await buildFileMapFromDirectory(dirHandle);
    const gltfPaths = Array.from(dirMap.keys()).filter((p) => p.toLowerCase().endsWith('.gltf'));
    if (gltfPaths.length === 0) {
        throw new Error('No .gltf file found in the selected folder.');
    }

    let selectedPath = null;
    if (preferredGltfName) {
        selectedPath = gltfPaths.find((p) => p.endsWith(`/${preferredGltfName}`) || p === preferredGltfName);
    }
    if (!selectedPath) {
        const rootCandidates = gltfPaths.filter((p) => !p.includes('/'));
        if (rootCandidates.length === 1) selectedPath = rootCandidates[0];
    }
    if (!selectedPath) {
        gltfPaths.sort((a, b) => a.localeCompare(b));
        selectedPath = gltfPaths[0];
    }

    const orderedMap = new Map();
    orderedMap.set(selectedPath, dirMap.get(selectedPath));
    dirMap.forEach((val, key) => {
        if (key !== selectedPath) orderedMap.set(key, val);
    });

    const drawable = await parseGltfForBackend(engine, orderedMap);
    engine.scene.loadGeometry(drawable);
    frameCamera(engine.camera, drawable);
    return drawable;
}
