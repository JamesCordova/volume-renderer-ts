import type { CameraPose, Vec3 } from './types.ts';

/**
 * Trayectoria de camara determinista (Tabla 13): rotacion de 360° alrededor
 * del eje vertical en `rotationSeconds` y luego acercamiento + alejamiento en
 * `zoomSeconds`. Depende solo del tiempo transcurrido de la corrida, nunca
 * del raton: dos corridas ven exactamente las mismas poses en los mismos
 * instantes, aunque cada una dibuje una cantidad distinta de fotogramas.
 */
export interface TrajectorySpec {
    rotationSeconds: number;
    zoomSeconds: number;
    /** Distancia minima del acercamiento como fraccion de la inicial. */
    zoomFactor: number;
}

export const DEFAULT_TRAJECTORY: TrajectorySpec = { rotationSeconds: 20, zoomSeconds: 10, zoomFactor: 0.5 };

export function trajectoryDuration(spec: TrajectorySpec): number {
    return spec.rotationSeconds + spec.zoomSeconds;
}

export function trajectoryPose(base: CameraPose, spec: TrajectorySpec, seconds: number): CameraPose {
    const [tx, ty, tz] = base.target;
    const ox = base.position[0] - tx;
    const oy = base.position[1] - ty;
    const oz = base.position[2] - tz;

    let angle = 0;
    let distanceFactor = 1;
    if (seconds < spec.rotationSeconds) {
        angle = (2 * Math.PI * seconds) / spec.rotationSeconds;
    } else {
        const u = Math.min(1, (seconds - spec.rotationSeconds) / spec.zoomSeconds);
        // 1 -> zoomFactor -> 1 suave (medio seno)
        distanceFactor = 1 - (1 - spec.zoomFactor) * Math.sin(Math.PI * u);
    }
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const rx = c * ox + s * oz;
    const rz = -s * ox + c * oz;
    const position: Vec3 = [tx + rx * distanceFactor, ty + oy * distanceFactor, tz + rz * distanceFactor];
    // En ortografica el acercamiento es zoom, no distancia.
    if (base.orthographic) {
        return { ...base, position: [tx + rx, ty + oy, tz + rz], zoom: (base.zoom ?? 1) / distanceFactor };
    }
    return { ...base, position };
}
