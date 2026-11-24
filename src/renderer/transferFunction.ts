/**
 * Funcion de transferencia (FT) 1D RGBA (plan, A.2).
 *
 * - Se define con puntos de control {valor, color, alfa}, en HU (presets por
 *   estructura para CT) o directamente en valor de textura [0, 1].
 * - Se rasteriza en CPU a una tabla de TF_SIZE texeles RGBA8 que el shader
 *   lee con filtrado lineal.
 * - La opacidad `alpha` esta definida para el paso de referencia
 *   Δs0 = 0,5 voxeles; el shader la corrige para otros pasos con
 *   α' = 1 - (1 - α)^(Δs/Δs0).
 * Sin three.js: lo usan tambien el clasificador de bloques y __axial.
 */
import { texToHu, type ValueMapping } from './volumeData.ts';

export const TF_SIZE = 1024;

export interface TFPoint {
    value: number;
    color: [number, number, number];
    alpha: number;
}

export interface TransferFunctionPreset {
    id: string;
    name: string;
    description: string;
    /** 'hu': los valores de los puntos estan en Unidades Hounsfield. 'tex': en [0, 1]. */
    space: 'hu' | 'tex';
    points: TFPoint[];
}

const IVORY: [number, number, number] = [0.96, 0.92, 0.82];
const SKIN: [number, number, number] = [0.93, 0.74, 0.62];

export const TF_PRESETS: TransferFunctionPreset[] = [
    {
        id: 'hueso',
        name: 'Hueso',
        description: 'Muestra solo el tejido oseo (> 150 UH). El hueso cortical, mas denso, se ve mas opaco y claro que el esponjoso.',
        space: 'hu',
        points: [
            { value: -1024, color: IVORY, alpha: 0 },
            { value: 150, color: IVORY, alpha: 0 },
            { value: 300, color: [0.9, 0.82, 0.68], alpha: 0.25 },
            { value: 700, color: IVORY, alpha: 0.6 },
            { value: 3071, color: [1, 1, 1], alpha: 0.85 },
        ],
    },
    {
        id: 'tejido_blando',
        name: 'Tejido blando',
        description: 'Grasa (amarillo, casi transparente), musculo y organos (rojo) entre -100 y 150 UH; el hueso queda como referencia.',
        space: 'hu',
        points: [
            { value: -1024, color: [0, 0, 0], alpha: 0 },
            { value: -200, color: [0.9, 0.75, 0.45], alpha: 0 },
            { value: -100, color: [0.9, 0.75, 0.45], alpha: 0.01 },
            { value: -20, color: [0.9, 0.7, 0.45], alpha: 0.01 },
            { value: 20, color: [0.75, 0.25, 0.2], alpha: 0.04 },
            { value: 80, color: [0.85, 0.35, 0.3], alpha: 0.06 },
            { value: 150, color: [0.9, 0.5, 0.4], alpha: 0.04 },
            { value: 300, color: IVORY, alpha: 0.3 },
            { value: 3071, color: [1, 1, 1], alpha: 0.6 },
        ],
    },
    {
        id: 'pulmon',
        name: 'Pulmon y via aerea',
        description: 'Parenquima pulmonar (-900 a -500 UH) semitransparente; el resto del cuerpo se oculta para ver el arbol bronquial y los pulmones.',
        space: 'hu',
        points: [
            { value: -1024, color: [0, 0, 0], alpha: 0 },
            { value: -930, color: [0.95, 0.6, 0.6], alpha: 0 },
            { value: -850, color: [0.95, 0.6, 0.6], alpha: 0.015 },
            { value: -600, color: [0.95, 0.72, 0.72], alpha: 0.03 },
            { value: -450, color: [0.95, 0.72, 0.72], alpha: 0 },
            { value: 3071, color: [0, 0, 0], alpha: 0 },
        ],
    },
    {
        id: 'piel',
        name: 'Piel y contorno',
        description: 'Superficie del cuerpo: la transicion aire-piel (alrededor de -300 UH) se vuelve opaca y muestra la forma externa.',
        space: 'hu',
        points: [
            { value: -1024, color: SKIN, alpha: 0 },
            { value: -500, color: SKIN, alpha: 0 },
            { value: -100, color: SKIN, alpha: 0.5 },
            { value: 3071, color: [0.97, 0.86, 0.8], alpha: 0.6 },
        ],
    },
    {
        id: 'rampa_gris',
        name: 'Rampa en grises',
        description: 'Generica (cualquier volumen): opacidad y brillo crecen con la intensidad.',
        space: 'tex',
        points: [
            { value: 0, color: [0, 0, 0], alpha: 0 },
            { value: 0.1, color: [0.1, 0.1, 0.1], alpha: 0 },
            { value: 1, color: [1, 1, 1], alpha: 0.35 },
        ],
    },
    {
        id: 'umbral',
        name: 'Umbral (medicion)',
        description: 'Blanco y opaco en todo el rango: lo visible lo deciden solo los umbrales de corte. Para medir tamanos (CP-R01, criterio de media altura).',
        space: 'tex',
        points: [
            { value: 0, color: [1, 1, 1], alpha: 1 },
            { value: 1, color: [1, 1, 1], alpha: 1 },
        ],
    },
    {
        id: 'rampa_calida',
        name: 'Rampa calida',
        description: 'Generica (cualquier volumen): de rojo oscuro a amarillo claro.',
        space: 'tex',
        points: [
            { value: 0, color: [0.2, 0, 0], alpha: 0 },
            { value: 0.1, color: [0.4, 0.05, 0.02], alpha: 0 },
            { value: 0.5, color: [0.9, 0.35, 0.1], alpha: 0.12 },
            { value: 1, color: [1, 0.95, 0.6], alpha: 0.4 },
        ],
    },
];

export function getPreset(id: string): TransferFunctionPreset {
    const preset = TF_PRESETS.find(p => p.id === id);
    if (!preset) throw new Error(`Preset de FT desconocido: ${id}`);
    return preset;
}

/** Interpolacion lineal por tramos de los puntos de control (extremos constantes). */
export function evalPoints(points: TFPoint[], value: number): [number, number, number, number] {
    if (value <= points[0].value) {
        const p = points[0];
        return [p.color[0], p.color[1], p.color[2], p.alpha];
    }
    for (let i = 1; i < points.length; i++) {
        const b = points[i];
        if (value <= b.value) {
            const a = points[i - 1];
            const f = b.value === a.value ? 1 : (value - a.value) / (b.value - a.value);
            return [
                a.color[0] + (b.color[0] - a.color[0]) * f,
                a.color[1] + (b.color[1] - a.color[1]) * f,
                a.color[2] + (b.color[2] - a.color[2]) * f,
                a.alpha + (b.alpha - a.alpha) * f,
            ];
        }
    }
    const p = points[points.length - 1];
    return [p.color[0], p.color[1], p.color[2], p.alpha];
}

/** Valor en el espacio del preset que corresponde al texel i (centro del texel). */
export function presetValueOfTexel(preset: TransferFunctionPreset, i: number, mapping: ValueMapping): number {
    const tex = (i + 0.5) / TF_SIZE;
    return preset.space === 'hu' ? texToHu(tex, mapping) : tex;
}

/**
 * Rasteriza el preset a RGBA8 (TF_SIZE x 1). Un preset en HU necesita un
 * volumen con `mapping.kind === 'hu'`; si no lo es, lanza.
 */
export function buildTransferTable(preset: TransferFunctionPreset, mapping: ValueMapping): Uint8Array {
    if (preset.space === 'hu' && mapping.kind !== 'hu') {
        throw new Error(`El preset "${preset.name}" esta en HU y el volumen cargado no`);
    }
    const table = new Uint8Array(TF_SIZE * 4);
    for (let i = 0; i < TF_SIZE; i++) {
        const rgba = evalPoints(preset.points, presetValueOfTexel(preset, i, mapping));
        for (let c = 0; c < 4; c++) table[i * 4 + c] = Math.round(Math.min(1, Math.max(0, rgba[c])) * 255);
    }
    return table;
}

/**
 * Lo mismo que hace el shader con `texture(transferFunction, vec2(n, 0.5))`
 * y filtrado lineal: mezcla los dos texeles vecinos al centro. Devuelve RGBA
 * en [0, 1] (CP-R03).
 */
export function sampleTransferTable(table: Uint8Array, n: number): [number, number, number, number] {
    const x = Math.min(1, Math.max(0, n)) * TF_SIZE - 0.5;
    const i0 = Math.max(0, Math.min(TF_SIZE - 1, Math.floor(x)));
    const i1 = Math.min(TF_SIZE - 1, i0 + 1);
    const f = Math.max(0, Math.min(1, x - i0));
    const out: [number, number, number, number] = [0, 0, 0, 0];
    for (let c = 0; c < 4; c++) {
        out[c] = ((1 - f) * table[i0 * 4 + c] + f * table[i1 * 4 + c]) / 255;
    }
    return out;
}

/**
 * Maximo del canal alfa en un rango de texeles [lo, hi] en O(1) (sparse
 * table). Lo usa el clasificador de bloques: con 64^3 bloques no se puede
 * recorrer el rango de la FT por cada uno.
 */
export class AlphaRangeMax {
    #levels: Uint8Array[] = [];

    constructor(table: Uint8Array) {
        const base = new Uint8Array(TF_SIZE);
        for (let i = 0; i < TF_SIZE; i++) base[i] = table[i * 4 + 3];
        this.#levels.push(base);
        for (let k = 1; (1 << k) <= TF_SIZE; k++) {
            const prev = this.#levels[k - 1];
            const span = 1 << (k - 1);
            const level = new Uint8Array(TF_SIZE - (1 << k) + 1);
            for (let i = 0; i < level.length; i++) level[i] = Math.max(prev[i], prev[i + span]);
            this.#levels.push(level);
        }
    }

    /** Alfa maximo (0..255) en los texeles lo..hi inclusive. */
    query(lo: number, hi: number): number {
        if (hi < lo) return 0;
        const k = 31 - Math.clz32(hi - lo + 1);
        const level = this.#levels[k];
        return Math.max(level[lo], level[hi - (1 << k) + 1]);
    }
}
