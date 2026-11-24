import type * as THREE from 'three';
import type { RenderConfig, RenderConfigId } from '../renderer/configs.ts';
import type { EffectiveDefines } from '../renderer/VolumeRenderer.ts';
import type { MappingHint, Orientation, ValueMapping } from '../renderer/volumeData.ts';

export type Vec3 = [number, number, number];

export interface CameraPose {
    position: Vec3;
    target: Vec3;
    up?: Vec3;
    /** Perspectiva: campo de vision vertical en grados. */
    fov?: number;
    orthographic?: boolean;
    /** Ortografica: alto visible en unidades del mundo (con zoom 1). */
    orthoHeight?: number;
    zoom?: number;
}

/** Una vista fija para la captura SSIM (bench/views.json). */
export interface ViewSpec {
    id: string;
    camera: CameraPose;
    /** Preset de FT (transferFunction.ts). */
    preset?: string;
    /** Ventana de contraste en valor de textura [0, 1] (minPalette/maxPalette). */
    window?: [number, number];
    cutoff?: [number, number];
    alphaMultiplier?: number;
    /** Recorte como fraccion de la caja del volumen por eje (0 = minimo, 1 = maximo). */
    clip?: { min: Vec3; max: Vec3 };
}

export interface LoadReport {
    url: string | null;
    cache: RequestCache | null;
    /** ms desde la marca 'solicitud'. */
    marks: Record<string, number>;
    totalMs: number;
    bytes: number;
    transferSize: number | null;
    encodedBodySize: number | null;
    decodedBodySize: number | null;
    dims: Vec3;
    voxels: number;
    timeCount: number;
    textureBytes: number;
    bytesPerVoxel: number;
    voxelSizeMm: Vec3;
    decodeMs: number;
    convertMs: number;
    warnings: string[];
    mapping: ValueMapping;
    orientation: Orientation;
}

export interface VolumeInfo {
    dims: Vec3;
    sourceDims: Vec3;
    voxelSizeMm: Vec3;
    timeCount: number;
    mapping: ValueMapping;
    orientation: Orientation;
    affine: number[][];
    rawMin: number;
    rawMax: number;
    datatypeCode: number;
    textureType: 'u8' | 'half';
    textureBytes: number;
    mmPerWorldUnit: number;
    blocks: { dims: Vec3; total: number } | null;
    warnings: string[];
}

export interface LoadOptions {
    cache?: RequestCache;
    hint?: MappingHint;
    headers?: Record<string, string>;
}

/**
 * API de depuracion/medicion. Se expone como `window.__axial` solo en
 * desarrollo o en modo benchmark (?bench=1), y es lo unico que usa el arnes.
 */
export interface AxialApi {
    readonly renderer: THREE.WebGLRenderer;
    loadUrl(url: string, options?: LoadOptions): Promise<LoadReport>;
    loadStudy(studyId: string, lod: 'preview' | 'full', options?: LoadOptions & { token?: string }): Promise<LoadReport>;
    getVolumeInfo(): VolumeInfo | null;
    /** Intensidad del archivo (con scl_slope/scl_inter) en el voxel (i, j, k) del NIfTI, como nibabel. */
    sampleAt(i: number, j: number, k: number): number;
    /** Valor que quedo en la textura (float16 decodificado) para ese mismo voxel. */
    textureValueAt(i: number, j: number, k: number): number;
    /** RGBA en [0, 1] que el shader obtiene de la FT para el valor normalizado n (ya con la ventana). */
    evalTransferFunction(n: number): [number, number, number, number];
    evalTransferFunctionHu(hu: number): [number, number, number, number];
    listPresets(): Array<{ id: string; name: string; space: string; description: string }>;
    setPreset(id: string): void;
    getPreset(): string;
    setConfig(id: RenderConfigId, stepVoxels?: number): RenderConfig;
    getRenderState(): { config: RenderConfig; effective: EffectiveDefines; stepVoxels: number; interacting: boolean };
    setForceInteracting(value: boolean): void;
    setWindow(min: number, max: number): void;
    setCutoff(min: number, max: number): void;
    setAlphaMultiplier(value: number): void;
    setClipFraction(min: Vec3, max: Vec3): void;
    setJitter(enabled: boolean): void;
    getCamera(): CameraPose;
    setCamera(pose: CameraPose): void;
    /** Aplica camara + FT + contraste + recorte. Devuelve el preset usado. */
    applyView(view: ViewSpec, fallbackPreset?: string): string;
    setBackground(hex: string): void;
    setSize(width: number, height: number, pixelRatio?: number): void;
    /** Reemplaza el bucle principal (null lo restaura). */
    setAnimationLoop(callback: ((time: number) => void) | null): void;
    /** Un fotograma completo (uniforms + render) sin mover la camara con OrbitControls. */
    renderFrame(): void;
    /** Bloquea hasta que la GPU termine lo encolado (readPixels de 1 pixel). */
    syncGpu(): void;
    /** Clasifica los bloques ya (sin debounce). */
    flushClassification(): { emptyBlocks: number; totalBlocks: number } | null;
    /** Render en reposo a un render target size x size, en mosaicos (evita el TDR de Windows). */
    captureImage(size: number, tile?: number): Promise<{ dataUrl: string; width: number; height: number; renderMs: number }>;
    /** Camara ortografica: mm que representa un pixel de una imagen de `heightPx` de alto. */
    getPixelSizeMm(heightPx: number): number | null;
    gpuInfo(): { vendor: string | null; renderer: string | null; max3DTextureSize: number };
}
