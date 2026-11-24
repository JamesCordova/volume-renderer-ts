/**
 * Conversion rapida float32 -> float16 (bits) con tablas precalculadas
 * (metodo de van der Zijp, "Fast Half Float Conversions"). Es el mismo
 * resultado que THREE.DataUtils.toHalfFloat pero sin llamada de funcion ni
 * clamps por valor: en un volumen de 10^8 voxeles eso es la diferencia entre
 * segundos y decenas de segundos. No importa three.js (se usa dentro del Web
 * Worker del cargador).
 */

const baseTable = new Uint16Array(512);
const shiftTable = new Uint8Array(512);

for (let i = 0; i < 256; i++) {
    const e = i - 127;
    if (e < -24) {
        baseTable[i] = 0x0000;
        baseTable[i | 0x100] = 0x8000;
        shiftTable[i] = 24;
        shiftTable[i | 0x100] = 24;
    } else if (e < -14) {
        baseTable[i] = 0x0400 >> (-e - 14);
        baseTable[i | 0x100] = (0x0400 >> (-e - 14)) | 0x8000;
        shiftTable[i] = -e - 1;
        shiftTable[i | 0x100] = -e - 1;
    } else if (e <= 15) {
        baseTable[i] = (e + 15) << 10;
        baseTable[i | 0x100] = ((e + 15) << 10) | 0x8000;
        shiftTable[i] = 13;
        shiftTable[i | 0x100] = 13;
    } else if (e < 128) {
        baseTable[i] = 0x7c00;
        baseTable[i | 0x100] = 0xfc00;
        shiftTable[i] = 24;
        shiftTable[i | 0x100] = 24;
    } else {
        baseTable[i] = 0x7c00;
        baseTable[i | 0x100] = 0xfc00;
        shiftTable[i] = 13;
        shiftTable[i | 0x100] = 13;
    }
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

export function toHalf(value: number): number {
    f32[0] = value;
    const f = u32[0];
    const idx = (f >>> 23) & 0x1ff;
    return baseTable[idx] + ((f & 0x007fffff) >>> shiftTable[idx]);
}

/** Inverso (solo para pruebas y para sampleAt en modo desarrollo). */
export function fromHalf(h: number): number {
    const s = (h & 0x8000) ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const m = h & 0x3ff;
    if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
    if (e === 31) return m ? NaN : s * Infinity;
    return s * Math.pow(2, e - 15) * (1 + m / 1024);
}
