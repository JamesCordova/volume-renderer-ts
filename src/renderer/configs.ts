/**
 * Configuraciones del algoritmo evaluadas (Tabla 14 de la tesis) y la
 * visualizacion de referencia para el SSIM. Las usan la UI de desarrollo y
 * el arnes de medicion (src/bench) -- una sola fuente de verdad.
 */
export type RenderConfigId = 'C0' | 'C1' | 'C2' | 'C3' | 'C4' | 'C4v1' | 'REF';

export interface RenderConfig {
    id: RenderConfigId;
    label: string;
    earlyTermination: boolean;
    emptySpaceSkipping: boolean;
    adaptiveStep: boolean;
    /** Δs en reposo, en voxeles. */
    stepVoxels: number;
    /** Δs mientras se interactua (solo si adaptiveStep). */
    interactiveStepVoxels: number;
    /**
     * Tope del paso de interaccion en mm (solo si adaptiveStep): el paso efectivo es
     * min(interactiveStepVoxels, tope / voxel mas chico), nunca menor que stepVoxels.
     * Con voxeles de 4 mm (preview) queda en 0,5 (no se degrada) y con 1 mm (full) en 1.
     */
    interactiveMaxStepMm?: number;
    /** Jitter durante la interaccion (si false, el ruido por pixel se apaga al rotar). */
    interactiveJitter?: boolean;
}

/** Δs0: el paso para el que esta definida la opacidad de la FT. */
export const REFERENCE_STEP_VOXELS = 0.5;
/** Umbral de la terminacion temprana. */
export const DEFAULT_ALPHA_MAX = 0.95;

export const RENDER_CONFIGS: Record<RenderConfigId, RenderConfig> = {
    C0:  { id: 'C0',  label: 'C0 (base)',             earlyTermination: false, emptySpaceSkipping: false, adaptiveStep: false, stepVoxels: 0.5,  interactiveStepVoxels: 0.5 },
    C1:  { id: 'C1',  label: 'C1 (terminacion)',      earlyTermination: true,  emptySpaceSkipping: false, adaptiveStep: false, stepVoxels: 0.5,  interactiveStepVoxels: 0.5 },
    C2:  { id: 'C2',  label: 'C2 (espacio vacio)',    earlyTermination: false, emptySpaceSkipping: true,  adaptiveStep: false, stepVoxels: 0.5,  interactiveStepVoxels: 0.5 },
    C3:  { id: 'C3',  label: 'C3 (terminacion + vacio)', earlyTermination: true, emptySpaceSkipping: true, adaptiveStep: false, stepVoxels: 0.5, interactiveStepVoxels: 0.5 },
    // Revision posterior a la medicion oficial (2026-11-28, ver
    // intern-talk/resultados-medicion-oficial.md): con Δs de interaccion = 2 el SSIM durante
    // la interaccion quedaba < 0,85 (cabeza full y todos los preview). Ahora: 1 voxel con
    // tope de 2 mm (preview 0,5 / full 1) y sin jitter mientras se rota.
    C4:  { id: 'C4',  label: 'C4 (completa)',         earlyTermination: true,  emptySpaceSkipping: true,  adaptiveStep: true,  stepVoxels: 0.5,  interactiveStepVoxels: 1.0, interactiveMaxStepMm: 2.0, interactiveJitter: false },
    // C4 tal como se midio en la corrida oficial (paso de interaccion 2, con jitter).
    C4v1: { id: 'C4v1', label: 'C4 original (Δs int. 2)', earlyTermination: true, emptySpaceSkipping: true, adaptiveStep: true, stepVoxels: 0.5, interactiveStepVoxels: 2.0 },
    REF: { id: 'REF', label: 'Referencia (Δs 0,25)',  earlyTermination: false, emptySpaceSkipping: false, adaptiveStep: false, stepVoxels: 0.25, interactiveStepVoxels: 0.25 },
};

export const RENDER_CONFIG_IDS = Object.keys(RENDER_CONFIGS) as RenderConfigId[];

/** Copia de una configuracion con otro Δs (barrido 0,5 / 1 / 2 con C3). */
export function withStep(config: RenderConfig, stepVoxels: number): RenderConfig {
    return {
        ...config,
        stepVoxels,
        interactiveStepVoxels: config.adaptiveStep ? config.interactiveStepVoxels : stepVoxels,
    };
}
