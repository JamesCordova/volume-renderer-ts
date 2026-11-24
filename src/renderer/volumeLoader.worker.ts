/// <reference lib="webworker" />
/**
 * Web Worker del cargador: decodifica el NIfTI, lo reorienta, lo normaliza y
 * arma la textura + la grilla de bloques fuera del hilo principal (plan, F).
 * Los ArrayBuffer van y vuelven como transferables: no se copian.
 */
import { prepareNifti, transferablesOf, type PrepareOptions } from './volumeData.ts';

interface Request {
    id: number;
    buffer: ArrayBuffer;
    options: PrepareOptions;
}

self.onmessage = (event: MessageEvent<Request>) => {
    const { id, buffer, options } = event.data;
    try {
        const volume = prepareNifti(buffer, options);
        (self as unknown as Worker).postMessage({ id, ok: true, volume }, transferablesOf(volume));
    } catch (err) {
        (self as unknown as Worker).postMessage({ id, ok: false, error: (err as Error).message });
    }
};
