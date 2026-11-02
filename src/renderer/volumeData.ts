/**
 * Preparacion de un volumen NIfTI para la GPU: decodificacion, orientacion,
 * normalizacion, conversion a textura y grilla de bloques para el salto de
 * espacio vacio -- todo en arrays tipados y en una sola pasada sobre los
 * voxeles. Sin three.js ni DOM: corre dentro del Web Worker
 * (volumeLoader.worker.ts) y tambien se puede probar desde Node.
 *
 * Convencion de ejes (unica en todo el frontend):
 *   el mundo del NIfTI es RAS+ (x -> Right, y -> Anterior, z -> Superior).
 *   En Three.js:  +X = Left del paciente   (el derecho del paciente queda a
 *                      la izquierda del observador, posicion anatomica)
 *                 +Y = Superior
 *                 +Z = Anterior (hacia la camara inicial)
 *   Es una base derecha (X x Y = Z), asi que no hay espejado.
 * Cada eje de voxel (i, j, k) se asigna al eje de Three.js con el que mas se
 * alinea su columna de la matriz afin; la oblicuidad (si la hay) se ignora en
 * este camino y se reporta en `orientation.oblique`.
 */
import * as nifti from 'nifti-reader-js';
import { toHalf } from './halfFloat.ts';

export type TypedArray =
    | Uint8Array | Int8Array | Int16Array | Uint16Array
    | Int32Array | Uint32Array | Float32Array | Float64Array;

export type ValueKind = 'hu' | 'other';

/**
 * Como se paso de los valores del archivo (ya con scl_slope/scl_inter) al
 * valor de la textura en [0, 1]:  tex = clamp((raw - lo) / (hi - lo), 0, 1).
 * Si `kind === 'hu'` ademas se sabe convertir a Unidades Hounsfield:
 * hu = raw * huScale + huOffset.
 */
export interface ValueMapping {
    lo: number;
    hi: number;
    kind: ValueKind;
    huScale: number;
    huOffset: number;
}

/** Rango global fijo para CT en HU (plan, E.1): cubre aire y hueso cortical. */
export const HU_GLOBAL_RANGE: [number, number] = [-1024, 3071];

export function rawToTex(raw: number, m: ValueMapping): number {
    const v = (raw - m.lo) / (m.hi - m.lo);
    return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function huToTex(hu: number, m: ValueMapping): number {
    if (m.kind !== 'hu') throw new Error('El volumen no esta en HU: no se puede convertir un valor HU');
    return rawToTex((hu - m.huOffset) / m.huScale, m);
}

export function texToHu(tex: number, m: ValueMapping): number {
    const raw = m.lo + tex * (m.hi - m.lo);
    return raw * m.huScale + m.huOffset;
}

export interface Orientation {
    source: 'sform' | 'qform' | 'none';
    /** Para cada eje de voxel del archivo (i, j, k): eje de Three.js (0 = X, 1 = Y, 2 = Z). */
    axisToThree: [number, number, number];
    /** +1 si el indice crece en el sentido positivo del eje de Three.js, -1 si no. */
    axisSign: [number, number, number];
    /** Hacia donde crece cada eje de voxel, estilo nibabel.aff2axcodes (ej. 'RAS', 'LPS'). */
    axcodes: string;
    oblique: boolean;
}

export interface BlockGrid {
    size: number;
    dims: [number, number, number];
    /** Minimo/maximo del valor de textura por bloque, incluyendo 1 voxel de borde. */
    min: Float32Array;
    max: Float32Array;
}

export interface PreparedVolume {
    /** Dimensiones en el orden de ejes de Three.js (X, Y, Z). */
    dims: [number, number, number];
    voxelSizeMm: [number, number, number];
    timeCount: number;
    /** pixdim[4]: segundos entre volumenes de una serie temporal (demos). */
    timeStep: number;
    atlasTiles: [number, number, number];
    textureDims: [number, number, number];
    textureType: 'u8' | 'half';
    texture: Uint8Array | Uint16Array;
    mapping: ValueMapping;
    rawMin: number;
    rawMax: number;
    blocks: BlockGrid | null;
    orientation: Orientation;
    /** Datos tal como los entrega el archivo (indice i + j*ni + k*ni*nj), solo si keepSource. */
    source: TypedArray | null;
    sourceDims: [number, number, number];
    sourceSlope: number;
    sourceInter: number;
    affine: number[][];
    datatypeCode: number;
    warnings: string[];
    timings: { decodeMs: number; convertMs: number };
}

export interface MappingHint {
    /**
     * Los datos vienen normalizados a [0, 1] desde una ventana HU conocida
     * (asi entrega hoy el backend: HU recortado a [-1000, 1000] -> [0, 1]).
     * Solo se aplica si los datos realmente estan en [0, 1].
     */
    normalizedFromHu?: [number, number];
    /**
     * Lo que informa el backend (plan E.6): 'hu' = los valores son HU reales
     * (int16), 'normalized' = escala sin unidad ya en [0, 1]. Tiene prioridad
     * sobre cualquier deteccion: no se adivina nada.
     */
    valueKind?: 'hu' | 'normalized';
}

export interface PrepareOptions {
    keepSource?: boolean;
    hint?: MappingHint;
    blockSize?: number;
}

const DATATYPES: Record<number, { name: string; bytes: number; make: (b: ArrayBuffer) => TypedArray }> = {
    2:   { name: 'uint8',   bytes: 1, make: b => new Uint8Array(b) },
    4:   { name: 'int16',   bytes: 2, make: b => new Int16Array(b) },
    8:   { name: 'int32',   bytes: 4, make: b => new Int32Array(b) },
    16:  { name: 'float32', bytes: 4, make: b => new Float32Array(b) },
    64:  { name: 'float64', bytes: 8, make: b => new Float64Array(b) },
    256: { name: 'int8',    bytes: 1, make: b => new Int8Array(b) },
    512: { name: 'uint16',  bytes: 2, make: b => new Uint16Array(b) },
    768: { name: 'uint32',  bytes: 4, make: b => new Uint32Array(b) },
};

function now(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function swapBytesInPlace(bytes: Uint8Array, itemSize: number): void {
    for (let i = 0; i < bytes.length; i += itemSize) {
        for (let a = i, b = i + itemSize - 1; a < b; a++, b--) {
            const tmp = bytes[a];
            bytes[a] = bytes[b];
            bytes[b] = tmp;
        }
    }
}

export function computeOrientation(affine: number[][], source: Orientation['source']): Orientation {
    // Asignacion voraz: el par (eje de voxel, eje del mundo) con mayor |coef|
    // primero, para que siempre salga una permutacion valida.
    const pairs: Array<{ a: number; w: number; v: number }> = [];
    for (let a = 0; a < 3; a++) {
        for (let w = 0; w < 3; w++) pairs.push({ a, w, v: Math.abs(affine[w][a]) });
    }
    pairs.sort((p, q) => q.v - p.v);
    const worldOf = [-1, -1, -1];
    const usedW = [false, false, false];
    for (const p of pairs) {
        if (worldOf[p.a] === -1 && !usedW[p.w]) {
            worldOf[p.a] = p.w;
            usedW[p.w] = true;
        }
    }

    // RAS -> Three.js: R -> -X, A -> +Z, S -> +Y
    const threeAxisOfWorld = [0, 2, 1];
    const threeSignOfWorld = [-1, 1, 1];
    const letters = [['L', 'R'], ['P', 'A'], ['I', 'S']];

    const axisToThree: [number, number, number] = [0, 0, 0];
    const axisSign: [number, number, number] = [1, 1, 1];
    let axcodes = '';
    let oblique = false;
    for (let a = 0; a < 3; a++) {
        const w = worldOf[a];
        const coef = affine[w][a];
        const s = coef >= 0 ? 1 : -1;
        axisToThree[a] = threeAxisOfWorld[w];
        axisSign[a] = s * threeSignOfWorld[w];
        axcodes += letters[w][s > 0 ? 1 : 0];
        const norm = Math.hypot(affine[0][a], affine[1][a], affine[2][a]);
        if (norm > 0 && Math.abs(coef) / norm < 0.9999) oblique = true;
    }
    return { source, axisToThree, axisSign, axcodes, oblique };
}

/** Elige la normalizacion a partir del rango real de los datos (plan, F y E.1). */
export function chooseMapping(
    rawMin: number, rawMax: number, isRawU8: boolean, hint: MappingHint | undefined,
    warnings: string[],
): ValueMapping {
    if (hint?.valueKind === 'hu') {
        return { lo: HU_GLOBAL_RANGE[0], hi: HU_GLOBAL_RANGE[1], kind: 'hu', huScale: 1, huOffset: 0 };
    }
    if (hint?.valueKind === 'normalized') {
        return { lo: 0, hi: 1, kind: 'other', huScale: 1, huOffset: 0 };
    }
    if (isRawU8) {
        return { lo: 0, hi: 255, kind: 'other', huScale: 1, huOffset: 0 };
    }
    const eps = 1e-3;
    if (hint?.normalizedFromHu && rawMin >= -eps && rawMax <= 1 + eps) {
        const [a, b] = hint.normalizedFromHu;
        return { lo: 0, hi: 1, kind: 'hu', huScale: b - a, huOffset: a };
    }
    if (rawMin < -500 && rawMin >= -32768 && rawMax <= 32767) {
        // Valores negativos grandes: CT en HU (aire ~ -1000).
        warnings.push(
            `Se asumio que las intensidades estan en HU (minimo ${rawMin.toFixed(1)}); ` +
            `se normaliza con el rango fijo [${HU_GLOBAL_RANGE[0]}, ${HU_GLOBAL_RANGE[1]}].`,
        );
        return { lo: HU_GLOBAL_RANGE[0], hi: HU_GLOBAL_RANGE[1], kind: 'hu', huScale: 1, huOffset: 0 };
    }
    const hi = rawMax > rawMin ? rawMax : rawMin + 1;
    return { lo: rawMin, hi, kind: 'other', huScale: 1, huOffset: 0 };
}

interface DecodedNifti {
    data: TypedArray;
    datatypeCode: number;
    dims: [number, number, number];
    timeCount: number;
    pixDimsMm: [number, number, number];
    affineMm: number[][];
    orientationSource: Orientation['source'];
    slope: number;
    inter: number;
    timeStep: number;
}

/** Lee y valida un NIfTI (comprimido o no). Lanza Error con la causa si esta danado. */
export function decodeNifti(input: ArrayBuffer): DecodedNifti {
    let buf: ArrayBuffer = input;
    if (nifti.isCompressed(buf)) {
        try {
            buf = nifti.decompress(buf) as ArrayBuffer;
        } catch (err) {
            throw new Error(`NIfTI comprimido danado: ${(err as Error).message}`);
        }
    }
    if (!nifti.isNIFTI(buf)) throw new Error('No es un archivo NIfTI (firma invalida)');

    const header = nifti.readHeader(buf);
    const type = DATATYPES[header.datatypeCode];
    if (!type) throw new Error(`Tipo de dato NIfTI no soportado: ${header.datatypeCode}`);

    const ndim = header.dims[0];
    const ni = header.dims[1];
    const nj = ndim >= 2 ? Math.max(1, header.dims[2]) : 1;
    const nk = ndim >= 3 ? Math.max(1, header.dims[3]) : 1;
    const nt = ndim >= 4 ? Math.max(1, header.dims[4]) : 1;
    if (!(ni > 0 && nj > 0 && nk > 0)) throw new Error(`Dimensiones invalidas: ${header.dims.join('x')}`);

    const voxels = ni * nj * nk * nt;
    const needed = voxels * type.bytes;
    const available = buf.byteLength - header.vox_offset;
    if (available < needed) {
        throw new Error(
            `Tamano inconsistente: la cabecera declara ${ni}x${nj}x${nk}x${nt} ${type.name} ` +
            `(${needed} bytes) pero el archivo trae ${Math.max(0, available)} bytes de imagen`,
        );
    }

    const image = nifti.readImage(header, buf);
    // Copia alineada (readImage puede devolver un slice con offset impar).
    const bytes = new Uint8Array(needed);
    bytes.set(new Uint8Array(image, 0, needed));
    if (!header.littleEndian && type.bytes > 1) swapBytesInPlace(bytes, type.bytes);
    const data = type.make(bytes.buffer);

    // xyzt_units: 1 = metro, 2 = mm, 3 = micron.
    const spatialUnit = header.xyzt_units & 0x07;
    const unitToMm = spatialUnit === 1 ? 1000 : spatialUnit === 3 ? 1e-3 : 1;

    let slope = header.scl_slope;
    let inter = header.scl_inter;
    if (!Number.isFinite(slope) || slope === 0) slope = 1;
    if (!Number.isFinite(inter)) inter = 0;

    let orientationSource: Orientation['source'] = 'none';
    if (header.qform_code > 0 && header.sform_code < header.qform_code) orientationSource = 'qform';
    else if (header.sform_code > 0) orientationSource = 'sform';

    const affineMm = header.affine.map((row, r) => row.map(v => (r < 3 ? v * unitToMm : v)));
    const pixDimsMm: [number, number, number] = [
        Math.abs(header.pixDims[1] || 1) * unitToMm,
        Math.abs(header.pixDims[2] || 1) * unitToMm,
        Math.abs(header.pixDims[3] || 1) * unitToMm,
    ];

    return {
        data, datatypeCode: header.datatypeCode, dims: [ni, nj, nk], timeCount: nt,
        pixDimsMm, affineMm, orientationSource, slope, inter,
        timeStep: header.pixDims[4] || 1,
    };
}

export function prepareNifti(input: ArrayBuffer, options: PrepareOptions = {}): PreparedVolume {
    const t0 = now();
    const decoded = decodeNifti(input);
    const t1 = now();
    const prepared = prepareVolume(decoded, options);
    prepared.timings.decodeMs = t1 - t0;
    return prepared;
}

export function prepareVolume(decoded: DecodedNifti, options: PrepareOptions = {}): PreparedVolume {
    const t0 = now();
    const warnings: string[] = [];
    const { data, datatypeCode, slope, inter, timeCount } = decoded;
    const [ni, nj, nk] = decoded.dims;
    const nVox = ni * nj * nk;
    const blockSize = options.blockSize ?? 8;

    // --- orientacion -------------------------------------------------------
    const affineForOrientation = decoded.orientationSource === 'none'
        ? [[decoded.pixDimsMm[0], 0, 0, 0], [0, decoded.pixDimsMm[1], 0, 0], [0, 0, decoded.pixDimsMm[2], 0], [0, 0, 0, 1]]
        : decoded.affineMm;
    const orientation = computeOrientation(affineForOrientation, decoded.orientationSource);
    if (decoded.orientationSource === 'none') {
        warnings.push('El NIfTI no declara qform ni sform: se asume RAS (i -> R, j -> A, k -> S).');
    }
    if (orientation.oblique) {
        warnings.push(`Matriz afin oblicua (${orientation.axcodes}): se usa el eje dominante y se ignora la rotacion residual.`);
    }

    const srcDims = [ni, nj, nk];
    const srcStride = [1, ni, ni * nj];
    const dims: [number, number, number] = [0, 0, 0];
    const voxelSizeMm: [number, number, number] = [0, 0, 0];
    const threeToAxis = [0, 0, 0];
    for (let a = 0; a < 3; a++) {
        const t = orientation.axisToThree[a];
        dims[t] = srcDims[a];
        threeToAxis[t] = a;
        const col = affineForOrientation;
        const norm = Math.hypot(col[0][a], col[1][a], col[2][a]);
        voxelSizeMm[t] = norm > 0 ? norm : decoded.pixDimsMm[a];
    }
    // Paso en el array fuente al avanzar 1 en cada eje de Three.js, y base.
    const srcStep = [0, 0, 0];
    let srcBase = 0;
    for (let t = 0; t < 3; t++) {
        const a = threeToAxis[t];
        const sign = orientation.axisSign[a];
        srcStep[t] = sign * srcStride[a];
        if (sign < 0) srcBase += (srcDims[a] - 1) * srcStride[a];
    }

    // --- rango real y normalizacion ----------------------------------------
    let rawMin = Infinity;
    let rawMax = -Infinity;
    let nonFinite = 0;
    for (let i = 0; i < data.length; i++) {
        const v = data[i];
        if (v < rawMin) rawMin = v;
        if (v > rawMax) rawMax = v;
        else if (v !== v) nonFinite++;
    }
    if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) {
        // Puede haber +-inf en floats: recalcular ignorandolos.
        rawMin = Infinity; rawMax = -Infinity; nonFinite = 0;
        for (let i = 0; i < data.length; i++) {
            const v = data[i];
            if (!Number.isFinite(v)) { nonFinite++; continue; }
            if (v < rawMin) rawMin = v;
            if (v > rawMax) rawMax = v;
        }
    }
    if (nonFinite > 0) warnings.push(`${nonFinite} voxeles NaN/inf (se tratan como el minimo).`);
    if (!Number.isFinite(rawMin)) throw new Error('El volumen no tiene ningun valor finito');
    // Rango ya escalado (slope puede ser negativo).
    const sA = rawMin * slope + inter;
    const sB = rawMax * slope + inter;
    const scaledMin = Math.min(sA, sB);
    const scaledMax = Math.max(sA, sB);

    const isRawU8 = datatypeCode === 2 && slope === 1 && inter === 0;
    const mapping = chooseMapping(scaledMin, scaledMax, isRawU8, options.hint, warnings);

    // --- textura (atlas si timeCount > 1) ----------------------------------
    const tilesX = Math.ceil(Math.pow(timeCount, 1 / 3) - 1e-9);
    const tilesY = tilesX;
    const tilesZ = Math.ceil(timeCount / (tilesX * tilesY));
    const [DX, DY, DZ] = dims;
    const TX = DX * tilesX;
    const TY = DY * tilesY;
    const TZ = DZ * tilesZ;
    const texture = isRawU8 ? new Uint8Array(TX * TY * TZ) : new Uint16Array(TX * TY * TZ);
    const textureU8 = isRawU8 ? texture as Uint8Array : null;
    const textureHalf = isRawU8 ? null : texture as Uint16Array;

    // --- grilla de bloques (solo volumenes estaticos) -----------------------
    const withBlocks = timeCount === 1;
    if (withBlocks && blockSize !== 8) {
        throw new Error('blockSize distinto de 8 no implementado (el bucle usa >> 3)');
    }
    const BX = Math.ceil(DX / blockSize);
    const BY = Math.ceil(DY / blockSize);
    const BZ = Math.ceil(DZ / blockSize);
    const blockMin = withBlocks ? new Float32Array(BX * BY * BZ).fill(Infinity) : null;
    const blockMax = withBlocks ? new Float32Array(BX * BY * BZ).fill(-Infinity) : null;
    const segMin = new Float32Array(BX);
    const segMax = new Float32Array(BX);

    const lo = mapping.lo;
    const inv = 1 / (mapping.hi - mapping.lo);
    const dstStrideY = TX;
    const dstStrideZ = TX * TY;
    const stepX = srcStep[0];

    for (let t = 0; t < timeCount; t++) {
        const tileX = t % tilesX;
        const tileY = Math.floor(t / tilesX) % tilesY;
        const tileZ = Math.floor(t / (tilesX * tilesY));
        const dstTile = tileX * DX + tileY * DY * dstStrideY + tileZ * DZ * dstStrideZ;
        const srcTime = srcBase + t * nVox;

        for (let z = 0; z < DZ; z++) {
            for (let y = 0; y < DY; y++) {
                let s = srcTime + y * srcStep[1] + z * srcStep[2];
                let d = dstTile + y * dstStrideY + z * dstStrideZ;
                if (withBlocks) {
                    segMin.fill(Infinity);
                    segMax.fill(-Infinity);
                }
                for (let x = 0; x < DX; x++, s += stepX, d++) {
                    const raw = data[s];
                    let v: number;
                    if (textureU8) {
                        textureU8[d] = raw;
                        v = raw / 255;
                    } else {
                        v = ((raw * slope + inter) - lo) * inv;
                        v = v > 0 ? (v < 1 ? v : 1) : 0; // NaN -> 0
                        textureHalf![d] = toHalf(v);
                    }
                    if (withBlocks) {
                        const bx = x >> 3;
                        if (v < segMin[bx]) segMin[bx] = v;
                        if (v > segMax[bx]) segMax[bx] = v;
                        // borde de 1 voxel: la interpolacion trilineal del
                        // bloque vecino tambien lee este voxel
                        const r = x & 7;
                        if (r === 0 && bx > 0) {
                            if (v < segMin[bx - 1]) segMin[bx - 1] = v;
                            if (v > segMax[bx - 1]) segMax[bx - 1] = v;
                        } else if (r === 7 && bx + 1 < BX) {
                            if (v < segMin[bx + 1]) segMin[bx + 1] = v;
                            if (v > segMax[bx + 1]) segMax[bx + 1] = v;
                        }
                    }
                }
                if (withBlocks) {
                    const by = y >> 3;
                    const ry = y & 7;
                    const byLo = ry === 0 && by > 0 ? by - 1 : by;
                    const byHi = ry === 7 && by + 1 < BY ? by + 1 : by;
                    const bz = z >> 3;
                    const rz = z & 7;
                    const bzLo = rz === 0 && bz > 0 ? bz - 1 : bz;
                    const bzHi = rz === 7 && bz + 1 < BZ ? bz + 1 : bz;
                    for (let bzz = bzLo; bzz <= bzHi; bzz++) {
                        for (let byy = byLo; byy <= byHi; byy++) {
                            const base = (bzz * BY + byy) * BX;
                            for (let bx = 0; bx < BX; bx++) {
                                if (segMin[bx] < blockMin![base + bx]) blockMin![base + bx] = segMin[bx];
                                if (segMax[bx] > blockMax![base + bx]) blockMax![base + bx] = segMax[bx];
                            }
                        }
                    }
                }
            }
        }
    }

    return {
        dims,
        voxelSizeMm,
        timeCount,
        timeStep: decoded.timeStep,
        atlasTiles: [tilesX, tilesY, tilesZ],
        textureDims: [TX, TY, TZ],
        textureType: isRawU8 ? 'u8' : 'half',
        texture,
        mapping,
        rawMin: scaledMin,
        rawMax: scaledMax,
        blocks: withBlocks ? { size: blockSize, dims: [BX, BY, BZ], min: blockMin!, max: blockMax! } : null,
        orientation,
        source: options.keepSource ? data : null,
        sourceDims: [ni, nj, nk],
        sourceSlope: slope,
        sourceInter: inter,
        affine: decoded.affineMm,
        datatypeCode,
        warnings,
        timings: { decodeMs: 0, convertMs: now() - t0 },
    };
}

/** Coordenada de textura (Three.js) del voxel (i, j, k) del archivo. */
export function sourceToTextureCoord(v: PreparedVolume, i: number, j: number, k: number): [number, number, number] {
    const src = [i, j, k];
    const out: [number, number, number] = [0, 0, 0];
    for (let a = 0; a < 3; a++) {
        const t = v.orientation.axisToThree[a];
        out[t] = v.orientation.axisSign[a] > 0 ? src[a] : v.dims[t] - 1 - src[a];
    }
    return out;
}

export function transferablesOf(v: PreparedVolume): ArrayBuffer[] {
    const list: ArrayBuffer[] = [v.texture.buffer as ArrayBuffer];
    if (v.blocks) list.push(v.blocks.min.buffer as ArrayBuffer, v.blocks.max.buffer as ArrayBuffer);
    if (v.source) list.push(v.source.buffer as ArrayBuffer);
    return list;
}
