import * as THREE from 'three';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import * as BufferGeometryUtils from 'three/addons/utils/BufferGeometryUtils.js';
import GUI from 'lil-gui';
import VolumeRenderer from './renderer/VolumeRenderer.ts';
import VolumeSamplers from './renderer/VolumeSamplers.ts';
import type { VolumeRendererOptions } from './renderer/VolumeRenderer.ts';
import { RENDER_CONFIGS, RENDER_CONFIG_IDS, withStep, type RenderConfig, type RenderConfigId } from './renderer/configs.ts';
import {
    AlphaRangeMax, TF_PRESETS, buildTransferTable, getPreset, sampleTransferTable,
} from './renderer/transferFunction.ts';
import { classifyBlocks } from './renderer/emptySpace.ts';
import { prepareVolumeInWorker } from './renderer/volumeLoader.ts';
import { fromHalf } from './renderer/halfFloat.ts';
import { huToTex, sourceToTextureCoord, type MappingHint, type PreparedVolume } from './renderer/volumeData.ts';
import {
    AxialApiClient, DEFAULT_API_BASE_URL, studyVolumeUrl, volumeHintFor, type Study,
} from './api/client.ts';
import { useAxialStore, type VolumeLoadOptions } from './ui/store/axial.ts';
import { useSceneStore } from './ui/store/scene.ts';
import { LoadTimeline } from './bench/timeline.ts';
import { isBenchMode, runBench } from './bench/runner.ts';
import type { AxialApi, CameraPose, LoadReport, Vec3, ViewSpec } from './bench/types.ts';

const samples: Record<string, string> = {
    'Animated Smoke': 'nifti_samples/fds_smoke.nii.gz',
    'Chris TI MRI':   'nifti_samples/chris_t1.nii.gz',
    'Iguana':         'nifti_samples/Iguana.nii.gz',
};

const API_BASE_URL = (import.meta.env.VITE_AXIAL_API_URL as string | undefined) ?? DEFAULT_API_BASE_URL;
const BENCH = isBenchMode();
/** __axial y la copia de los datos originales (sampleAt) solo en desarrollo o benchmark. */
const EXPOSE_API = import.meta.env.DEV || BENCH;
/** Semilla fija del jitter: nunca Math.random() por fotograma durante una captura (plan, A.6). */
const JITTER_SEED = 0.5;
/** ms sin eventos 'change' de OrbitControls para considerar terminada la interaccion. */
const INTERACTION_IDLE_MS = 150;
/** Debounce de la reclasificacion de bloques al mover FT/contraste. */
const CLASSIFY_DEBOUNCE_MS = 50;

export default class App {
    static init(): void {
        window.addEventListener('load', () => { new App(); });
    }

    #renderer: THREE.WebGLRenderer;
    #scene: THREE.Scene;
    #perspCamera: THREE.PerspectiveCamera;
    #orthoCamera: THREE.OrthographicCamera;
    #camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
    #orthoHeight = 2.6;
    #orbitControls: OrbitControls;
    #volumeRenderer: VolumeRenderer;
    #spinningCube: THREE.Mesh;
    #axes: THREE.AxesHelper;
    #directionalLight: THREE.DirectionalLight;
    #pointLight: THREE.PointLight;
    #renderTarget: THREE.WebGLRenderTarget;
    #lastTime: number | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    #timeElement: any = null;
    #time      = { value: 0 };
    #timescale = { value: 1 };
    #timeRange = { value: 200 };

    // --- estado del camino medico (tesis) ---
    #volume: PreparedVolume | null = null;
    #worldScale = 1;
    #renderConfig: RenderConfig = RENDER_CONFIGS.C4;
    #interacting = false;
    #interactionTimer: number | null = null;
    #forceInteracting = false;
    #animatedJitter = false;
    #presetId = 'rampa_gris';
    #tfTable: Uint8Array | null = null;
    #tfVersion = 0;
    #alphaRangeMax: AlphaRangeMax | null = null;
    #blockFlags: Uint8Array | null = null;
    #emptyBlocks = 0;
    #classifiedSignature = '';
    #pendingSignature = '';
    #classifyDueAt = 0;
    #fixedSize: { width: number; height: number } | null = null;
    #fps = { frames: 0, since: 0, value: 0 };
    #status = { config: 'C4', step: '', emptyBlocks: '', fps: '', defines: '' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    #statusControllers: any[] = [];

    constructor() {
        this.#renderer = new THREE.WebGLRenderer({
            canvas: document.querySelector('canvas')!,
        });

        // Un contexto perdido (TDR de Windows, falta de memoria de GPU) invalida
        // cualquier medicion: se avisa fuerte y el arnes lo registra.
        this.#renderer.domElement.addEventListener('webglcontextlost', (event) => {
            event.preventDefault();
            (window as unknown as { __axialContextLost?: boolean }).__axialContextLost = true;
            console.error('Contexto WebGL perdido (TDR o memoria de GPU): las mediciones posteriores no son validas');
        });

        this.#scene = new THREE.Scene();

        this.#directionalLight = new THREE.DirectionalLight();
        this.#directionalLight.add(new THREE.Mesh(new THREE.SphereGeometry(0.03)));
        this.#directionalLight.visible = false;
        this.#scene.add(this.#directionalLight);

        this.#pointLight = new THREE.PointLight(0xffffff, 1, 3);
        this.#pointLight.add(new THREE.Mesh(new THREE.SphereGeometry(0.03)));
        this.#pointLight.visible = false;
        this.#scene.add(this.#pointLight);

        this.#axes = new THREE.AxesHelper(0.1);
        this.#axes.position.set(-1, -1, -1);
        this.#axes.visible = !BENCH;
        this.#scene.add(this.#axes);

        this.#spinningCube = new THREE.Mesh(
            new THREE.BoxGeometry(),
            new THREE.MeshLambertMaterial(),
        );
        this.#spinningCube.visible = false;
        this.#scene.add(this.#spinningCube);

        const depthTexture    = new THREE.DepthTexture();
        depthTexture.format   = THREE.DepthFormat;
        depthTexture.type     = THREE.UnsignedShortType;
        this.#renderTarget    = new THREE.WebGLRenderTarget(64, 64, {
            depthTexture,
            depthBuffer: true,
        });

        this.#perspCamera = new THREE.PerspectiveCamera(75, 1, 0.01, 10);
        this.#perspCamera.position.z = 2;
        this.#orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
        this.#orthoCamera.position.z = 2;
        this.#camera = this.#perspCamera;

        this.#orbitControls = new OrbitControls(this.#camera, this.#renderer.domElement);
        this.#orbitControls.enableDamping  = true;
        this.#orbitControls.dampingFactor  = 0.1;

        // Paso adaptativo (A.5): "interactuando" desde 'start' y mientras
        // lleguen 'change' (con damping la camara sigue moviendose despues de
        // 'end', asi que 'end' no alcanza); vuelve a reposo tras 150 ms quieta.
        const markInteracting = (): void => {
            this.#interacting = true;
            if (this.#interactionTimer !== null) window.clearTimeout(this.#interactionTimer);
            this.#interactionTimer = window.setTimeout(() => {
                this.#interacting = false;
                this.#interactionTimer = null;
            }, INTERACTION_IDLE_MS);
        };
        this.#orbitControls.addEventListener('start', markInteracting);
        this.#orbitControls.addEventListener('change', markInteracting);

        // Control de apariencia en React (src/ui/components/Appearance.tsx):
        // color solido (reemplaza el fondo por un THREE.Color -- equivale
        // visualmente al clearColor de siempre, pero tocar scene.background
        // es lo correcto aca porque el renderer ya dibuja la escena entera a
        // un render target propio, ver #renderTarget/depthTexture arriba) o
        // una imagen equirectangular como skybox real.
        useSceneStore.getState().setSkyboxAppliers({
            applyColor: (hex) => {
                this.#scene.background = new THREE.Color(hex);
            },
            applyImageFile: async (file) => {
                const url = URL.createObjectURL(file);
                try {
                    const texture = await new THREE.TextureLoader().loadAsync(url);
                    texture.mapping = THREE.EquirectangularReflectionMapping;
                    texture.colorSpace = THREE.SRGBColorSpace;
                    this.#scene.background = texture;
                } finally {
                    URL.revokeObjectURL(url);
                }
            },
        });
        // El fondo inicial es el color preset guardado (persiste entre
        // recargas) -- una imagen no puede persistir (es un archivo local),
        // asi que al iniciar siempre se esta en modo color.
        this.#scene.background = new THREE.Color(useSceneStore.getState().skyboxColor);

        this.#volumeRenderer = new VolumeRenderer();
        this.#scene.add(this.#volumeRenderer);

        const uniforms = this.#volumeRenderer.uniforms;
        uniforms.depthTexture.value = this.#renderTarget.depthTexture;
        uniforms.volumeSize.value.set(2, 2, 2);
        uniforms.clipMin.value.set(-1, -1, -1);
        uniforms.clipMax.value.set(1, 1, 1);
        uniforms.valueAdded.value = 0.3;
        uniforms.random.value = JITTER_SEED;

        const gui = new GUI();
        gui.title('Controles de desarrollo');
        // Anclado abajo a la derecha (lil-gui por defecto va arriba a la
        // derecha) para no superponerse nunca con la pila de paneles de
        // React de esa esquina (tema + apariencia, ver App.tsx) sin importar
        // cuanto crezcan.
        gui.domElement.style.top = 'auto';
        gui.domElement.style.bottom = '0.5rem';
        // lil-gui trae "max-height:100%" por CSS, que en un elemento
        // position:fixed anclado por `bottom` (sin `top`) no siempre se
        // resuelve contra el viewport -- con muchas carpetas abiertas el
        // panel terminaba creciendo por encima del borde superior de la
        // pantalla, inalcanzable. Un valor explicito en vh no depende de esa
        // resolucion de porcentajes: nunca puede exceder el viewport.
        gui.domElement.style.maxHeight = 'calc(100vh - 1rem)';
        // Con tantas carpetas (File, Palette, Clip, Shader Options, Ray
        // Stepping, subida DICOM/RAW, consentimiento, SUS...) el panel
        // abierto mide casi el viewport entero incluso con el limite de
        // arriba -- y ahi si se superpone con la pila de React de esa misma
        // esquina (verificado con Playwright en varios tamanos de pantalla,
        // no a ojo). Arranca colapsado (solo el titulo) para que eso no pase
        // por defecto; se expande con un click cuando de verdad hace falta.
        gui.close();
        if (BENCH) gui.hide();

        const functionPresets: Record<string, string> = {
            'Sphere': `
vec3 p = vec3(x, y, z) - vec3(1.0);
return length(p);
`,
            'Pulsing Sphere': `
vec3 p = vec3(x, y, z) - vec3(1.0);
return length(p) + 0.1 * sin(t);
`,
            'Expanding Rings': `
vec3 p = vec3(x, y, z) - vec3(1.0);
return sin(length(p) * 10.0 - t * 4.0);
`,
            'Cube': `
vec3 p = vec3(x, y, z) - vec3(1.0);
return max(max(abs(p.x), abs(p.y)), abs(p.z)) * 2.0;
`,
            'Spinning Cube': `
vec3 p = vec3(x, y, z) - vec3(1.0);
float cx = cos(t); float sx = sin(t);
float rx = cx * p.x - sx * p.z;
float rz = sx * p.x + cx * p.z;
return max(max(abs(rx), abs(p.y)), abs(rz)) * 2.0;
`,
            'SphereCube Morph': `
vec3 p = vec3(x, y, z) - vec3(1.0);
float sphere = length(p);
float cube = max(max(abs(p.x), abs(p.y)), abs(p.z));
float blend = (sin(t) + 1.0) * 0.5;
return mix(sphere, cube, blend) * 2.0;
`,
            'Torus': `
vec3 p = vec3(x, y, z) - vec3(1.0);
float qx = length(vec2(p.x, p.z)) - 0.5;
return length(vec2(qx, p.y)) * 2.0;
`,
            'Surface': `
float wave1 = sin(x * 3.0 + t) * 0.1;
float wave2 = sin(z * 2.5 + t * 1.5) * 0.1;
float wave3 = sin((x + z) * 4.0 + t * 0.8) * 0.05;
return y - 1.0 - (wave1 + wave2 + wave3);
`,
            'Wobbly Sphere': `
vec3 p = vec3(x, y, z) - vec3(1.0);
float radius = 0.5 + 0.05 * sin(10.0 * atan(p.y, p.x) + t);
return length(p) - radius;
`,
            'Twister': `
vec3 p = vec3(x, y, z) - vec3(1.0);
float r = length(p.xy);
float theta = atan(p.y, p.x) + t + p.z * 3.0;
float nx = r * cos(theta); float ny = r * sin(theta);
float funnel = p.z + 0.3 * r;
return sin(nx * 4.0) * cos(ny * 4.0) - funnel;
`,
            'Warp Tunnel': `
vec3 p = vec3(x, y, z) - vec3(1.0);
float r = length(vec2(p.x, p.y)) - 0.5;
return r + sin(p.z * 5.0 - t * 3.0) * 0.1;
`,
            'Sine Flow': `
return sin(x * 2.0 + t) * sin(y * 2.0 - t) * sin(z * 2.0 + t);
`,
            'Gyroid': `
return (
    sin(x * 10.0) * cos(y * 10.0) +
    sin(y * 10.0) * cos(z * 10.0) +
    sin(z * 10.0) * cos(x * 10.0)
);
`,
            'Gyroid Animated': `
return (
    sin(x * 10.0 + t) * cos(y * 10.0) +
    sin(y * 10.0 + t) * cos(z * 10.0) +
    sin(z * 10.0 + t) * cos(x * 10.0)
);
`,
            'Smoke': `
return 0.2 * (
    sin(x * 7.5 + t) +
    sin(-y * 5.7 - 1.3 * t) * sin(z * 3.3 + 2.3 * t) +
    sin((x + y) * 6.2 + 2.5 * t) * sin((y + z) * 4.4 - 0.7 * t)
);
`,
            'Mandelbulb': `
vec3 p = vec3(x, y, z) - vec3(1.0);
vec3 Z = p; float dr = 1.0; float r = 0.0;
for (int i = 0; i < 8; i++) {
    r = length(Z);
    float theta = acos(Z.z / r);
    float phi = atan(Z.y, Z.x);
    float s = step(r, 2.0);
    dr = mix(dr, pow(r, 7.0) * 8.0 * dr + 1.0, s);
    float zr = pow(r, 8.0);
    theta *= 8.0; phi *= 8.0;
    Z = mix(Z, zr * vec3(sin(theta + t) * cos(phi), sin(theta) * sin(phi), cos(theta)) + p, s);
}
return 0.5 * log(r) * r / dr * 10.0 + 1.0;
`,
        };

        const options: VolumeRendererOptions & {
            distance: number;
            paletteMin: number;
            paletteMax: number;
            functionPreset: string;
            useCustomFunction: boolean;
            customFunction: string | null;
            extinctionCoefficient: number;
            compile: () => void;
            niftiSample: string;
            sampleResolution: number;
            createTorus: () => void;
        } = {
            distance: 1.0,
            extinctionCoefficient: 1.0,
            paletteMin: 0,
            paletteMax: 1,
            useVolumetricDepthTest: false,
            useExtinctionCoefficient: true,
            useValueAsExtinctionCoefficient: false,
            usePointLights: false,
            useDirectionalLights: false,
            useRandomStart: true,
            renderMeanValue: false,
            invertNormals: false,
            renderNormals: false,
            raySteps: 64,
            useTransferFunction: true,
            earlyTermination: this.#renderConfig.earlyTermination,
            emptySpaceSkipping: this.#renderConfig.emptySpaceSkipping,
            stepVoxels: this.#renderConfig.stepVoxels,
            interactiveStepVoxels: this.#renderConfig.interactiveStepVoxels,
            orthographic: false,
            functionPreset: 'Pulsing Sphere',
            useCustomFunction: false,
            customFunction: null,
            compile: () => { setUseCustomFunction(true); },
            niftiSample: 'Animated Smoke',
            sampleResolution: 32,
            createTorus: () => {
                const geometry = new THREE.TorusKnotGeometry(0.5, 0.125);
                const sampler  = VolumeSamplers.createGeometrySdfSampler(geometry);
                setUseCustomFunction(false, true);
                usePaletteForDemo();
                const resolution = options.sampleResolution;
                this.#volume = null;
                this.#volumeRenderer.createAtlasTexture(
                    new THREE.Vector3(resolution, resolution, resolution),
                    new THREE.Vector3(-1, -1, -1),
                    new THREE.Vector3(2 / resolution, 2 / resolution, 2 / resolution),
                    1,
                );
                this.#volumeRenderer.updateAtlasTexture((_xi, _yi, _zi, x, y, z) =>
                    sampler(x, y, z) + 1,
                );
            },
        };
        this.#volumeOptions = options;
        // El renderer guarda estas opciones: setVolume() recompila con ellas,
        // asi el primer fotograma ya usa la configuracion elegida.
        this.#volumeRenderer.updateMaterial(options);

        // Los demos de geometria (OBJ, torus knot) generan distancias con
        // signo, no intensidades: se ven con la paleta original, no con la FT.
        const usePaletteForDemo = (): void => {
            options.useTransferFunction = false;
            useTfController.updateDisplay();
        };

        const loadNiftiFromArrayBuffer = async (
            data: ArrayBuffer, zeroValueAdded = true, loadOptions: VolumeLoadOptions = {},
        ): Promise<LoadReport> => {
            options.useTransferFunction = true;
            useTfController.updateDisplay();
            if (options.useCustomFunction) {
                options.useCustomFunction = false;
                options.customFunction = null;
                glslTextarea.style.visibility = 'hidden';
                controlUseFunction.updateDisplay();
            }
            this.#volumeRenderer.updateMaterial(options);
            const report = await this.#loadVolumeBuffer(data, {
                hint: loadOptions.hint,
                timeline: loadOptions.timeline,
                url: loadOptions.url ?? null,
                cache: loadOptions.cache ?? null,
            });

            if (zeroValueAdded) {
                uniforms.valueAdded.value = 0;
                valueAddedController.updateDisplay();
            }
            presetController.updateDisplay();

            const timeCount = this.#volume!.timeCount;
            this.#timeRange.value  = timeCount;
            this.#timescale.value  = timeCount === 1 ? 0 : 1 / (this.#volume!.timeStep || 1);
            this.#timeElement.max(this.#timeRange.value);
            timescaleController.updateDisplay();
            timeRangeController.updateDisplay();
            return report;
        };

        const loadObjFromFile = async (file: File): Promise<void> => {
            const text   = await file.text();
            const loader = new OBJLoader();
            const obj    = loader.parse(text);
            obj.updateMatrixWorld(true);

            const position = new THREE.Vector3();
            const box      = new THREE.Box3();

            obj.traverse(child => {
                if ((child as THREE.Mesh).isMesh) {
                    const positions = (child as THREE.Mesh).geometry.attributes.position;
                    for (let i = 0; i < positions.count; i++) {
                        position.fromBufferAttribute(positions as THREE.BufferAttribute, i);
                        box.expandByPoint(position);
                    }
                }
            });

            const size   = new THREE.Vector3();
            const center = new THREE.Vector3();
            box.getSize(size);
            box.getCenter(center);
            const scale = 2 / Math.max(size.x, size.y, size.z);

            const samplers: Array<(x: number, y: number, z: number) => number> = [];
            obj.traverse(child => {
                if ((child as THREE.Mesh).isMesh) {
                    const geometry  = (child as THREE.Mesh).geometry.clone();
                    const positions = geometry.attributes.position;
                    for (let i = 0; i < positions.count; i++) {
                        position.fromBufferAttribute(positions as THREE.BufferAttribute, i);
                        position.sub(center).multiplyScalar(scale);
                        positions.setXYZ(i, position.x, position.y, position.z);
                    }
                    const merged = BufferGeometryUtils.mergeVertices(geometry);
                    samplers.push(VolumeSamplers.createGeometrySdfSampler(merged, new THREE.Matrix4()));
                }
            });

            usePaletteForDemo();
            this.#volume = null;
            const resolution = options.sampleResolution;
            this.#volumeRenderer.createAtlasTexture(
                new THREE.Vector3(resolution, resolution, resolution),
                new THREE.Vector3(-1, -1, -1),
                new THREE.Vector3(2 / resolution, 2 / resolution, 2 / resolution),
                1,
            );
            this.#volumeRenderer.updateMaterial(options);
            this.#volumeRenderer.updateAtlasTexture((_xi, _yi, _zi, x, y, z) =>
                samplers.reduce((v, s) => Math.min(v, s(x, y, z) + 1), Infinity),
            );
        };

        const fileFolder = gui.addFolder('File');

        const loadSample = async (name: string, zeroValueAdded = true): Promise<void> => {
            const data = await fetch(samples[name]).then(r => r.arrayBuffer());
            await loadNiftiFromArrayBuffer(data, zeroValueAdded, { url: samples[name] });
        };

        fileFolder.add(options, 'niftiSample', Object.keys(samples))
            .name('Load Sample NIfTI file')
            .onChange((name: string) => { void loadSample(name); });

        const niftiInput = document.createElement('input');
        niftiInput.type   = 'file';
        niftiInput.accept = '.nii,.nii.gz';
        niftiInput.style.display = 'none';
        niftiInput.addEventListener('change', async event => {
            const file = (event.target as HTMLInputElement).files?.[0];
            if (!file) return;
            try {
                await loadNiftiFromArrayBuffer(await file.arrayBuffer(), true);
            } catch (err) {
                console.error(err);
                window.alert(`No se pudo cargar el NIfTI: ${(err as Error).message}`);
            }
        });

        const objInput = document.createElement('input');
        objInput.type   = 'file';
        objInput.accept = '.obj';
        objInput.style.display = 'none';
        objInput.addEventListener('change', async event => {
            const file = (event.target as HTMLInputElement).files?.[0];
            if (!file) return;
            await loadObjFromFile(file);
        });

        fileFolder.add({ load: () => niftiInput.click() }, 'load').name('Load NIfTI file');
        fileFolder.add(options, 'sampleResolution', 2, 128, 1).name('Sampling resolution');
        fileFolder.add({ load: () => objInput.click() }, 'load').name('Load OBJ file');
        fileFolder.add(options, 'createTorus').name('Sample torus knot geometry');

        // --- Integracion con el backend de Axial ------------------------------
        const axialClient = new AxialApiClient(API_BASE_URL);

        // Cuenta y biblioteca de estudios ya no viven aca -- son React ahora
        // (ver src/ui/store/axial.ts y src/ui/components/Library.tsx). Esta
        // seccion solo mantiene sincronizadas las variables locales que las
        // demas carpetas de lil-gui (subida, consentimiento, SUS,
        // interacciones) todavia usan, y le da al store la unica pieza que
        // React no puede hacer por si solo: cargar bytes NIfTI en el canvas.
        let authToken: string | null = useAxialStore.getState().token;
        let currentSessionId: string | null = useAxialStore.getState().sessionId;
        useAxialStore.getState().setVolumeLoader(loadNiftiFromArrayBuffer);
        useAxialStore.subscribe((state) => {
            authToken = state.token;
            currentSessionId = state.sessionId;
        });
        useAxialStore.subscribe((state, prevState) => {
            if (state.token && state.token !== prevState.token) {
                refreshConsentStatus();
            }
        });

        // Atribucion de actividad (seccion 9/21 del doc de arquitectura): cada
        // vez que el usuario termina de rotar la camara con una sesion activa,
        // se registra como interaccion -- no bloquea nada si falla, solo se
        // loguea (no es una operacion critica para poder seguir usando el visor).
        this.#orbitControls.addEventListener('end', () => {
            if (!authToken || !currentSessionId) return;
            axialClient.recordInteraction(authToken, currentSessionId, 'rotar_volumen', {
                azimuthAngle: this.#orbitControls.getAzimuthalAngle(),
                polarAngle: this.#orbitControls.getPolarAngle(),
                distance: this.#orbitControls.getDistance(),
            }).catch(err => console.error('No se pudo registrar la interaccion:', err));
        });

        window.addEventListener('beforeunload', () => {
            // best-effort: no se puede awaitear en beforeunload, pero
            // keepalive permite que el request salga aunque la pestana cierre.
            if (authToken && currentSessionId) {
                fetch(`${API_BASE_URL}/sesiones/${currentSessionId}/fin`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${authToken}` },
                    keepalive: true,
                });
            }
        });

        const consentState = {
            status: 'Inicia sesion primero',
            accept: async (): Promise<void> => {
                if (!authToken) return;
                try {
                    const result = await axialClient.acceptConsent(authToken);
                    consentState.status = `Aceptado el ${result.accepted_at}`;
                    consentStatusController.updateDisplay();
                } catch (err) {
                    consentState.status = `Error: ${(err as Error).message}`;
                    consentStatusController.updateDisplay();
                }
            },
        };

        const refreshConsentStatus = async (): Promise<void> => {
            if (!authToken) return;
            try {
                const result = await axialClient.getConsentStatus(authToken);
                consentState.status = result.accepted
                    ? `Aceptado el ${result.accepted_at}`
                    : 'Todavia no aceptaste el consentimiento informado';
                consentStatusController.updateDisplay();
            } catch (err) {
                consentState.status = `Error: ${(err as Error).message}`;
                consentStatusController.updateDisplay();
            }
        };

        const consentFolder = gui.addFolder('Consentimiento informado');
        const consentStatusController = consentFolder.add(consentState, 'status').name('Estado').disable();
        consentFolder.add(consentState, 'accept').name('Aceptar consentimiento');

        // Las 10 respuestas viven separadas del estado de envio (status/submit)
        // para no mezclar un indice dinamico (Record<string, number>) con
        // campos de tipo distinto -- TypeScript no puede tipar bien esa mezcla.
        const susQuestions: Record<string, number> = {
            q1: 3, q2: 3, q3: 3, q4: 3, q5: 3, q6: 3, q7: 3, q8: 3, q9: 3, q10: 3,
        };
        const susState = {
            status: 'Sin enviar',
            submit: async (): Promise<void> => {
                if (!authToken) return;
                try {
                    const responses = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => ({
                        question_number: n,
                        score: susQuestions[`q${n}`],
                    }));
                    const result = await axialClient.submitSus(authToken, responses, currentSessionId ?? undefined);
                    susState.status = `Enviado -- puntaje SUS: ${result.score}`;
                    susStatusController.updateDisplay();
                } catch (err) {
                    susState.status = `Error: ${(err as Error).message}`;
                    susStatusController.updateDisplay();
                }
            },
        };

        const susFolder = gui.addFolder('Cuestionario SUS');
        for (let n = 1; n <= 10; n++) {
            susFolder.add(susQuestions, `q${n}`, 1, 5, 1).name(`Pregunta ${n}`);
        }
        susFolder.add(susState, 'submit').name('Enviar cuestionario');
        const susStatusController = susFolder.add(susState, 'status').name('Estado').disable();
        // ---------------------------------------------------------------------

        const glslTextarea = document.querySelector<HTMLTextAreaElement>('.glsl')!;
        glslTextarea.value = functionPresets[options.functionPreset].trim();

        const setUseCustomFunction = (use: boolean, skipLoadSample = false): void => {
            glslTextarea.style.visibility = use ? 'visible' : 'hidden';
            options.useCustomFunction = use;
            controlUseFunction.updateDisplay();
            uniforms.valueAdded.value = 0;
            valueAddedController.updateDisplay();

            if (use) {
                this.#volume = null;
                this.#volumeRenderer.createAtlasTexture(
                    new THREE.Vector3(2, 2, 2),
                    new THREE.Vector3(-1, -1, -1),
                    new THREE.Vector3(2, 2, 2),
                    1,
                );
                options.customFunction = glslTextarea.value;
            } else {
                options.customFunction = null;
                if (!skipLoadSample) void loadSample(options.niftiSample);
            }
            this.#volumeRenderer.updateMaterial(options);
        };

        const functionFolder = gui.addFolder('Custom Function');
        functionFolder.add(options, 'functionPreset', Object.keys(functionPresets))
            .name('Presets')
            .onChange((name: string) => {
                glslTextarea.value = functionPresets[name].trim();
                setUseCustomFunction(true);
            });

        const controlUseFunction = functionFolder.add(options, 'useCustomFunction')
            .name('Use Function')
            .onChange((value: boolean) => setUseCustomFunction(value));

        functionFolder.add(options, 'compile').name('Compile function');

        const timeFolder = gui.addFolder('Time');

        const timeRangeController = timeFolder.add(this.#timeRange, 'value')
            .name('Time Range')
            .onChange((value: number) => this.#timeElement.max(value));

        this.#timeElement = timeFolder.add(this.#time, 'value', 0, this.#timeRange.value, 0.001)
            .name('Time Index');

        const timescaleController = timeFolder.add(this.#timescale, 'value', 0, 8, 0.001)
            .name('Time Scale');

        // --- Aceleracion y FT (tesis: Tabla 10 y Tabla 14) ---------------------
        const thesisFolder = gui.addFolder('Aceleracion y FT (tesis)');
        const thesisState = {
            config: this.#renderConfig.id as RenderConfigId,
            stepVoxels: this.#renderConfig.stepVoxels,
            preset: this.#presetId,
            animatedJitter: false,
            orthographic: false,
        };
        thesisFolder.add(thesisState, 'config', RENDER_CONFIG_IDS).name('Configuracion').onChange((id: RenderConfigId) => {
            this.#applyRenderConfig(RENDER_CONFIGS[id]);
            thesisState.stepVoxels = this.#renderConfig.stepVoxels;
            stepController.updateDisplay();
        });
        const stepController = thesisFolder.add(thesisState, 'stepVoxels', 0.25, 4, 0.05).name('Δs en reposo (vox)')
            .onFinishChange((value: number) => {
                this.#applyRenderConfig(withStep(RENDER_CONFIGS[thesisState.config], value));
            });
        thesisFolder.add(uniforms.alphaMax, 'value', 0.5, 1, 0.01).name('α max (terminacion)');
        const presetController = thesisFolder.add(this, 'presetIdForGui', TF_PRESETS.map(p => p.id)).name('Preset de FT');
        thesisFolder.add(thesisState, 'animatedJitter').name('Jitter animado').onChange((value: boolean) => {
            this.#animatedJitter = value;
            if (!value) uniforms.random.value = JITTER_SEED;
        });
        thesisFolder.add(thesisState, 'orthographic').name('Camara ortografica').onChange((value: boolean) => {
            this.#setOrthographic(value);
        });
        this.#statusControllers = [
            thesisFolder.add(this.#status, 'step').name('Δs actual').disable(),
            thesisFolder.add(this.#status, 'emptyBlocks').name('Bloques vacios').disable(),
            thesisFolder.add(this.#status, 'defines').name('Compilado').disable(),
            thesisFolder.add(this.#status, 'fps').name('FPS').disable(),
        ];

        const palettes = ['Viridis', 'Rainbow', 'Plasma', 'Hot', 'Gray', 'Smoke', 'White'];

        const setPalette = (name: string): void => {
            new THREE.TextureLoader().load(`images/palettes/${name.toLowerCase()}.png`, texture => {
                uniforms.palette.value = texture;
                this.#volumeRenderer.material.needsUpdate = true;
            });
        };
        setPalette(palettes[0]);

        const updatePaletteUniforms = (): void => {
            const cutMin = uniforms.minCutoffValue.value;
            const cutMax = uniforms.maxCutoffValue.value;
            uniforms.minPaletteValue.value = cutMin + (cutMax - cutMin) * options.paletteMin;
            uniforms.maxPaletteValue.value = cutMin + (cutMax - cutMin) * options.paletteMax;
        };

        const folderPalette = gui.addFolder('Palette');
        folderPalette.add({ palette: palettes[0] }, 'palette', palettes).name('Palette').onChange(setPalette);
        folderPalette.add(options, 'paletteMin', 0, 1, 0.01).name('Palette Min').onChange(updatePaletteUniforms);
        folderPalette.add(options, 'paletteMax', 0, 1, 0.01).name('Palette Max').onChange(updatePaletteUniforms);
        folderPalette.add(uniforms.minCutoffValue, 'value', 0, 3, 0.01).name('Min Cutoff Value').onChange(updatePaletteUniforms);
        folderPalette.add(uniforms.maxCutoffValue, 'value', 0, 3, 0.01).name('Max Cutoff Value').onChange(updatePaletteUniforms);
        folderPalette.add(uniforms.cutoffFadeRange, 'value', 0, 1, 0.01).name('Cutoff Fade Range');
        folderPalette.add(uniforms.valueMultiplier, 'value', 0, 4, 0.01).name('Value Multiplier');
        const valueAddedController = folderPalette.add(uniforms.valueAdded, 'value', 0, 0.5, 0.01).name('Value Added');

        const folderOpacity = gui.addFolder('Opacity');
        const controlCoefficient = folderOpacity.add(options, 'extinctionCoefficient', 0.1, 10, 0.01)
            .name('Extinction Coefficient')
            .onChange((value: number) => {
                options.distance = 3.912 / value;
                uniforms.extinctionCoefficient.value = value;
                controlDistance.updateDisplay();
            });
        const controlDistance = folderOpacity.add(options, 'distance', 0.1, 10, 0.01)
            .name('Visible Range (~98%)')
            .onChange((value: number) => {
                options.extinctionCoefficient = 3.912 / value;
                uniforms.extinctionCoefficient.value = 3.912 / value;
                controlCoefficient.updateDisplay();
            });
        folderOpacity.add(uniforms.extinctionMultiplier, 'value', 0, 10, 0.01).name('Extinction Multiplier');
        folderOpacity.add(uniforms.alphaMultiplier, 'value', 0, 4, 0.01).name('Alpha Multiplier');

        const folderClip = gui.addFolder('Clipping planes');
        folderClip.add(uniforms.clipMin.value, 'x', -1, 1, 0.01).name('Min X');
        folderClip.add(uniforms.clipMax.value, 'x', -1, 1, 0.01).name('Max X');
        folderClip.add(uniforms.clipMin.value, 'y', -1, 1, 0.01).name('Min Y');
        folderClip.add(uniforms.clipMax.value, 'y', -1, 1, 0.01).name('Max Y');
        folderClip.add(uniforms.clipMin.value, 'z', -1, 1, 0.01).name('Min Z');
        folderClip.add(uniforms.clipMax.value, 'z', -1, 1, 0.01).name('Max Z');

        const folderDefine = gui.addFolder('Shader Options');
        const useTfController = folderDefine.add(options, 'useTransferFunction').name('FT RGBA (camino medico)')
            .onChange(() => this.#volumeRenderer.updateMaterial(options));
        folderDefine.add(options, 'useVolumetricDepthTest').name('Depth Test').onChange((value: boolean) => {
            this.#spinningCube.visible = value;
            this.#volumeRenderer.updateMaterial(options);
        });
        folderDefine.add(options, 'renderMeanValue').name('Mean Value').onChange(() => this.#volumeRenderer.updateMaterial(options));
        folderDefine.add(options, 'useExtinctionCoefficient').name('Extinction Coefficient').onChange(() => this.#volumeRenderer.updateMaterial(options));
        folderDefine.add(options, 'useValueAsExtinctionCoefficient').name('Value as Extinction').onChange(() => this.#volumeRenderer.updateMaterial(options));
        folderDefine.add(options, 'usePointLights').name('Point Lights').onChange((value: boolean) => {
            this.#pointLight.visible = value;
            this.#volumeRenderer.updateMaterial(options);
        });
        folderDefine.add(options, 'useDirectionalLights').name('Directional Lights').onChange((value: boolean) => {
            this.#directionalLight.visible = value;
            this.#volumeRenderer.updateMaterial(options);
        });
        folderDefine.add(options, 'useRandomStart').name('Random Start').onChange(() => this.#volumeRenderer.updateMaterial(options));
        folderDefine.add(options, 'invertNormals').name('Invert normals').onChange(() => this.#volumeRenderer.updateMaterial(options));
        folderDefine.add(options, 'renderNormals').name('Render normals').onChange(() => this.#volumeRenderer.updateMaterial(options));

        const folderLight = gui.addFolder('Directional Light');
        folderLight.add(this.#directionalLight.position, 'x', -2, 2, 0.1).name('Position X');
        folderLight.add(this.#directionalLight.position, 'y', -2, 2, 0.1).name('Position Y');
        folderLight.add(this.#directionalLight.position, 'z', -2, 2, 0.1).name('Position Z');

        const folderRay = gui.addFolder('Ray Stepping (funciones custom)');
        folderRay.add(options, 'raySteps', 2, 256, 1).name('Ray Steps').onChange(() => this.#volumeRenderer.updateMaterial(options));

        const folderOther = gui.addFolder('Other Settings');
        folderOther.add(uniforms.normalEpsilon, 'value', 0.001, 0.1, 0.01).name('Normal Epsilon');

        // suppress unused-variable warnings for controllers only used via updateDisplay
        void controlCoefficient;
        void controlDistance;
        void timeRangeController;
        void timescaleController;

        this.#renderer.setAnimationLoop(this.#loop);
        window.addEventListener('resize', this.#handleResize.bind(this));
        this.#handleResize();

        const api = this.#createApi(loadNiftiFromArrayBuffer);
        if (EXPOSE_API) (window as unknown as { __axial: AxialApi }).__axial = api;

        if (BENCH) {
            this.#renderer.setAnimationLoop(() => {});
            void runBench(api);
        } else {
            void loadSample(options.niftiSample, false).then(() => {
                // Muestra de demostracion (humo animado): se mantiene su aspecto
                // original (paleta + extincion, valueAdded 0,3). Cualquier otro
                // volumen que se cargue despues vuelve al camino de la FT.
                options.useTransferFunction = false;
                useTfController.updateDisplay();
                this.#volumeRenderer.updateMaterial(options);
                uniforms.valueAdded.value = 0.3;
                valueAddedController.updateDisplay();
            });
        }
    }

    #volumeOptions!: VolumeRendererOptions;

    /** Accesor para lil-gui (necesita una propiedad publica). */
    get presetIdForGui(): string {
        return this.#presetId;
    }

    set presetIdForGui(id: string) {
        try {
            this.#setPreset(id);
        } catch (err) {
            console.warn((err as Error).message);
        }
    }

    // --- FT, configuraciones y clasificacion --------------------------------

    #setPreset(id: string): void {
        const preset = getPreset(id);
        if (!this.#volume) {
            this.#presetId = id;
            return;
        }
        const table = buildTransferTable(preset, this.#volume.mapping);
        this.#presetId = id;
        this.#tfTable = table;
        this.#tfVersion++;
        this.#alphaRangeMax = new AlphaRangeMax(table);
        this.#volumeRenderer.setTransferTable(table);
    }

    /** Si el preset actual no sirve para el volumen (HU vs no-HU), elige uno que si. */
    #ensureCompatiblePreset(): void {
        const current = getPreset(this.#presetId);
        const isHu = this.#volume?.mapping.kind === 'hu';
        if (current.space === 'hu' && !isHu) this.#setPreset('rampa_gris');
        else if (current.space === 'tex' && isHu) this.#setPreset('hueso');
        else this.#setPreset(this.#presetId);
    }

    #applyRenderConfig(config: RenderConfig): void {
        this.#renderConfig = config;
        const o = this.#volumeOptions;
        o.earlyTermination = config.earlyTermination;
        o.emptySpaceSkipping = config.emptySpaceSkipping;
        o.stepVoxels = config.stepVoxels;
        o.interactiveStepVoxels = config.interactiveStepVoxels;
        this.#volumeRenderer.updateMaterial(o);
        this.#volumeRenderer.uniforms.stepVoxels.value = config.stepVoxels;
        this.#status.config = config.id;
    }

    #isAdaptiveInteracting(): boolean {
        return this.#renderConfig.adaptiveStep && (this.#interacting || this.#forceInteracting);
    }

    /** Δs efectivo: en reposo stepVoxels; al interactuar, el paso de interaccion con su tope
     * en mm (ver configs.ts), nunca menor que el de reposo. */
    #currentStep(): number {
        const c = this.#renderConfig;
        if (!this.#isAdaptiveInteracting()) return c.stepVoxels;
        let step = c.interactiveStepVoxels;
        const voxelMm = this.#volume ? Math.min(...this.#volume.voxelSizeMm) : 0;
        if (c.interactiveMaxStepMm !== undefined && voxelMm > 0) {
            step = Math.min(step, c.interactiveMaxStepMm / voxelMm);
        }
        return Math.max(c.stepVoxels, step);
    }

    #currentJitterScale(): number {
        return this.#isAdaptiveInteracting() && this.#renderConfig.interactiveJitter === false ? 0 : 1;
    }

    #classificationSignature(): string {
        const u = this.#volumeRenderer.uniforms;
        return [
            u.valueMultiplier.value, u.valueAdded.value, u.minCutoffValue.value, u.maxCutoffValue.value,
            u.minPaletteValue.value, u.maxPaletteValue.value, u.alphaMultiplier.value, this.#tfVersion,
        ].join('|');
    }

    #classifyNow(): void {
        const blocks = this.#volume?.blocks;
        if (!blocks || !this.#alphaRangeMax) return;
        const u = this.#volumeRenderer.uniforms;
        if (!this.#blockFlags || this.#blockFlags.length !== blocks.min.length) {
            this.#blockFlags = new Uint8Array(blocks.min.length);
        }
        this.#emptyBlocks = classifyBlocks(blocks, {
            valueMultiplier: u.valueMultiplier.value,
            valueAdded: u.valueAdded.value,
            minCutoff: u.minCutoffValue.value,
            maxCutoff: u.maxCutoffValue.value,
            minPalette: u.minPaletteValue.value,
            maxPalette: u.maxPaletteValue.value,
            alphaMultiplier: u.alphaMultiplier.value,
        }, this.#alphaRangeMax, this.#blockFlags);
        this.#volumeRenderer.updateBlockFlags(this.#blockFlags);
        this.#classifiedSignature = this.#classificationSignature();
        this.#pendingSignature = this.#classifiedSignature;
        this.#classifyDueAt = 0;
    }

    /**
     * Reclasificacion con debounce (A.4). Mientras haya un cambio pendiente
     * todos los bloques se marcan "no vacios": el salto queda apagado un
     * instante (mas lento) en vez de mostrar huecos con banderas viejas.
     */
    #maybeReclassify(now: number): void {
        if (!this.#volume?.blocks || !this.#alphaRangeMax) return;
        const signature = this.#classificationSignature();
        if (signature !== this.#pendingSignature) {
            this.#pendingSignature = signature;
            this.#classifyDueAt = now + CLASSIFY_DEBOUNCE_MS;
            if (this.#blockFlags && this.#emptyBlocks > 0) {
                this.#blockFlags.fill(0);
                this.#emptyBlocks = 0;
                this.#volumeRenderer.updateBlockFlags(this.#blockFlags);
            }
        }
        if (this.#classifyDueAt > 0 && now >= this.#classifyDueAt && signature !== this.#classifiedSignature) {
            this.#classifyNow();
        }
    }

    // --- carga ---------------------------------------------------------------

    async #loadVolumeBuffer(
        buffer: ArrayBuffer,
        opts: { hint?: MappingHint; timeline?: LoadTimeline; url: string | null; cache: RequestCache | null },
    ): Promise<LoadReport> {
        const timeline = opts.timeline ?? new LoadTimeline();
        if (!timeline.has('solicitud')) timeline.mark('solicitud');
        if (!timeline.has('descargado')) timeline.mark('descargado');
        const bytes = buffer.byteLength;

        const prepared = await prepareVolumeInWorker(buffer, { keepSource: EXPOSE_API, hint: opts.hint });
        timeline.mark('parseado');

        const gl = this.#renderer.getContext() as WebGL2RenderingContext;
        const max3d = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number;
        const [TX, TY, TZ] = prepared.textureDims;
        if (Math.max(TX, TY, TZ) > max3d) {
            throw new Error(
                `El volumen (${TX}x${TY}x${TZ}) supera el maximo de textura 3D de esta GPU (${max3d}). ` +
                'Usa el nivel preview.',
            );
        }

        this.#volume = prepared;
        const [DX, DY, DZ] = prepared.dims;
        const [sx, sy, sz] = prepared.voxelSizeMm;
        this.#worldScale = 2 / Math.max(DX * sx, DY * sy, DZ * sz);
        this.#volumeRenderer.setVolume(prepared, this.#worldScale);
        this.#ensureCompatiblePreset();

        // Contraste neutro: ventana completa y sin umbrales.
        const u = this.#volumeRenderer.uniforms;
        u.minCutoffValue.value = 0;
        u.maxCutoffValue.value = 1;
        u.minPaletteValue.value = 0;
        u.maxPaletteValue.value = 1;
        this.#classifyNow();

        this.#renderer.initTexture(u.volumeAtlas.value!);
        timeline.mark('textura_subida');

        // Primer fotograma completo: render + sincronizar con la GPU; sin la
        // sincronizacion se mediria cuando se encolo el trabajo, no cuando termino.
        this.#tick(performance.now(), false);
        this.#draw();
        this.#syncGpu();
        timeline.mark('primer_fotograma');

        let transferSize: number | null = null;
        let encodedBodySize: number | null = null;
        let decodedBodySize: number | null = null;
        if (opts.url) {
            const absolute = new URL(opts.url, window.location.href).href;
            const entries = performance.getEntriesByName(absolute) as PerformanceResourceTiming[];
            const entry = entries[entries.length - 1];
            if (entry) {
                transferSize = entry.transferSize;
                encodedBodySize = entry.encodedBodySize;
                decodedBodySize = entry.decodedBodySize;
            }
        }

        const voxels = DX * DY * DZ;
        return {
            url: opts.url,
            cache: opts.cache,
            marks: timeline.relative(),
            totalMs: timeline.totalMs(),
            bytes,
            transferSize,
            encodedBodySize,
            decodedBodySize,
            dims: prepared.dims,
            voxels,
            timeCount: prepared.timeCount,
            textureBytes: prepared.texture.byteLength,
            bytesPerVoxel: prepared.texture.BYTES_PER_ELEMENT,
            voxelSizeMm: prepared.voxelSizeMm,
            decodeMs: prepared.timings.decodeMs,
            convertMs: prepared.timings.convertMs,
            warnings: prepared.warnings,
            mapping: prepared.mapping,
            orientation: prepared.orientation,
        };
    }

    // --- camara ---------------------------------------------------------------

    #setOrthographic(value: boolean): void {
        const from = this.#camera;
        const to = value ? this.#orthoCamera : this.#perspCamera;
        if (from === to) return;
        if (value) {
            // Mismo tamano aparente en el objetivo que la perspectiva actual.
            const distance = from.position.distanceTo(this.#orbitControls.target);
            this.#orthoHeight = 2 * distance * Math.tan(THREE.MathUtils.degToRad(this.#perspCamera.fov / 2));
            this.#orthoCamera.zoom = 1;
        }
        to.position.copy(from.position);
        to.quaternion.copy(from.quaternion);
        to.up.copy(from.up);
        this.#camera = to;
        this.#orbitControls.object = to;
        this.#updateProjection();
        this.#volumeOptions.orthographic = value;
        this.#volumeRenderer.updateMaterial(this.#volumeOptions);
    }

    #updateProjection(): void {
        const width = this.#fixedSize?.width ?? window.innerWidth;
        const height = this.#fixedSize?.height ?? window.innerHeight;
        const aspect = width / height;
        this.#perspCamera.aspect = aspect;
        this.#perspCamera.updateProjectionMatrix();
        const half = this.#orthoHeight / 2;
        this.#orthoCamera.left = -half * aspect;
        this.#orthoCamera.right = half * aspect;
        this.#orthoCamera.top = half;
        this.#orthoCamera.bottom = -half;
        this.#orthoCamera.updateProjectionMatrix();
    }

    #getCameraPose(): CameraPose {
        const c = this.#camera;
        const t = this.#orbitControls.target;
        return {
            position: [c.position.x, c.position.y, c.position.z],
            target: [t.x, t.y, t.z],
            up: [c.up.x, c.up.y, c.up.z],
            fov: this.#perspCamera.fov,
            orthographic: c === this.#orthoCamera,
            orthoHeight: this.#orthoHeight,
            zoom: c.zoom,
        };
    }

    #setCameraPose(pose: CameraPose): void {
        const ortho = pose.orthographic ?? false;
        if ((this.#camera === this.#orthoCamera) !== ortho) this.#setOrthographic(ortho);
        if (pose.orthoHeight !== undefined) this.#orthoHeight = pose.orthoHeight;
        if (pose.fov !== undefined) this.#perspCamera.fov = pose.fov;
        const c = this.#camera;
        c.position.set(...pose.position);
        c.up.set(...(pose.up ?? [0, 1, 0]));
        c.zoom = pose.zoom ?? 1;
        this.#orbitControls.target.set(...pose.target);
        c.lookAt(this.#orbitControls.target);
        this.#updateProjection();
        c.updateMatrixWorld();
    }

    // --- bucle ------------------------------------------------------------------

    #handleResize(): void {
        if (this.#fixedSize) return;
        this.#renderer.setSize(window.innerWidth, window.innerHeight);
        this.#renderTarget.setSize(window.innerWidth, window.innerHeight);
        this.#updateProjection();
    }

    #loop = (time: number): void => {
        this.#tick(time, true);
        this.#draw();
    };

    /** Avanza tiempo/uniforms; `useControls` = false cuando el arnes mueve la camara. */
    #tick(time: number, useControls: boolean): void {
        const dt = Math.min(1, Math.max(1e-6, this.#lastTime === null ? 0 : (time - this.#lastTime) / 1000));
        this.#lastTime = time;

        this.#time.value = Math.floor(((this.#time.value + dt * this.#timescale.value) %
            this.#timeRange.value) * 10000) / 10000;
        if (!BENCH) this.#timeElement.updateDisplay();
        const u = this.#volumeRenderer.uniforms;
        u.time.value   = this.#time.value;
        u.random.value = this.#animatedJitter ? Math.random() : JITTER_SEED;
        u.stepVoxels.value = this.#currentStep();
        u.jitterScale.value = this.#currentJitterScale();

        this.#pointLight.position.set(
            Math.sin(time * 0.001) * 1.5,
            0.5,
            Math.cos(time * 0.001) * 1.5,
        );

        if (useControls) this.#orbitControls.update(dt);
        this.#maybeReclassify(performance.now());

        if (!BENCH) this.#updateStatus(time);
    }

    #updateStatus(time: number): void {
        this.#fps.frames++;
        if (time - this.#fps.since >= 500) {
            this.#fps.value = (this.#fps.frames * 1000) / (time - this.#fps.since);
            this.#fps.frames = 0;
            this.#fps.since = time;
            const eff = this.#volumeRenderer.effective;
            const total = this.#volume?.blocks ? this.#volume.blocks.min.length : 0;
            this.#status.fps = this.#fps.value.toFixed(1);
            this.#status.step = `${this.#currentStep()} (${this.#renderConfig.id})`;
            this.#status.emptyBlocks = total ? `${this.#emptyBlocks}/${total} (${(100 * this.#emptyBlocks / total).toFixed(0)} %)` : '-';
            this.#status.defines = [
                eff.useTransferFunction ? 'FT' : 'paleta',
                eff.earlyTermination ? 'ET' : '',
                eff.emptySpaceSkipping ? 'ESS' : '',
                `max ${eff.maxSteps}`,
            ].filter(Boolean).join(' ');
            for (const c of this.#statusControllers) c.updateDisplay();
        }
    }

    #draw(): void {
        if (this.#spinningCube.visible) {
            this.#spinningCube.rotation.x += 0.003;
            this.#spinningCube.rotation.y += 0.0015;
            this.#renderer.setRenderTarget(this.#renderTarget);
            this.#renderer.render(this.#scene, this.#camera);
        }

        this.#renderer.setRenderTarget(null);
        this.#renderer.render(this.#scene, this.#camera);
    }

    #syncGpu(): void {
        const gl = this.#renderer.getContext();
        const pixel = new Uint8Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    }

    // --- API de depuracion / medicion -------------------------------------------

    #createApi(
        loadBuffer: (data: ArrayBuffer, zeroValueAdded?: boolean, options?: VolumeLoadOptions) => Promise<LoadReport>,
    ): AxialApi {
        const u = this.#volumeRenderer.uniforms;
        const requireVolume = (): PreparedVolume => {
            if (!this.#volume) throw new Error('No hay un volumen NIfTI cargado');
            return this.#volume;
        };

        const fetchAndLoad = async (url: string, init: RequestInit, hint?: MappingHint): Promise<LoadReport> => {
            const timeline = new LoadTimeline();
            timeline.mark('solicitud');
            const response = await fetch(url, init);
            if (!response.ok) throw new Error(`No se pudo descargar ${url} (${response.status})`);
            const buffer = await response.arrayBuffer();
            timeline.mark('descargado');
            return loadBuffer(buffer, true, { hint, timeline, url, cache: init.cache ?? null });
        };

        const api: AxialApi = {
            renderer: this.#renderer,

            loadUrl: (url, options = {}) =>
                fetchAndLoad(url, { cache: options.cache, headers: options.headers }, options.hint),

            loadStudy: async (studyId, lod, options = {}) => {
                const token = options.token ?? useAxialStore.getState().token;
                if (!token) throw new Error('Falta token');
                const headers = { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) };
                // Metadatos (value_kind) antes de la marca 'solicitud', igual que la UI.
                const details = await fetch(`${API_BASE_URL}/estudios/${studyId}`, { headers })
                    .then(r => (r.ok ? r.json() as Promise<Study> : null));
                return fetchAndLoad(
                    studyVolumeUrl(API_BASE_URL, studyId, lod),
                    { cache: options.cache, headers },
                    options.hint ?? volumeHintFor(details),
                );
            },

            getVolumeInfo: () => {
                const v = this.#volume;
                if (!v) return null;
                return {
                    dims: v.dims,
                    sourceDims: v.sourceDims,
                    voxelSizeMm: v.voxelSizeMm,
                    timeCount: v.timeCount,
                    mapping: v.mapping,
                    orientation: v.orientation,
                    affine: v.affine,
                    rawMin: v.rawMin,
                    rawMax: v.rawMax,
                    datatypeCode: v.datatypeCode,
                    textureType: v.textureType,
                    textureBytes: v.texture.byteLength,
                    mmPerWorldUnit: 1 / this.#worldScale,
                    blocks: v.blocks ? { dims: v.blocks.dims, total: v.blocks.min.length } : null,
                    warnings: v.warnings,
                };
            },

            sampleAt: (i, j, k) => {
                const v = requireVolume();
                if (!v.source) throw new Error('sampleAt necesita keepSource (solo desarrollo/benchmark)');
                const [ni, nj] = v.sourceDims;
                return v.source[i + j * ni + k * ni * nj] * v.sourceSlope + v.sourceInter;
            },

            textureValueAt: (i, j, k) => {
                const v = requireVolume();
                const [x, y, z] = sourceToTextureCoord(v, i, j, k);
                const [TX, TY] = v.textureDims;
                const raw = v.texture[x + y * TX + z * TX * TY];
                return v.textureType === 'u8' ? raw / 255 : fromHalf(raw);
            },

            evalTransferFunction: (n) => {
                if (!this.#tfTable) throw new Error('No hay FT cargada');
                return sampleTransferTable(this.#tfTable, n);
            },

            evalTransferFunctionHu: (hu) => {
                const v = requireVolume();
                if (!this.#tfTable) throw new Error('No hay FT cargada');
                const tex = huToTex(hu, v.mapping);
                const scaled = tex * u.valueMultiplier.value + u.valueAdded.value;
                const n = (scaled - u.minPaletteValue.value) / (u.maxPaletteValue.value - u.minPaletteValue.value);
                return sampleTransferTable(this.#tfTable, n);
            },

            listPresets: () => TF_PRESETS.map(p => ({ id: p.id, name: p.name, space: p.space, description: p.description })),
            setPreset: (id) => this.#setPreset(id),
            getPreset: () => this.#presetId,

            setConfig: (id, stepVoxels) => {
                const base = RENDER_CONFIGS[id];
                if (!base) throw new Error(`Configuracion desconocida: ${id}`);
                const config = stepVoxels !== undefined ? withStep(base, stepVoxels) : base;
                this.#applyRenderConfig(config);
                return config;
            },

            getRenderState: () => ({
                config: this.#renderConfig,
                effective: { ...this.#volumeRenderer.effective },
                stepVoxels: this.#currentStep(),
                interacting: this.#interacting || this.#forceInteracting,
            }),

            setForceInteracting: (value) => {
                this.#forceInteracting = value;
                u.stepVoxels.value = this.#currentStep();
                u.jitterScale.value = this.#currentJitterScale();
            },

            setWindow: (min, max) => {
                u.minPaletteValue.value = min;
                u.maxPaletteValue.value = max;
            },
            setCutoff: (min, max) => {
                u.minCutoffValue.value = min;
                u.maxCutoffValue.value = max;
            },
            setAlphaMultiplier: (value) => { u.alphaMultiplier.value = value; },

            setClipFraction: (min, max) => {
                const origin = u.volumeOrigin.value;
                const res = u.volumeResolution.value;
                const vs = u.voxelSize.value;
                const size = new THREE.Vector3((res.x - 1) * vs.x, (res.y - 1) * vs.y, (res.z - 1) * vs.z);
                u.clipMin.value.set(origin.x + min[0] * size.x, origin.y + min[1] * size.y, origin.z + min[2] * size.z);
                u.clipMax.value.set(origin.x + max[0] * size.x, origin.y + max[1] * size.y, origin.z + max[2] * size.z);
            },

            setJitter: (enabled) => {
                this.#volumeOptions.useRandomStart = enabled;
                this.#volumeRenderer.updateMaterial(this.#volumeOptions);
            },

            getCamera: () => this.#getCameraPose(),
            setCamera: (pose) => this.#setCameraPose(pose),

            applyView: (view: ViewSpec, fallbackPreset = 'rampa_gris') => {
                api.setCamera(view.camera);
                let preset = view.preset ?? this.#presetId;
                const isHu = this.#volume?.mapping.kind === 'hu';
                if (getPreset(preset).space === 'hu' && !isHu) preset = fallbackPreset;
                this.#setPreset(preset);
                const [wMin, wMax] = view.window ?? [0, 1];
                api.setWindow(wMin, wMax);
                const [cMin, cMax] = view.cutoff ?? [0, 1];
                api.setCutoff(cMin, cMax);
                api.setAlphaMultiplier(view.alphaMultiplier ?? 1);
                u.valueMultiplier.value = 1;
                u.valueAdded.value = 0;
                const clip = view.clip ?? { min: [0, 0, 0] as Vec3, max: [1, 1, 1] as Vec3 };
                api.setClipFraction(clip.min, clip.max);
                return preset;
            },

            setBackground: (hex) => { this.#scene.background = new THREE.Color(hex); },

            setSize: (width, height, pixelRatio = 1) => {
                this.#fixedSize = { width, height };
                this.#renderer.setPixelRatio(pixelRatio);
                this.#renderer.setSize(width, height);
                this.#renderTarget.setSize(width, height);
                this.#updateProjection();
            },

            setAnimationLoop: (callback) => {
                this.#renderer.setAnimationLoop(callback ?? this.#loop);
            },

            renderFrame: () => {
                this.#tick(performance.now(), false);
                this.#draw();
            },

            syncGpu: () => this.#syncGpu(),

            flushClassification: () => {
                if (!this.#volume?.blocks) return null;
                this.#classifyNow();
                return { emptyBlocks: this.#emptyBlocks, totalBlocks: this.#volume.blocks.min.length };
            },

            captureImage: async (size, tile = 256) => {
                // Camara con aspecto 1 para el render target cuadrado.
                const savedFixed = this.#fixedSize;
                this.#fixedSize = { width: size, height: size };
                this.#updateProjection();
                this.#tick(performance.now(), false);

                // Solo el volumen: sin ejes ni luces de depuracion en la imagen.
                const hidden = [this.#axes, this.#pointLight, this.#directionalLight, this.#spinningCube]
                    .filter(o => o.visible);
                for (const o of hidden) o.visible = false;

                const target = new THREE.WebGLRenderTarget(size, size, {
                    format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: false,
                });
                const pixel = new Uint8Array(4);
                const start = performance.now();
                // Un draw por mosaico + sincronizacion: cada draw es corto y
                // la referencia (Δs 0,25) no dispara el TDR de Windows (~2 s).
                for (let y = 0; y < size; y += tile) {
                    for (let x = 0; x < size; x += tile) {
                        const w = Math.min(tile, size - x);
                        const h = Math.min(tile, size - y);
                        target.scissor.set(x, y, w, h);
                        target.scissorTest = true;
                        this.#renderer.setRenderTarget(target);
                        this.#renderer.render(this.#scene, this.#camera);
                        this.#renderer.readRenderTargetPixels(target, x, y, 1, 1, pixel);
                    }
                }
                const renderMs = performance.now() - start;
                const pixels = new Uint8Array(size * size * 4);
                target.scissorTest = false;
                this.#renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels);
                this.#renderer.setRenderTarget(null);
                target.dispose();
                for (const o of hidden) o.visible = true;

                this.#fixedSize = savedFixed;
                this.#updateProjection();

                // readPixels viene de abajo hacia arriba: invertir filas. Alfa a 255 (PNG RGB).
                const canvas = document.createElement('canvas');
                canvas.width = size;
                canvas.height = size;
                const ctx = canvas.getContext('2d')!;
                const image = ctx.createImageData(size, size);
                const row = size * 4;
                for (let yy = 0; yy < size; yy++) {
                    image.data.set(pixels.subarray((size - 1 - yy) * row, (size - yy) * row), yy * row);
                }
                for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
                ctx.putImageData(image, 0, 0);
                return { dataUrl: canvas.toDataURL('image/png'), width: size, height: size, renderMs };
            },

            getPixelSizeMm: (heightPx) => {
                if (this.#camera !== this.#orthoCamera) return null;
                const worldPerPixel = (this.#orthoCamera.top - this.#orthoCamera.bottom) / this.#orthoCamera.zoom / heightPx;
                return worldPerPixel / this.#worldScale;
            },

            gpuInfo: () => {
                const gl = this.#renderer.getContext() as WebGL2RenderingContext;
                const ext = gl.getExtension('WEBGL_debug_renderer_info');
                return {
                    vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) as string : null,
                    renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) as string : null,
                    max3DTextureSize: gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number,
                };
            },
        };
        return api;
    }
}
