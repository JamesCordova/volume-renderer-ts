import * as THREE from 'three';
import { TF_SIZE } from './transferFunction.ts';
import type { PreparedVolume } from './volumeData.ts';
import { DEFAULT_ALPHA_MAX, REFERENCE_STEP_VOXELS } from './configs.ts';

const vertexShader = `
varying vec2 vUv;
varying float near;
varying float far;
varying mat4 invProjView;

void main() {
    gl_Position = vec4(position.xy, 0.0, 1.0);
    vUv = uv;
    near = projectionMatrix[3][2] / (projectionMatrix[2][2] - 1.0);
    far = projectionMatrix[3][2] / (projectionMatrix[2][2] + 1.0);
    invProjView = inverse(projectionMatrix * viewMatrix);
}`;

const fragmentShader = `
/*
 * Raycasting volumetrico (Tabla 10 de la tesis). Dos caminos:
 *  - USE_TRANSFER_FUNCTION: camino "medico" -- FT RGBA, correccion de
 *    opacidad por Δs y aceleraciones (EARLY_TERMINATION,
 *    EMPTY_SPACE_SKIPPING). El paso adaptativo es el uniform stepVoxels,
 *    que App.ts cambia mientras se interactua.
 *  - el original (paleta PNG + coeficiente de extincion) para los demos.
 * El muestreo esta alineado a una grilla fija a lo largo del rayo:
 * t_k = t0 + k * Δs (t0 = entrada + jitter * Δs), asi el salto de espacio
 * vacio cae exactamente en las mismas muestras que sin aceleracion.
 */
#if RENDER_MEAN_VALUE == 0 && (USE_POINT_LIGHTS || USE_DIR_LIGHTS) || RENDER_NORMALS
uniform float normalEpsilon;
#endif

#if RENDER_NORMALS == 0
uniform float minPaletteValue;
uniform float maxPaletteValue;
uniform float alphaMultiplier;
 #if USE_TRANSFER_FUNCTION
uniform sampler2D transferFunction;
uniform float refStepVoxels;
 #else
uniform sampler2D palette;
  #if RENDER_MEAN_VALUE == 0
uniform float cutoffFadeRange;
  #endif
 #endif
#endif
uniform float valueMultiplier;
uniform float valueAdded;
uniform float minCutoffValue;
uniform float maxCutoffValue;
uniform vec3 clipMin;
uniform vec3 clipMax;
uniform float stepVoxels;

#if EARLY_TERMINATION
uniform float alphaMax;
#endif

#if EMPTY_SPACE_SKIPPING
uniform sampler3D blockEmpty;
uniform vec3 blockGridSize;
#endif

#if RENDER_MEAN_VALUE == 0 && USE_EXTINCTION_COEFFICIENT && RENDER_NORMALS == 0 && USE_TRANSFER_FUNCTION == 0
 #if USE_VALUE_AS_EXTINCTION_COEFFICIENT == 0
uniform float extinctionCoefficient;
 #endif
uniform float extinctionMultiplier;
#endif

uniform float time;
uniform float random;
uniform float jitterScale;

#if USE_VOLUMETRIC_DEPTH_TEST
uniform sampler2D depthTexture;
#endif

uniform vec3 volumeOrigin;
#if USE_CUSTOM_VALUE_FUNCTION
uniform vec3 volumeSize;

float sampleValue(float x, float y, float z, float t) {
{function}
}
#else
uniform sampler3D volumeAtlas;
uniform vec3 atlasResolution;
uniform vec3 volumeResolution;
uniform vec3 voxelSize;
uniform float timeCount;

float sampleValue(vec3 position, vec3 volumeUvOffset0, vec3 volumeUvOffset1, float volumeT) {
    vec3 volumeVoxel = (position - volumeOrigin) / voxelSize;
    vec3 volumeUv = (volumeVoxel + 0.5) / volumeResolution;

 #if SINGLE_VOLUME
    return texture(volumeAtlas, volumeUv).r;
 #else
    vec3 uv0 = volumeUvOffset0 + volumeUv / atlasResolution;
    vec3 uv1 = volumeUvOffset1 + volumeUv / atlasResolution;

    float value0 = texture(volumeAtlas, uv0).r;
    float value1 = texture(volumeAtlas, uv1).r;

    return mix(value0, value1, volumeT);
 #endif
}
#endif

#if (USE_POINT_LIGHTS || USE_DIR_LIGHTS) && RENDER_NORMALS == 0
 #if USE_POINT_LIGHTS && NUM_POINT_LIGHTS > 0
struct PointLight {
    vec3 color;
    vec3 position;
    float distance;
};
uniform PointLight pointLights[NUM_POINT_LIGHTS];
 #endif
 #if USE_DIR_LIGHTS && NUM_DIR_LIGHTS > 0
struct DirectionalLight {
    vec3 direction;
    vec3 color;
};
uniform DirectionalLight directionalLights[NUM_DIR_LIGHTS];
 #endif
#endif

varying vec2 vUv;
varying float near;
varying float far;
varying mat4 invProjView;

void main() {
    vec2 ndc = vUv * 2.0 - 1.0;
    vec4 farWorld = invProjView * vec4(ndc, 1.0, 1.0);
    farWorld /= farWorld.w;

#if ORTHOGRAPHIC
    // En ortografica los rayos son paralelos: el origen es el punto del
    // plano cercano de este pixel, no la posicion de la camara.
    vec4 nearWorld = invProjView * vec4(ndc, -1.0, 1.0);
    nearWorld /= nearWorld.w;
    vec3 rayOrigin = nearWorld.xyz;
#else
    vec3 rayOrigin = cameraPosition;
#endif
    vec3 rayDirection = normalize(farWorld.xyz - rayOrigin);
    vec3 dirSign = vec3(greaterThanEqual(rayDirection, vec3(0.0))) * 2.0 - 1.0;
    vec3 invDir = 1.0 / (dirSign * max(abs(rayDirection), vec3(1e-8)));

#if USE_VOLUMETRIC_DEPTH_TEST
    float z = texture(depthTexture, vUv).r;
    float depth = -((near * far) / ((far - near) * z - far));
#endif

#if USE_CUSTOM_VALUE_FUNCTION == 0
    vec3 volumeMax = volumeOrigin + (volumeResolution - 1.0) * voxelSize;

 #if SINGLE_VOLUME
    vec3 volumeUvOffset0 = vec3(0.0);
    vec3 volumeUvOffset1 = vec3(0.0);
    float volumeT = 0.0;
 #else
    int volumeIndex0 = int(time) % int(timeCount);
    int volumeIndex1 = (volumeIndex0 + 1) % int(timeCount);
    float volumeT = fract(time);

    int atlasResolutionX = int(atlasResolution.x);
    int atlasResolutionY = int(atlasResolution.y);

    int volume0X = volumeIndex0 % atlasResolutionX;
    int volume0Y = (volumeIndex0 / atlasResolutionX) % atlasResolutionY;
    int volume0Z = volumeIndex0 / (atlasResolutionX * atlasResolutionY);

    int volume1X = volumeIndex1 % atlasResolutionX;
    int volume1Y = (volumeIndex1 / atlasResolutionX) % atlasResolutionY;
    int volume1Z = volumeIndex1 / (atlasResolutionX * atlasResolutionY);

    vec3 volumeUvOffset0 = vec3(float(volume0X), float(volume0Y), float(volume0Z)) / atlasResolution;
    vec3 volumeUvOffset1 = vec3(float(volume1X), float(volume1Y), float(volume1Z)) / atlasResolution;
 #endif
#else
    vec3 volumeMax = volumeOrigin + volumeSize;
#endif

    // Pasos 2-4: interseccion con el cubo ya recortado por los planos.
    vec3 boxMin = max(volumeOrigin, clipMin);
    vec3 boxMax = min(volumeMax, clipMax);

    vec3 t1 = (boxMin - rayOrigin) * invDir;
    vec3 t2 = (boxMax - rayOrigin) * invDir;
    vec3 tMin = min(t1, t2);
    vec3 tMax = max(t1, t2);
    float tNear = max(max(tMin.x, tMin.y), tMin.z);
    float tFar  = min(min(tMax.x, tMax.y), tMax.z);

    if (tNear > tFar || tFar < 0.0) {
        discard;
    }
    float tStart = max(tNear, 0.0);

#if USE_CUSTOM_VALUE_FUNCTION
    float stepWorld = (tFar - tStart) / float(RAY_STEPS);
#else
    // Δs en voxeles -> longitud en el mundo (el voxel mas chico si es anisotropico).
    float stepWorld = stepVoxels * min(min(voxelSize.x, voxelSize.y), voxelSize.z);
#endif

#if RENDER_NORMALS == 0
 #if RENDER_MEAN_VALUE
    float valueSum  = 0.0;
    float weightSum = 0.0;
 #else
    vec4 alphaBlendedColor = vec4(0.0);
  #if USE_TRANSFER_FUNCTION
    float opacityExponent = stepVoxels / refStepVoxels;
  #endif
 #endif
#else
    gl_FragColor = vec4(0.0);
#endif

#if USE_RANDOM_START
    // jitterScale = 0 apaga el ruido por pixel sin recompilar (C4 lo hace al interactuar).
    float jitter = jitterScale * fract(random + fract(sin(dot(rayDirection, vec3(12.9898, 78.233, 45.164))) * 43758.5453));
#else
    float jitter = 0.0;
#endif
    float t0 = tStart + jitter * stepWorld;
    float k = 0.0;

    for (int i = 0; i < MAX_STEPS; i++) {
        float t = t0 + k * stepWorld;
        if (t > tFar) break;

        vec3 position = rayOrigin + rayDirection * t;

#if EMPTY_SPACE_SKIPPING
        // Paso 8: si el bloque es vacio, saltar al primer punto de la grilla
        // de muestreo despues de su salida.
        vec3 blockCoord = (position - volumeOrigin) / (voxelSize * BLOCK_SIZE);
        ivec3 block = clamp(ivec3(floor(blockCoord)), ivec3(0), ivec3(blockGridSize) - 1);
        if (texelFetch(blockEmpty, block, 0).r > 0.5) {
            vec3 bMin = volumeOrigin + vec3(block) * BLOCK_SIZE * voxelSize;
            vec3 bMax = bMin + BLOCK_SIZE * voxelSize;
            vec3 tx = max((bMin - rayOrigin) * invDir, (bMax - rayOrigin) * invDir);
            float tExit = min(min(tx.x, tx.y), tx.z);
            k = max(ceil((tExit - t0) / stepWorld), k + 1.0);
            continue;
        }
#endif

#if USE_CUSTOM_VALUE_FUNCTION
        vec3 local = position - volumeOrigin;
        float sampledValue = sampleValue(local.x, local.y, local.z, time);
#else
        float sampledValue = sampleValue(position, volumeUvOffset0, volumeUvOffset1, volumeT);
#endif
        // Paso 10: rango y umbrales de contraste.
        float scaledValue = sampledValue * valueMultiplier + valueAdded;
        float stepWeight = step(minCutoffValue, scaledValue) * step(scaledValue, maxCutoffValue);

#if USE_VOLUMETRIC_DEPTH_TEST
        stepWeight *= step(t, depth);
#endif

#if RENDER_MEAN_VALUE && RENDER_NORMALS == 0
        valueSum  += scaledValue * stepWorld * stepWeight;
        weightSum += stepWorld * stepWeight;
#else
 #if USE_POINT_LIGHTS || USE_DIR_LIGHTS || RENDER_NORMALS
  #if USE_CUSTOM_VALUE_FUNCTION
        vec3 delta = vec3(
            sampleValue(local.x + normalEpsilon, local.y, local.z, time) - sampledValue,
            sampleValue(local.x, local.y + normalEpsilon, local.z, time) - sampledValue,
            sampleValue(local.x, local.y, local.z + normalEpsilon, time) - sampledValue);
  #else
        vec3 delta = vec3(
            sampleValue(position + vec3(normalEpsilon, 0.0, 0.0), volumeUvOffset0, volumeUvOffset1, volumeT) - sampledValue,
            sampleValue(position + vec3(0.0, normalEpsilon, 0.0), volumeUvOffset0, volumeUvOffset1, volumeT) - sampledValue,
            sampleValue(position + vec3(0.0, 0.0, normalEpsilon), volumeUvOffset0, volumeUvOffset1, volumeT) - sampledValue);
  #endif
        delta = mix(vec3(0, 1, 0), delta, step(1e-7, dot(delta, delta)));
  #if INVERT_NORMALS
        vec3 normal = normalize(-delta);
  #else
        vec3 normal = normalize(delta);
  #endif

  #if RENDER_NORMALS
        if (stepWeight > 0.0) {
            gl_FragColor = vec4(normal * 0.5 + vec3(0.5), 1.0);
            break;
        }
  #else
        vec3 addedLights = vec3(0.0);

        vec3 viewPosition = (viewMatrix * vec4(position, 1.0)).xyz;
        vec3 viewNormal   = normalize((viewMatrix * vec4(normal, 0.0)).xyz);

   #if USE_POINT_LIGHTS && NUM_POINT_LIGHTS > 0
        for(int l = 0; l < NUM_POINT_LIGHTS; l++) {
            vec3 lightDirection = normalize(pointLights[l].position - viewPosition);
            float strength = max(1.0 - (distance(viewPosition, pointLights[l].position) / pointLights[l].distance), 0.0);
            addedLights += clamp(dot(lightDirection, viewNormal), 0.0, 1.0) * pointLights[l].color * strength;
        }
   #endif
   #if USE_DIR_LIGHTS && NUM_DIR_LIGHTS > 0
        for(int l = 0; l < NUM_DIR_LIGHTS; l++) {
            vec3 lightDirection = directionalLights[l].direction;
            addedLights += clamp(dot(lightDirection, viewNormal), 0.0, 1.0) * directionalLights[l].color;
        }
   #endif
  #endif
 #endif

 #if RENDER_NORMALS == 0
        float normalizedValue = clamp((scaledValue - minPaletteValue) / (maxPaletteValue - minPaletteValue), 0.0, 1.0);

  #if USE_TRANSFER_FUNCTION
        // Pasos 11-12: FT y correccion de opacidad. Los multiplicadores se
        // aplican ANTES de la correccion, nunca despues.
        vec4 tf = texture(transferFunction, vec2(normalizedValue, 0.5));
        float alpha = clamp(tf.a * alphaMultiplier, 0.0, 1.0) * stepWeight;
        alpha = 1.0 - pow(max(1.0 - alpha, 0.0), opacityExponent);
        vec4 color = vec4(tf.rgb, alpha);
  #else
   #if USE_EXTINCTION_COEFFICIENT == 0
        float alpha = 1.0;
   #elif USE_VALUE_AS_EXTINCTION_COEFFICIENT
        float alpha = 1.0 - exp(-scaledValue * extinctionMultiplier * stepWorld);
   #else
        float alpha = 1.0 - exp(-extinctionCoefficient * extinctionMultiplier * stepWorld);
   #endif
        alpha *= stepWeight * alphaMultiplier;

        alpha *= smoothstep(0.0, cutoffFadeRange + 1e-6, min(scaledValue - minCutoffValue, maxCutoffValue - scaledValue));
        alpha = clamp(alpha, 0.0, 1.0);

        vec4 color = vec4(texture(palette, vec2(normalizedValue, 0.5)).rgb, alpha);
  #endif

  #if USE_POINT_LIGHTS || USE_DIR_LIGHTS
        color.rgb *= addedLights;
  #endif

        // Paso 13: composicion de adelante hacia atras.
        alphaBlendedColor.rgb += color.rgb * color.a * (1.0 - alphaBlendedColor.a);
        alphaBlendedColor.a   += (1.0 - alphaBlendedColor.a) * color.a;

  #if EARLY_TERMINATION
        // Paso 14
        if (alphaBlendedColor.a >= alphaMax) break;
  #endif
 #endif
#endif
        k += 1.0;
    }

#if RENDER_NORMALS == 0
 #if RENDER_MEAN_VALUE
    float meanValue       = valueSum / max(weightSum, 1e-6);
    float normalizedMean  = clamp((meanValue - minPaletteValue) / (maxPaletteValue - minPaletteValue), 1e-7, 1.0 - 1e-7);
    float alpha = step(minCutoffValue, meanValue) * step(meanValue, maxCutoffValue) * alphaMultiplier;
    alpha = clamp(alpha, 0.0, 1.0);
    gl_FragColor = vec4(texture(palette, vec2(normalizedMean, 0.5)).rgb * alpha, alpha);
 #else
    gl_FragColor = alphaBlendedColor;
 #endif
#endif
}`;

export interface VolumeRendererOptions {
    customFunction?: string | null;
    useVolumetricDepthTest?: boolean;
    useExtinctionCoefficient?: boolean;
    useValueAsExtinctionCoefficient?: boolean;
    usePointLights?: boolean;
    useDirectionalLights?: boolean;
    useRandomStart?: boolean;
    renderMeanValue?: boolean;
    invertNormals?: boolean;
    renderNormals?: boolean;
    /** Solo para las funciones custom (demos): cantidad fija de muestras por rayo. */
    raySteps?: number;
    /** Camino medico: FT RGBA con correccion de opacidad (default true). */
    useTransferFunction?: boolean;
    earlyTermination?: boolean;
    emptySpaceSkipping?: boolean;
    /** Δs en reposo (voxeles). Junto con interactiveStepVoxels define MAX_STEPS. */
    stepVoxels?: number;
    interactiveStepVoxels?: number;
    orthographic?: boolean;
}

/** Lo que de verdad quedo compilado (algunas opciones se apagan solas, ver updateMaterial). */
export interface EffectiveDefines {
    useTransferFunction: boolean;
    earlyTermination: boolean;
    emptySpaceSkipping: boolean;
    maxSteps: number;
}

interface AtlasUniform {
    value: THREE.Data3DTexture | null;
    data?: Uint16Array;
}

export interface VolumeUniforms {
    depthTexture:          { value: THREE.Texture | null };
    volumeOrigin:          { value: THREE.Vector3 };
    volumeSize:            { value: THREE.Vector3 };
    volumeAtlas:           AtlasUniform;
    atlasResolution:       { value: THREE.Vector3 };
    volumeResolution:      { value: THREE.Vector3 };
    voxelSize:             { value: THREE.Vector3 };
    clipMin:               { value: THREE.Vector3 };
    clipMax:               { value: THREE.Vector3 };
    timeCount:             { value: number };
    time:                  { value: number };
    random:                { value: number };
    jitterScale:           { value: number };
    normalEpsilon:         { value: number };
    palette:               { value: THREE.Texture | null };
    minPaletteValue:       { value: number };
    maxPaletteValue:       { value: number };
    minCutoffValue:        { value: number };
    maxCutoffValue:        { value: number };
    cutoffFadeRange:       { value: number };
    valueMultiplier:       { value: number };
    valueAdded:            { value: number };
    extinctionCoefficient: { value: number };
    extinctionMultiplier:  { value: number };
    alphaMultiplier:       { value: number };
    transferFunction:      { value: THREE.DataTexture | null };
    stepVoxels:            { value: number };
    refStepVoxels:         { value: number };
    alphaMax:              { value: number };
    blockEmpty:            { value: THREE.Data3DTexture | null };
    blockGridSize:         { value: THREE.Vector3 };
}

export type VolumeSamplerFn = (
    xi: number, yi: number, zi: number,
    x: number,  y: number,  z: number,
    t: number,
) => number;

export const BLOCK_SIZE = 8;

export default class VolumeRenderer extends THREE.Mesh {
    declare material: THREE.ShaderMaterial;

    uniforms: VolumeUniforms = {
        depthTexture:          { value: null },
        volumeOrigin:          { value: new THREE.Vector3() },
        volumeSize:            { value: new THREE.Vector3() },
        volumeAtlas:           { value: null },
        atlasResolution:       { value: new THREE.Vector3() },
        volumeResolution:      { value: new THREE.Vector3() },
        voxelSize:             { value: new THREE.Vector3() },
        clipMin:               { value: new THREE.Vector3(-1e10, -1e10, -1e10) },
        clipMax:               { value: new THREE.Vector3(1e10, 1e10, 1e10) },
        timeCount:             { value: 0.0 },
        time:                  { value: 0.0 },
        random:                { value: 0.0 },
        jitterScale:           { value: 1.0 },
        normalEpsilon:         { value: 0.01 },
        palette:               { value: null },
        minPaletteValue:       { value: 0.0 },
        maxPaletteValue:       { value: 1.0 },
        minCutoffValue:        { value: 1e-3 },
        maxCutoffValue:        { value: 1.0 - 1e-3 },
        cutoffFadeRange:       { value: 0.0 },
        valueMultiplier:       { value: 1.0 },
        valueAdded:            { value: 0.0 },
        extinctionCoefficient: { value: 1.0 },
        extinctionMultiplier:  { value: 1.0 },
        alphaMultiplier:       { value: 1.0 },
        transferFunction:      { value: null },
        stepVoxels:            { value: REFERENCE_STEP_VOXELS },
        refStepVoxels:         { value: REFERENCE_STEP_VOXELS },
        alphaMax:              { value: DEFAULT_ALPHA_MAX },
        blockEmpty:            { value: null },
        blockGridSize:         { value: new THREE.Vector3(1, 1, 1) },
    };

    /** Ultimas opciones pedidas: setVolume recompila con ellas (MAX_STEPS depende del volumen). */
    #options: VolumeRendererOptions = {};
    effective: EffectiveDefines = { useTransferFunction: false, earlyTermination: false, emptySpaceSkipping: false, maxSteps: 0 };

    constructor() {
        super(new THREE.PlaneGeometry(2, 2));
        this.name = 'VolumeRenderer';
        this.renderOrder = 1000;
        this.frustumCulled = false;
        this.updateMaterial();
    }

    get options(): Readonly<VolumeRendererOptions> {
        return this.#options;
    }

    /** Muestras maximas por rayo para el volumen y el Δs minimo actuales. */
    #computeMaxSteps(minStepVoxels: number): number {
        const res = this.uniforms.volumeResolution.value;
        const vs = this.uniforms.voxelSize.value;
        const minVoxel = Math.min(vs.x, vs.y, vs.z);
        if (!(minVoxel > 0) || res.x < 1) return 1;
        const diag = Math.hypot((res.x - 1) * vs.x, (res.y - 1) * vs.y, (res.z - 1) * vs.z);
        return Math.ceil(diag / (minStepVoxels * minVoxel)) + 2;
    }

    updateMaterial(options: VolumeRendererOptions = this.#options): void {
        this.#options = { ...options };
        const customFunction = options.customFunction ?? null;
        const isCustom = customFunction !== null;
        const renderNormals = options.renderNormals ?? false;
        const renderMeanValue = options.renderMeanValue ?? false;

        // La FT y las aceleraciones son del camino de volumen real; los demos
        // de funciones custom y los modos de depuracion siguen con la paleta.
        const useTF = (options.useTransferFunction ?? true) && !isCustom && !renderNormals && !renderMeanValue
            && this.uniforms.transferFunction.value !== null;
        const singleVolume = !isCustom && this.uniforms.timeCount.value === 1;
        const ess = useTF && singleVolume && (options.emptySpaceSkipping ?? false)
            && this.uniforms.blockEmpty.value !== null;
        const early = useTF && (options.earlyTermination ?? false);

        const restStep = options.stepVoxels ?? REFERENCE_STEP_VOXELS;
        const interactiveStep = options.interactiveStepVoxels ?? restStep;
        const raySteps = options.raySteps ?? 64;
        const maxSteps = isCustom ? raySteps + 2 : this.#computeMaxSteps(Math.min(restStep, interactiveStep));

        const defines: Record<string, number> = {
            USE_CUSTOM_VALUE_FUNCTION:           +isCustom,
            USE_VOLUMETRIC_DEPTH_TEST:           +(options.useVolumetricDepthTest ?? false),
            RENDER_MEAN_VALUE:                   +renderMeanValue,
            USE_EXTINCTION_COEFFICIENT:          +(options.useExtinctionCoefficient ?? true),
            USE_VALUE_AS_EXTINCTION_COEFFICIENT: +(options.useValueAsExtinctionCoefficient ?? false),
            USE_POINT_LIGHTS:                    +(options.usePointLights ?? false),
            USE_DIR_LIGHTS:                      +(options.useDirectionalLights ?? false),
            USE_RANDOM_START:                    +(options.useRandomStart ?? true),
            INVERT_NORMALS:                      +(options.invertNormals ?? false),
            RENDER_NORMALS:                      +renderNormals,
            RAY_STEPS:                           raySteps,
            MAX_STEPS:                           maxSteps,
            USE_TRANSFER_FUNCTION:               +useTF,
            EARLY_TERMINATION:                   +early,
            EMPTY_SPACE_SKIPPING:                +ess,
            SINGLE_VOLUME:                       +singleVolume,
            ORTHOGRAPHIC:                        +(options.orthographic ?? false),
            BLOCK_SIZE:                          BLOCK_SIZE,
        };
        // BLOCK_SIZE se usa como float en GLSL
        const definesForShader: Record<string, string | number> = { ...defines, BLOCK_SIZE: `${BLOCK_SIZE}.0` };

        this.effective = { useTransferFunction: useTF, earlyTermination: early, emptySpaceSkipping: ess, maxSteps };

        const lights = !!defines.USE_POINT_LIGHTS || !!defines.USE_DIR_LIGHTS;

        const uniforms: Record<string, { value: unknown }> = lights
            ? THREE.UniformsUtils.merge([THREE.UniformsLib.lights, {}])
            : {};

        uniforms.volumeOrigin    = this.uniforms.volumeOrigin;
        uniforms.time            = this.uniforms.time;
        uniforms.random          = this.uniforms.random;
        uniforms.jitterScale     = this.uniforms.jitterScale;
        uniforms.minCutoffValue  = this.uniforms.minCutoffValue;
        uniforms.maxCutoffValue  = this.uniforms.maxCutoffValue;
        uniforms.cutoffFadeRange = this.uniforms.cutoffFadeRange;
        uniforms.valueMultiplier = this.uniforms.valueMultiplier;
        uniforms.valueAdded      = this.uniforms.valueAdded;
        uniforms.clipMin         = this.uniforms.clipMin;
        uniforms.clipMax         = this.uniforms.clipMax;
        uniforms.stepVoxels      = this.uniforms.stepVoxels;

        if (defines.RENDER_NORMALS || (!defines.RENDER_MEAN_VALUE &&
            (defines.USE_POINT_LIGHTS || defines.USE_DIR_LIGHTS))) {
            uniforms.normalEpsilon = this.uniforms.normalEpsilon;
        }

        if (!defines.RENDER_NORMALS) {
            uniforms.palette         = this.uniforms.palette;
            uniforms.minPaletteValue = this.uniforms.minPaletteValue;
            uniforms.maxPaletteValue = this.uniforms.maxPaletteValue;
            uniforms.alphaMultiplier = this.uniforms.alphaMultiplier;
            uniforms.transferFunction = this.uniforms.transferFunction;
            uniforms.refStepVoxels   = this.uniforms.refStepVoxels;
        }

        uniforms.alphaMax      = this.uniforms.alphaMax;
        uniforms.blockEmpty    = this.uniforms.blockEmpty;
        uniforms.blockGridSize = this.uniforms.blockGridSize;

        if (defines.USE_VOLUMETRIC_DEPTH_TEST) {
            uniforms.depthTexture = this.uniforms.depthTexture;
        }

        if (defines.USE_CUSTOM_VALUE_FUNCTION) {
            uniforms.volumeSize = this.uniforms.volumeSize;
        } else {
            uniforms.volumeAtlas      = this.uniforms.volumeAtlas;
            uniforms.atlasResolution  = this.uniforms.atlasResolution;
            uniforms.volumeResolution = this.uniforms.volumeResolution;
            uniforms.voxelSize        = this.uniforms.voxelSize;
            uniforms.timeCount        = this.uniforms.timeCount;
        }

        if (!defines.RENDER_MEAN_VALUE) {
            if (!defines.USE_VALUE_AS_EXTINCTION_COEFFICIENT) {
                uniforms.extinctionCoefficient = this.uniforms.extinctionCoefficient;
            }
            uniforms.extinctionMultiplier = this.uniforms.extinctionMultiplier;
        }

        this.material?.dispose();

        this.material = new THREE.ShaderMaterial({
            vertexShader,
            fragmentShader: defines.USE_CUSTOM_VALUE_FUNCTION
                ? fragmentShader.replace('{function}', customFunction!)
                : fragmentShader,
            uniforms,
            defines: definesForShader,
            depthTest: false,
            depthWrite: false,
            transparent: true,
            premultipliedAlpha: true,
            lights,
        });
    }

    /** FT RGBA8 de TF_SIZE texeles (ver transferFunction.ts). */
    setTransferTable(table: Uint8Array): void {
        const existing = this.uniforms.transferFunction.value;
        if (existing && existing.image.width === TF_SIZE) {
            (existing.image.data as Uint8Array).set(table);
            existing.needsUpdate = true;
            return;
        }
        const texture = new THREE.DataTexture(new Uint8Array(table), TF_SIZE, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.wrapS = THREE.ClampToEdgeWrapping;
        texture.wrapT = THREE.ClampToEdgeWrapping;
        texture.generateMipmaps = false;
        texture.needsUpdate = true;
        this.uniforms.transferFunction.value = texture;
        this.updateMaterial();
    }

    /**
     * Sube un volumen preparado por el worker (volumeData.ts). `worldScale`
     * pasa de mm a unidades del mundo; el volumen queda centrado en el origen.
     */
    setVolume(volume: PreparedVolume, worldScale: number): void {
        const [TX, TY, TZ] = volume.textureDims;
        const texture = new THREE.Data3DTexture(volume.texture, TX, TY, TZ);
        texture.format = THREE.RedFormat;
        texture.type = volume.textureType === 'u8' ? THREE.UnsignedByteType : THREE.HalfFloatType;
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.wrapS = THREE.ClampToEdgeWrapping;
        texture.wrapT = THREE.ClampToEdgeWrapping;
        texture.wrapR = THREE.ClampToEdgeWrapping;
        texture.unpackAlignment = 1;
        texture.generateMipmaps = false;
        texture.needsUpdate = true;

        this.uniforms.volumeAtlas.value?.dispose();
        this.uniforms.volumeAtlas.value = texture;
        this.uniforms.volumeAtlas.data = undefined;

        const [DX, DY, DZ] = volume.dims;
        const voxel = new THREE.Vector3(...volume.voxelSizeMm).multiplyScalar(worldScale);
        this.uniforms.volumeResolution.value.set(DX, DY, DZ);
        this.uniforms.atlasResolution.value.set(...volume.atlasTiles);
        this.uniforms.voxelSize.value.copy(voxel);
        this.uniforms.volumeOrigin.value.set(
            -(DX - 1) * voxel.x / 2,
            -(DY - 1) * voxel.y / 2,
            -(DZ - 1) * voxel.z / 2,
        );
        this.uniforms.timeCount.value = volume.timeCount;

        this.uniforms.blockEmpty.value?.dispose();
        this.uniforms.blockEmpty.value = null;
        if (volume.blocks) {
            const [BX, BY, BZ] = volume.blocks.dims;
            const flags = new Uint8Array(BX * BY * BZ); // 0 = no vacio hasta clasificar
            const blockTex = new THREE.Data3DTexture(flags, BX, BY, BZ);
            blockTex.format = THREE.RedFormat;
            blockTex.type = THREE.UnsignedByteType;
            blockTex.minFilter = THREE.NearestFilter;
            blockTex.magFilter = THREE.NearestFilter;
            blockTex.unpackAlignment = 1;
            blockTex.generateMipmaps = false;
            blockTex.needsUpdate = true;
            this.uniforms.blockEmpty.value = blockTex;
            this.uniforms.blockGridSize.value.set(BX, BY, BZ);
        }

        this.updateMaterial();
    }

    /** Banderas por bloque (255 = vacio) calculadas por emptySpace.ts. */
    updateBlockFlags(flags: Uint8Array): void {
        const tex = this.uniforms.blockEmpty.value;
        if (!tex) return;
        (tex.image.data as Uint8Array).set(flags);
        tex.needsUpdate = true;
    }

    // --- Camino original (demos: funciones custom, OBJ, torus knot) ---------

    createAtlasTexture(
        volumeResolution: THREE.Vector3,
        volumeOrigin: THREE.Vector3,
        voxelSize: THREE.Vector3,
        timeCount: number,
        textureFilter = THREE.LinearFilter,
    ): void {
        const atlasResolutionX = Math.ceil(Math.pow(timeCount, 1 / 3));
        const atlasResolutionY = atlasResolutionX;
        const atlasResolutionZ = Math.ceil(timeCount / (atlasResolutionX * atlasResolutionY));
        const atlasResolution  = new THREE.Vector3(atlasResolutionX, atlasResolutionY, atlasResolutionZ);

        const textureSizeX = volumeResolution.x * atlasResolutionX;
        const textureSizeY = volumeResolution.y * atlasResolutionY;
        const textureSizeZ = volumeResolution.z * atlasResolutionZ;

        const voxels  = new Uint16Array(textureSizeX * textureSizeY * textureSizeZ);
        const texture = new THREE.Data3DTexture(voxels, textureSizeX, textureSizeY, textureSizeZ);

        texture.format    = THREE.RedFormat;
        texture.type      = THREE.HalfFloatType;
        texture.minFilter = textureFilter;
        texture.magFilter = textureFilter;
        texture.wrapS     = THREE.ClampToEdgeWrapping;
        texture.wrapT     = THREE.ClampToEdgeWrapping;
        texture.wrapR     = THREE.ClampToEdgeWrapping;
        texture.unpackAlignment = 1;

        this.uniforms.volumeAtlas.value?.dispose();
        this.uniforms.blockEmpty.value?.dispose();
        this.uniforms.blockEmpty.value = null;

        this.uniforms.volumeAtlas.value = texture;
        this.uniforms.volumeAtlas.data  = voxels;
        this.uniforms.atlasResolution.value.copy(atlasResolution);
        this.uniforms.volumeResolution.value.copy(volumeResolution);
        this.uniforms.volumeOrigin.value.copy(volumeOrigin);
        this.uniforms.voxelSize.value.copy(voxelSize);
        this.uniforms.timeCount.value = timeCount;

        this.updateMaterial();
    }

    updateAtlasTexture(
        sampler: VolumeSamplerFn,
        timeOffset: number | null = null,
        timeCount: number | null = null,
    ): { minValue: number; maxValue: number } {
        const { x: atlasResolutionX, y: atlasResolutionY } = this.uniforms.atlasResolution.value;
        const { x: volumeResolutionX, y: volumeResolutionY, z: volumeResolutionZ } = this.uniforms.volumeResolution.value;
        const { x: volumeOriginX, y: volumeOriginY, z: volumeOriginZ } = this.uniforms.volumeOrigin.value;
        const { x: voxelSizeX, y: voxelSizeY, z: voxelSizeZ } = this.uniforms.voxelSize.value;

        const textureSizeX = volumeResolutionX * atlasResolutionX;
        const textureSizeY = volumeResolutionY * atlasResolutionY;

        let minValue = Number.POSITIVE_INFINITY;
        let maxValue = Number.NEGATIVE_INFINITY;

        this.uniforms.volumeAtlas.value!.needsUpdate = true;
        const voxels = this.uniforms.volumeAtlas.data!;

        const start = timeOffset ?? 0;
        const count = timeCount ?? this.uniforms.timeCount.value;
        const end   = start + Math.min(count, this.uniforms.timeCount.value);

        for (let t = start; t < end; t++) {
            const volumeIndexX = t % atlasResolutionX;
            const volumeIndexY = Math.floor(t / atlasResolutionX) % atlasResolutionY;
            const volumeIndexZ = Math.floor(t / (atlasResolutionX * atlasResolutionY));

            for (let xi = 0; xi < volumeResolutionX; xi++) {
                for (let yi = 0; yi < volumeResolutionY; yi++) {
                    for (let zi = 0; zi < volumeResolutionZ; zi++) {
                        const value = sampler(
                            xi, yi, zi,
                            xi * voxelSizeX + volumeOriginX,
                            yi * voxelSizeY + volumeOriginY,
                            zi * voxelSizeZ + volumeOriginZ,
                            t,
                        );

                        minValue = Math.min(minValue, value);
                        maxValue = Math.max(maxValue, value);

                        const xai = volumeIndexX * volumeResolutionX + xi;
                        const yai = volumeIndexY * volumeResolutionY + yi;
                        const zai = volumeIndexZ * volumeResolutionZ + zi;
                        const i   = xai + yai * textureSizeX + zai * textureSizeX * textureSizeY;

                        voxels[i] = THREE.DataUtils.toHalfFloat(value);
                    }
                }
            }
        }

        return { minValue, maxValue };
    }
}
