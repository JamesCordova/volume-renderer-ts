/**
 * Clasificacion de bloques vacios para el salto de espacio vacio (plan, A.4).
 *
 * Un bloque de 8^3 voxeles es "vacio" si la opacidad que le asigna la FT es
 * nula para TODO valor posible dentro de su [min, max] (que ya incluye 1
 * voxel de borde, ver volumeData.ts), despues de aplicar exactamente la misma
 * cadena que el shader: multiplicador/suma, umbrales de corte, ventana
 * (minPalette/maxPalette) y multiplicador de alfa. Se rehace al cambiar la FT
 * o el contraste; es O(bloques) gracias a AlphaRangeMax.
 */
import { TF_SIZE, type AlphaRangeMax } from './transferFunction.ts';
import type { BlockGrid } from './volumeData.ts';

export interface ClassifyParams {
    valueMultiplier: number;
    valueAdded: number;
    minCutoff: number;
    maxCutoff: number;
    minPalette: number;
    maxPalette: number;
    alphaMultiplier: number;
}

/**
 * Margen sobre [min, max] por la precision de float16 en la textura (un ulp
 * en [0,5, 1) es 2^-11 ~ 4,9e-4) y por el filtrado trilineal de la GPU.
 */
const VALUE_EPS = 2e-3;

/** Escribe 255 (vacio) o 0 en `out` por bloque. Devuelve la cantidad de bloques vacios. */
export function classifyBlocks(
    blocks: BlockGrid, p: ClassifyParams, alphaMax: AlphaRangeMax, out: Uint8Array,
): number {
    const n = blocks.min.length;
    if (out.length !== n) throw new Error('Tamano de salida distinto a la grilla de bloques');
    if (p.alphaMultiplier <= 0) {
        out.fill(255);
        return n;
    }
    const window = p.maxPalette - p.minPalette;
    let empty = 0;
    for (let b = 0; b < n; b++) {
        const mn = blocks.min[b] - VALUE_EPS;
        const mx = blocks.max[b] + VALUE_EPS;
        let v0 = mn * p.valueMultiplier + p.valueAdded;
        let v1 = mx * p.valueMultiplier + p.valueAdded;
        if (v0 > v1) { const t = v0; v0 = v1; v1 = t; }
        const a = Math.max(v0, p.minCutoff);
        const c = Math.min(v1, p.maxCutoff);
        let isEmpty: boolean;
        if (!(a <= c)) {
            isEmpty = true;
        } else {
            let lo: number;
            let hi: number;
            if (window === 0) {
                lo = 0;
                hi = TF_SIZE - 1;
            } else {
                let n0 = (a - p.minPalette) / window;
                let n1 = (c - p.minPalette) / window;
                if (n0 > n1) { const t = n0; n0 = n1; n1 = t; }
                n0 = Math.min(1, Math.max(0, n0));
                n1 = Math.min(1, Math.max(0, n1));
                lo = Math.max(0, Math.min(TF_SIZE - 1, Math.floor(n0 * TF_SIZE - 0.5)));
                hi = Math.max(0, Math.min(TF_SIZE - 1, Math.ceil(n1 * TF_SIZE - 0.5)));
            }
            isEmpty = alphaMax.query(lo, hi) === 0;
        }
        out[b] = isEmpty ? 255 : 0;
        if (isEmpty) empty++;
    }
    return empty;
}
