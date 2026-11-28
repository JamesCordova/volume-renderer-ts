/**
 * Modo benchmark (RF12, plan B.4). Se activa con ?bench=1 y lo maneja la
 * query string, por ejemplo:
 *
 *   ?bench=1&mode=fps&url=/phantoms/esfera_cubo.nii.gz&config=C4&reps=5
 *   ?bench=1&mode=load&study=<uuid>&lod=preview&warm=1
 *   ?bench=1&mode=capture&study=<uuid>&lod=full&configs=REF,C0,C1,C2,C3,C4,C3@1,C3@2
 *
 * Al terminar deja el resultado en window.__benchResult y
 * window.__benchDone = true (lo lee tools/analysis/run_bench.py con
 * Playwright) y, con &download=1, ademas descarga JSON/PNG.
 */
import { RENDER_CONFIGS, withStep, type RenderConfig, type RenderConfigId } from '../renderer/configs.ts';
import { summarizeFrames } from './frameStats.ts';
import { DEFAULT_TRAJECTORY, trajectoryDuration, trajectoryPose, type TrajectorySpec } from './trajectory.ts';
import type { AxialApi, CameraPose, LoadReport, ViewSpec } from './types.ts';

export interface ViewsFile {
    version: number;
    captureSize?: number;
    tile?: number;
    background?: string;
    jitter?: boolean;
    fallbackPreset?: string;
    fps?: {
        view?: string;
        width?: number;
        height?: number;
        warmupSeconds?: number;
        trajectory?: Partial<TrajectorySpec>;
    };
    views: ViewSpec[];
    /** Vistas propias por volumen (clave: id del estudio o URL). */
    overrides?: Record<string, { views?: ViewSpec[]; fpsView?: string }>;
}

export interface BenchParams {
    /** 'api': solo expone window.__axial (validacion), no mide nada por su cuenta. */
    mode: 'fps' | 'load' | 'capture' | 'api';
    url: string | null;
    study: string | null;
    lod: 'preview' | 'full';
    token: string | null;
    config: string;
    configs: string[];
    step: number | null;
    reps: number;
    warm: number;
    viewsUrl: string;
    width: number | null;
    height: number | null;
    size: number | null;
    tile: number | null;
    download: boolean;
    label: string | null;
}

export function isBenchMode(search = window.location.search): boolean {
    return new URLSearchParams(search).get('bench') === '1';
}

export function parseBenchParams(search = window.location.search): BenchParams {
    const q = new URLSearchParams(search);
    const num = (name: string): number | null => {
        const v = q.get(name);
        return v === null || v === '' ? null : Number(v);
    };
    const mode = (q.get('mode') ?? 'fps') as BenchParams['mode'];
    if (!['fps', 'load', 'capture', 'api'].includes(mode)) throw new Error(`mode invalido: ${mode}`);
    return {
        mode,
        url: q.get('url'),
        study: q.get('study'),
        lod: (q.get('lod') ?? 'preview') as 'preview' | 'full',
        token: q.get('token'),
        config: q.get('config') ?? 'C4',
        configs: (q.get('configs') ?? 'REF,C0,C1,C2,C3,C4').split(',').map(s => s.trim()).filter(Boolean),
        step: num('step'),
        reps: num('reps') ?? (mode === 'fps' ? 5 : 1),
        warm: num('warm') ?? 1,
        viewsUrl: q.get('views') ?? 'bench/views.json',
        width: num('width'),
        height: num('height'),
        size: num('size'),
        tile: num('tile'),
        download: q.get('download') === '1',
        label: q.get('label'),
    };
}

/** 'C3' o 'C3@1' (C3 con Δs = 1 voxel). */
export function parseConfigSpec(spec: string, stepOverride: number | null = null): RenderConfig {
    const [id, step] = spec.split('@');
    const base = RENDER_CONFIGS[id as RenderConfigId];
    if (!base) throw new Error(`Configuracion desconocida: ${spec}`);
    const s = step !== undefined ? Number(step) : stepOverride;
    return s !== null && s !== undefined && Number.isFinite(s) ? withStep(base, s) : base;
}

function configTag(config: RenderConfig): string {
    return `${config.id}@${config.stepVoxels}`;
}

interface Status { set(text: string): void }

function createStatus(): Status {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:10;font:12px monospace;color:#0f0;' +
        'background:rgba(0,0,0,.6);padding:4px 8px;pointer-events:none;white-space:pre';
    document.body.appendChild(el);
    return { set: (text: string) => { el.textContent = text; } };
}

function nextFrame(): Promise<void> {
    return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

function download(name: string, blob: Blob): void {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function load(api: AxialApi, p: BenchParams, cache: RequestCache): Promise<LoadReport> {
    if (p.url) return api.loadUrl(p.url, { cache });
    if (p.study) {
        let token = p.token;
        if (!token) {
            try { token = localStorage.getItem('axial_token'); } catch { token = null; }
        }
        if (!token) throw new Error('Falta token (parametro &token= o sesion iniciada en esta pestana)');
        return api.loadStudy(p.study, p.lod, { cache, token });
    }
    throw new Error('Falta la fuente del volumen: &url= o &study=');
}

/** Corre la trayectoria y devuelve el tiempo de cada fotograma. */
function runTrajectory(
    api: AxialApi, base: CameraPose, spec: TrajectorySpec, onProgress: (s: number) => void,
): Promise<{ frameMs: number[]; t: number[] }> {
    const duration = trajectoryDuration(spec);
    return new Promise(resolve => {
        const frameMs: number[] = [];
        const t: number[] = [];
        let start = -1;
        let last = -1;
        let lastReport = 0;
        api.setAnimationLoop(() => {
            const now = performance.now();
            if (start < 0) {
                start = now;
            } else {
                frameMs.push(now - last);
                t.push((now - start) / 1000);
            }
            last = now;
            const seconds = (now - start) / 1000;
            if (seconds >= duration) {
                api.setAnimationLoop(() => {});
                resolve({ frameMs, t });
                return;
            }
            api.setCamera(trajectoryPose(base, spec, seconds));
            api.renderFrame();
            // Sincronizar cada fotograma con la GPU: sin vsync, el navegador
            // dispara rAF sin esperar a que la GPU termine, se encolan
            // fotogramas, el "FPS" mide solo el envio de comandos y la cola
            // termina en un TDR (contexto perdido). Verificado en Edge/Intel.
            api.syncGpu();
            if (now - lastReport > 500) {
                lastReport = now;
                onProgress(seconds);
            }
        });
    });
}

function holdFrames(api: AxialApi, seconds: number): Promise<number> {
    return new Promise(resolve => {
        let start = -1;
        let frames = 0;
        api.setAnimationLoop(() => {
            const now = performance.now();
            if (start < 0) start = now;
            if ((now - start) / 1000 >= seconds) {
                api.setAnimationLoop(() => {});
                resolve(frames);
                return;
            }
            api.renderFrame();
            api.syncGpu();
            frames++;
        });
    });
}

function collectMeta(api: AxialApi, viewsFile: ViewsFile | null) {
    const canvas = api.renderer.domElement;
    const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { brands?: Array<{ brand: string; version: string }> } };
    return {
        userAgent: navigator.userAgent,
        brands: nav.userAgentData?.brands ?? null,
        gpu: api.gpuInfo(),
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemoryGb: nav.deviceMemory ?? null,
        canvas: { width: canvas.width, height: canvas.height, pixelRatio: api.renderer.getPixelRatio() },
        devicePixelRatio: window.devicePixelRatio,
        viewsVersion: viewsFile?.version ?? null,
    };
}

export async function runBench(api: AxialApi): Promise<void> {
    const w = window as unknown as Record<string, unknown>;
    w.__benchDone = false;
    const status = createStatus();
    const p = parseBenchParams();
    if (p.mode === 'api') {
        // Lo maneja un script externo (axial-validate) por window.__axial.
        status.set('Modo API: listo para validacion');
        w.__benchDone = true;
        return;
    }
    const result: Record<string, unknown> = {
        schema: 'axial-bench/1',
        mode: p.mode,
        label: p.label,
        startedAt: new Date().toISOString(),
        params: Object.fromEntries(new URLSearchParams(window.location.search)),
    };
    // El token no se guarda en el resultado.
    delete (result.params as Record<string, string>).token;
    const images: Record<string, string> = {};

    try {
        const viewsFile = await fetch(p.viewsUrl, { cache: 'no-store' }).then(r => {
            if (!r.ok) throw new Error(`No se pudo leer ${p.viewsUrl} (${r.status})`);
            return r.json() as Promise<ViewsFile>;
        });
        const sourceKey = p.study ?? p.url ?? '';
        const override = viewsFile.overrides?.[sourceKey];
        const views = override?.views ?? viewsFile.views;
        api.setBackground(viewsFile.background ?? '#000000');
        api.setJitter(viewsFile.jitter ?? true);

        if (p.mode === 'fps') {
            const width = p.width ?? viewsFile.fps?.width ?? 1920;
            const height = p.height ?? viewsFile.fps?.height ?? 1080;
            api.setSize(width, height, 1);
        }

        status.set('Cargando volumen...');
        result.meta = collectMeta(api, viewsFile);

        if (p.mode === 'load') {
            const loads: unknown[] = [];
            for (let rep = 0; rep < 1 + p.warm; rep++) {
                const cold = rep === 0;
                status.set(`Carga ${rep + 1}/${1 + p.warm} (${cold ? 'frio' : 'caliente'})`);
                const report = await load(api, p, cold ? 'no-store' : 'default');
                loads.push({ rep, cold, ...report });
                await nextFrame();
            }
            result.loads = loads;
            result.volume = api.getVolumeInfo();
        } else {
            const report = await load(api, p, 'default');
            result.load = report;
            result.volume = api.getVolumeInfo();
        }

        if (p.mode === 'fps') {
            const config = parseConfigSpec(p.config, p.step);
            const viewId = override?.fpsView ?? viewsFile.fps?.view ?? views[0]?.id;
            const view = views.find(v => v.id === viewId) ?? views[0];
            const preset = api.applyView(view, viewsFile.fallbackPreset);
            api.setConfig(config.id, config.stepVoxels);
            api.setForceInteracting(true); // durante la trayectoria siempre se "interactua" (C4 -> Δs 2)
            const classification = api.flushClassification();
            const spec: TrajectorySpec = { ...DEFAULT_TRAJECTORY, ...(viewsFile.fps?.trajectory ?? {}) };
            const warmup = viewsFile.fps?.warmupSeconds ?? 2;

            status.set(`Calentamiento ${warmup} s (se descartan los fotogramas tras compilar)...`);
            const warmupFrames = await holdFrames(api, warmup);

            const runs: unknown[] = [];
            for (let rep = 0; rep < p.reps; rep++) {
                const { frameMs, t } = await runTrajectory(api, view.camera, spec, s =>
                    status.set(`${configTag(config)} repeticion ${rep + 1}/${p.reps}: ${s.toFixed(1)} s`));
                const summary = summarizeFrames(frameMs);
                runs.push({ rep, frameMs, t, summary });
                status.set(`${configTag(config)} rep ${rep + 1}: mediana ${summary.fpsMedian.toFixed(1)} FPS`);
            }
            api.setForceInteracting(false);
            result.config = config;
            result.renderState = api.getRenderState();
            result.view = view.id;
            result.preset = preset;
            result.trajectory = spec;
            result.warmupFrames = warmupFrames;
            result.classification = classification;
            result.runs = runs;
            result.meta = collectMeta(api, viewsFile); // tamano real del canvas tras setSize
        }

        if (p.mode === 'capture') {
            const size = p.size ?? viewsFile.captureSize ?? 1024;
            const tile = p.tile ?? viewsFile.tile ?? 256;
            const captures: unknown[] = [];
            for (const view of views) {
                for (const rawSpec of p.configs) {
                    // Sufijo "i" (ej. "C4i"): la imagen que se ve MIENTRAS se interactua
                    // (paso adaptativo con su Δs de interaccion). Sin sufijo: en reposo.
                    const interacting = rawSpec.endsWith('i');
                    const config = parseConfigSpec(interacting ? rawSpec.slice(0, -1) : rawSpec);
                    status.set(`Captura ${view.id} ${rawSpec}...`);
                    const preset = api.applyView(view, viewsFile.fallbackPreset);
                    api.setConfig(config.id, config.stepVoxels);
                    api.setForceInteracting(interacting);
                    const classification = api.flushClassification();
                    await nextFrame();
                    const shot = await api.captureImage(size, tile);
                    const effective = api.getRenderState();
                    // Δs realmente usado (al interactuar puede depender del voxel: ver configs.ts)
                    const step = effective.stepVoxels;
                    const tag = `${config.id}${interacting ? 'i' : ''}@${step}`;
                    api.setForceInteracting(false);
                    const name = `${view.id}__${tag}.png`;
                    images[name] = shot.dataUrl;
                    captures.push({
                        view: view.id, config: `${config.id}${interacting ? 'i' : ''}`, stepVoxels: step,
                        interacting, preset, file: name, width: shot.width, height: shot.height,
                        renderMs: shot.renderMs, classification, effective: effective.effective,
                        renderedStepVoxels: effective.stepVoxels,
                    });
                }
            }
            result.captures = captures;
            result.captureNote = 'Sin sufijo: en reposo (C4 con Δs 0,5). Sufijo i: durante la interaccion '
                + '(C4i con Δs 2, la imagen que ve el usuario mientras rota).';
        }
        status.set('Listo');
    } catch (err) {
        result.error = (err as Error).message;
        status.set(`ERROR: ${(err as Error).message}`);
        console.error(err);
    }

    if (w.__axialContextLost) {
        result.error = `${result.error ? `${result.error}; ` : ''}contexto WebGL perdido durante la medicion`;
    }
    result.finishedAt = new Date().toISOString();
    w.__benchImages = images;
    w.__benchResult = result;
    w.__benchDone = true;

    if (p.download) {
        const base = `bench_${p.mode}_${Date.now()}`;
        download(`${base}.json`, new Blob([JSON.stringify(result)], { type: 'application/json' }));
        for (const [name, dataUrl] of Object.entries(images)) {
            const blob = await fetch(dataUrl).then(r => r.blob());
            download(`${base}_${name}`, blob);
        }
    }
}
