/**
 * Marcas de tiempo de la carga de un volumen (RF12, plan B.1):
 *   solicitud -> descargado -> parseado -> textura_subida -> primer_fotograma
 * Ademas de guardarlas, las publica con performance.mark() para verlas en la
 * pestana Performance de las herramientas de desarrollo.
 */
export const LOAD_MARKS = ['solicitud', 'descargado', 'parseado', 'textura_subida', 'primer_fotograma'] as const;
export type LoadMark = typeof LOAD_MARKS[number];

export class LoadTimeline {
    #marks = new Map<string, number>();
    readonly id = Math.random().toString(36).slice(2, 8);

    mark(name: LoadMark | string): void {
        const t = performance.now();
        this.#marks.set(name, t);
        try {
            performance.mark(`axial:${this.id}:${name}`);
        } catch {
            // performance.mark puede fallar con nombres repetidos en navegadores viejos; no es critico
        }
    }

    has(name: string): boolean {
        return this.#marks.has(name);
    }

    /** ms relativos a 'solicitud' (o a la primera marca). */
    relative(): Record<string, number> {
        const start = this.#marks.get('solicitud') ?? Math.min(...this.#marks.values());
        const out: Record<string, number> = {};
        for (const [name, t] of this.#marks) out[name] = Math.round((t - start) * 1000) / 1000;
        return out;
    }

    totalMs(): number {
        const rel = this.relative();
        return rel.primer_fotograma ?? Math.max(0, ...Object.values(rel));
    }
}
