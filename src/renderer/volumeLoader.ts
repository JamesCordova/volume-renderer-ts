import type { PrepareOptions, PreparedVolume } from './volumeData.ts';

/**
 * Cliente del Web Worker del cargador. Un solo worker reutilizado; cada
 * pedido lleva un id para no confundir respuestas si se piden dos cargas
 * seguidas.
 */
let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (v: PreparedVolume) => void; reject: (e: Error) => void }>();

function getWorker(): Worker {
    if (worker) return worker;
    worker = new Worker(new URL('./volumeLoader.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<{ id: number; ok: boolean; volume?: PreparedVolume; error?: string }>) => {
        const entry = pending.get(event.data.id);
        if (!entry) return;
        pending.delete(event.data.id);
        if (event.data.ok) entry.resolve(event.data.volume!);
        else entry.reject(new Error(event.data.error));
    };
    worker.onerror = (event) => {
        for (const entry of pending.values()) entry.reject(new Error(event.message || 'Error en el worker del cargador'));
        pending.clear();
    };
    return worker;
}

/** El buffer se transfiere al worker: despues de llamar, `buffer` queda vacio. */
export function prepareVolumeInWorker(buffer: ArrayBuffer, options: PrepareOptions = {}): Promise<PreparedVolume> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        getWorker().postMessage({ id, buffer, options }, [buffer]);
    });
}
