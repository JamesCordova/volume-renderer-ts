/**
 * Estadisticos de tiempos de fotograma para mostrar en vivo y para dejar un
 * resumen en el JSON. El analisis "oficial" lo hace tools/analysis (Python)
 * sobre el array crudo; esto es solo una vista rapida.
 *
 * Ojo con los nombres:
 *  - fpsP1 = percentil 1 de los FPS por fotograma (los fotogramas mas lentos)
 *  - frameMsP99 = percentil 99 del tiempo de fotograma; fpsP1 ≈ 1000 / frameMsP99
 */
export interface FrameSummary {
    frames: number;
    fpsMean: number;
    fpsMedian: number;
    fpsP1: number;
    fpsMin: number;
    frameMsMedian: number;
    frameMsP99: number;
    frameMsMax: number;
    /** Heuristica: la mediana coincide con una frecuencia de monitor tipica -> probablemente limitado por vsync. */
    possiblyVsyncCapped: boolean;
}

function quantile(sorted: number[], q: number): number {
    if (sorted.length === 0) return NaN;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function summarizeFrames(frameMs: number[]): FrameSummary {
    const ms = frameMs.filter(v => v > 0).sort((a, b) => a - b);
    const fps = ms.map(v => 1000 / v).sort((a, b) => a - b);
    const totalMs = ms.reduce((a, b) => a + b, 0);
    const medianFps = quantile(fps, 0.5);
    const refreshRates = [60, 75, 90, 120, 144, 165, 240];
    const capped = refreshRates.some(hz => Math.abs(medianFps - hz) / hz < 0.02)
        && quantile(fps, 0.9) < medianFps * 1.05;
    return {
        frames: ms.length,
        fpsMean: ms.length ? (1000 * ms.length) / totalMs : NaN,
        fpsMedian: medianFps,
        fpsP1: quantile(fps, 0.01),
        fpsMin: fps.length ? fps[0] : NaN,
        frameMsMedian: quantile(ms, 0.5),
        frameMsP99: quantile(ms, 0.99),
        frameMsMax: ms.length ? ms[ms.length - 1] : NaN,
        possiblyVsyncCapped: capped,
    };
}
