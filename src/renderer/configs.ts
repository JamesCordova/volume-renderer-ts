/**
 * Configuraciones del algoritmo evaluadas (Tabla 14 de la tesis) y la
 * visualizacion de referencia para el SSIM. Las usan la UI de desarrollo y
 * el arnes de medicion (src/bench) -- una sola fuente de verdad.
 */
export type RenderConfigId = 'C0' | 'C1' | 'C2' | 'C3' | 'C4' | 'REF';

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
    C4:  { id: 'C4',  label: 'C4 (completa)',         earlyTermination: true,  emptySpaceSkipping: true,  adaptiveStep: true,  stepVoxels: 0.5,  interactiveStepVoxels: 2.0 },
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
