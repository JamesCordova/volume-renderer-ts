# axial-volume-renderer

Frontend de visualización volumétrica de **Axial**. Port a TypeScript del
render de Three.js de [Donitzo/three.js-volume-renderer](https://github.com/Donitzo/three.js-volume-renderer)
(incluido como submódulo de referencia en `../volume-renderer`, sin
modificar), con integración real contra `api-repo`.

## Qué hace

`VolumeRenderer.ts` (el núcleo del render) es completamente agnóstico al
origen del volumen — recibe un array de voxels + dimensiones
(`THREE.Data3DTexture`). Todo el conocimiento de formato/origen vive en
`App.ts`, en `loadNiftiFromArrayBuffer` (parsea NIfTI con `nifti-reader-js`,
sea que el `ArrayBuffer` venga de un archivo local o de la API).

`src/api/client.ts` es el cliente HTTP hacia `api-repo` — deliberadamente sin
dependencia de `localStorage`/DOM (recibe el token como parámetro), para
poder probarlo desde Node sin navegador. Cubre: registro/login, listar
estudios propios, descargar el volumen real (`.nii.gz`, mismo NIfTI que ya
sabe leer el renderer — cero parser nuevo), sesiones/interacciones,
consentimiento informado y el cuestionario SUS.

`App.ts` agrega, vía `lil-gui` (mismo patrón que el resto de la demo):

- **Cuenta Axial**: email/password, iniciar sesión, registrarse, cerrar
  sesión. Token persistido en `localStorage` (best-effort — si no está
  disponible, sigue funcionando sin persistir entre recargas).
- **Subir Estudio (DICOM)**: crea el estudio, sube cada slice (`PUT
  /estudios/{id}/archivos/{filename}`, un archivo = una llamada — sección 6.2
  del documento de clean architecture), confirma la subida (encola el
  procesamiento en `worker-repo`) y hace polling hasta `ready`/`failed`,
  mostrando `stage`/`progress_percent` en vivo. Acepta también un **`.zip`**
  con varios DICOM adentro — se descomprime en el navegador con `fflate`
  (~8kB) antes de subir cada archivo por separado; la API/worker nunca se
  enteran de que hubo un zip, no se rompe el diseño de "un archivo = una
  llamada" (nunca aceptar un blob grande de una sola subida). Filtra
  entradas que no son imagen (`DICOMDIR`, `.txt`, `.xml`, etc.) y aplana
  subcarpetas para evitar colisiones de nombre.
- **Subir Volumen RAW (sin cabecera)**: un `.raw` no trae dims/dtype/spacing
  (a diferencia de un DICOM real) — ninguna librería puede inferirlos si no
  están en el archivo, así que el usuario los declara acá (dims Z/Y/X, tipo
  de dato, spacing en mm) antes de subir. Sube el archivo con el mismo `PUT`
  genérico de arriba y confirma vía `POST .../confirmar-subida-raw`, que
  encola `procesar_volumen_raw` en `worker-repo`. Por defecto usa min-max
  automático (sin asumir HU); hay un toggle **"Declarar ventana HU
  (opcional)"** + dos campos (mínimo/máximo) para cuando el `.raw` SÍ trae
  valores HU real conocidos (típico en 16 bits, `int16`/`uint16`, sin
  comprimir a 8 bits) — declarar la ventana evita que el tejido de interés
  quede aplastado si min-max estira automáticamente entre aire y hueso.
  Mismo polling que la subida DICOM.
- **Mis Estudios (Axial)**: lista los estudios del usuario autenticado
  (`GET /estudios`), elegir nivel de detalle (`preview`/`full`, LOD) y
  cargarlo — reemplaza la descarga de una muestra local por la descarga real
  vía `GET /estudios/{id}/volumen`. Si un estudio falló, muestra el motivo
  real (`error_message`, ver api-repo) en vez de un mensaje genérico.
- **Sesiones e interacciones**: al cargar un estudio se abre una sesión
  (`POST /estudios/{id}/sesiones`); al cargar otro estudio, cerrar sesión, o
  cerrar la pestaña (`beforeunload`, con `fetch(..., {keepalive:true})`
  porque no se puede `await` ahí) se cierra. Cada vez que se termina de
  rotar la cámara (evento `end` de `OrbitControls`) con una sesión activa, se
  registra una interacción `rotar_volumen` con el ángulo/distancia de
  cámara — no bloqueante, solo se loguea el error si falla.
- **Consentimiento informado**: estado actual + botón para aceptar.
- **Cuestionario SUS**: las 10 preguntas (1-5) + envío, muestra el puntaje
  calculado por el backend.

Variable de entorno opcional `VITE_AXIAL_API_URL` (default
`http://localhost:8000`) para apuntar a otro backend sin tocar código.

## Verificado

- `tsc --noEmit` y `npm run build` (`tsc && vite build`) sin errores.
- El cliente HTTP (`src/api/client.ts`) se probó **real** contra el stack
  completo de `infra-repo` (Postgres/Redis/MinIO/worker/api reales, no
  mocks) ejecutándolo directamente con `node --experimental-strip-types`
  (Node 22+, sin build previo): registro → login → listar estudios reales →
  descargar un volumen real y confirmar que es NIfTI válido
  (`nifti-reader-js`) → abrir sesión → registrar interacción → cerrar sesión
  → consultar/aceptar consentimiento → enviar y releer el cuestionario SUS.
  Esto encontró y corrigió 2 bugs reales de tipado en el cliente
  (`endSession` y `recordInteraction` estaban tipados con un cuerpo de
  respuesta que el endpoint real no devuelve/sí devuelve, respectivamente).
- El servidor de desarrollo (`npm run dev`) sirve `index.html` y todos los
  módulos nuevos (`App.ts`, `src/api/client.ts`) sin error.
- **Probado en un navegador real** (por el usuario, no automatizado) contra
  el stack completo — esto encontró y corrigió 2 bugs reales más que ningún
  script hubiera detectado: (1) el dropdown de "Mis Estudios" armaba sus
  etiquetas (`"nombre (estado)"`) como clave de un objeto — dos estudios con
  el mismo nombre+estado colisionaban y uno desaparecía del dropdown; se
  agregó el id corto a la etiqueta para desambiguar. (2) `StudyResponse` (en
  `api-repo`) nunca exponía `error_message` de un estudio `failed` — el
  motivo real quedaba solo en Postgres, sin forma de que el cliente lo viera;
  se agregó al schema/router de `api-repo` con test, y el frontend ahora
  distingue `failed` (definitivo, muestra el motivo) de `pending`/`processing`
  (temporal, "reintentá en un momento").
- **Subida de `.zip` real probada por el usuario**: reveló que subir un
  `.zip` sin descomprimir lo trataba como un solo archivo ilegible (SimpleITK
  no sabe abrir zips, no es un formato de imagen) — se agregó `fflate` para
  descomprimir en el navegador (ver arriba). Verificado también con datos que
  NO son CT (un dataset de oftalmología real: OCT + foto de retina) — el
  error de SimpleITK/GDCM es claro y explica por qué (falta la geometría 3D
  que un CT real sí trae).
- **Subida de volumen `.raw` verificada de punta a punta** (`node
  --experimental-strip-types` contra el stack real, incluida una
  reconstrucción completa de las imágenes Docker `api`/`worker`): crear
  estudio → subir `.raw` → confirmar con `dims=[8,16,16]`,
  `spacing=[2.0,1.0,1.0]` → `ready` → NIfTI resultante con
  `dims:[16,16,16]` — coincide exacto con la geometría física esperada.
- **`value_range` (ventana HU opcional) verificado con valores conocidos**:
  un volumen sintético `int16` `[-1000, 0, 1000]` (aire/tejido/hueso) — sin
  declarar ventana dio `[0, 0.5, 1]` (min-max automático); declarando la
  misma ventana que el rango observado (`[-1000, 1000]`) dio exactamente lo
  mismo (matemáticamente equivalente); declarando una ventana más ancha
  (`[-2000, 2000]`) dio `[0.25, 0.5, 0.75]` — genuinamente distinto,
  confirmado leyendo los píxeles reales del `.nii.gz` con `nifti-reader-js`,
  no solo que el estudio llegó a `ready`.

**No verificado — límite honesto de este entorno**: no hay un navegador
automatizado disponible aquí, así que el flujo completo *dentro* de la UI
real (abrir la página, tipear el login, hacer clic, ver el volumen
renderizado) no se probó de forma automatizada — solo su lógica subyacente
(el cliente HTTP) contra el backend real, y que el código compila/bundlea
sin errores. Antes de dar esto por "listo para usar", conviene que alguien
lo abra en un navegador real (`npm run dev`) y lo pruebe a mano una vez.

## Raycasting de la tesis y medición (plan de implementación A, B, F)

### Shader (`src/renderer/VolumeRenderer.ts`, Tabla 10)

- **Δs en vóxeles** (uniform `stepVoxels`; Δs en el mundo = Δs × vóxel más
  chico). Muestreo sobre una grilla fija del rayo `t_k = t0 + k·Δs`
  (`t0` = entrada + jitter·Δs). `MAX_STEPS` se calcula por volumen y Δs
  mínimo y se recompila al cargar. `RAY_STEPS` queda solo para los demos de
  funciones GLSL.
- **FT RGBA 1D** (`src/renderer/transferFunction.ts`, 1024 texeles RGBA8)
  definida por puntos de control en HU o en valor de textura. La opacidad está
  definida para Δs₀ = 0,5 y se corrige con `α' = 1 − (1 − α)^(Δs/Δs₀)`; los
  multiplicadores se aplican antes de la corrección. Presets: hueso, tejido
  blando, pulmón/vía aérea, piel, rampas genéricas y `umbral` (para medir
  tamaños). El camino viejo (paleta PNG + extinción) sigue para los demos.
- **Terminación temprana** (`α_acum ≥ α_max`, 0,95), **salto de espacio
  vacío** (bloques de 8³ con mín/máx que incluyen 1 vóxel de borde,
  clasificados en CPU contra la FT y el contraste en O(bloques) con una
  sparse table; reclasificación con debounce de 50 ms y, mientras está
  pendiente, todos los bloques se marcan "no vacíos" para no mostrar huecos)
  y **paso adaptativo** (Δs = 2 mientras OrbitControls emite `change`, 0,5 a
  los 150 ms de quietud). Solo para volúmenes estáticos (`timeCount = 1`).
- Configuraciones C0–C4 y REF en `src/renderer/configs.ts` (una sola fuente
  para la UI de desarrollo y el arnés). Se eligen en lil-gui → "Aceleración y
  FT (tesis)", que también muestra Δs actual, % de bloques vacíos, qué quedó
  compilado y FPS. Por defecto la app usa C4.
- Cámara ortográfica (lil-gui o `setCamera({orthographic: true})`): el rayo
  sale del plano cercano. `getPixelSizeMm()` convierte píxeles a mm.
- Jitter con semilla fija (nunca `Math.random()` por fotograma salvo que se
  active "Jitter animado").

### Cargador (`src/renderer/volumeData.ts` + Web Worker)

- Decodificación, orientación, normalización, textura y grilla de bloques en
  un Web Worker, en una sola pasada sobre arrays tipados (sin `Array.from` ni
  callbacks por vóxel); los buffers viajan como transferables. float16 por
  tabla (`halfFloat.ts`); `uint8` va directo a `R8`.
- Tipos NIfTI 2, 4, 8, 16, 64, 256, 512, 768; `scl_slope`/`scl_inter`
  (0 = sin escala); big-endian; `xyzt_units` en m/µm → mm; rechaza con causa
  cabeceras dañadas y tamaños inconsistentes; NaN/inf con advertencia.
- **Orientación**: lee qform/sform y asigna cada eje de vóxel al eje de
  Three.js con el que más se alinea. Convención única: **+X = izquierda del
  paciente** (el derecho del paciente a la izquierda del observador), **+Y =
  superior**, **+Z = anterior**. Se ignora la oblicuidad residual (se avisa).
- **Normalización**: para estudios del backend manda el `value_kind` que
  informa `GET /estudios/{id}` (`metadata`, plan E.6): `hu` (int16 en HU
  reales) → rango fijo [−1024, 3071]; `normalized` (float32) → [0, 1]. Sin
  esa información (estudios procesados antes de E.1, o archivos locales):
  `uint8` → /255; mínimo < −500 → HU con el mismo rango fijo; float32 en
  [0, 1] de un backend viejo → HU [−1000, 1000] (`BACKEND_VOLUME_HINT`); si
  no, mín–máx. El volumen queda centrado.
- Subida (React): DICOM, RAW (con "los valores son HU" + intercepto y orden
  de bytes) y NIfTI. Al terminar se muestra el resultado real: advertencias
  del procesamiento o el motivo del fallo (antes decía "Listo" aunque
  hubiera fallado). Al cargar un estudio, sus advertencias aparecen en el
  estado de la biblioteca.
- Controla `MAX_3D_TEXTURE_SIZE` y falla con un mensaje claro.

### Instrumentación (RF12, `src/bench/`)

- Marcas de carga `solicitud → descargado → parseado → textura_subida →
  primer_fotograma` (este último con sincronización de GPU). Al cargar un
  estudio desde la biblioteca se registran como interacción `tiempo_carga`.
- `window.__axial` (solo `pnpm dev` o `?bench=1`): `sampleAt(i,j,k)`
  (intensidad del archivo, como nibabel), `textureValueAt`,
  `evalTransferFunction[Hu]`, `setConfig`, `setPreset`, `setWindow`,
  `setCutoff`, `setClipFraction`, `getCamera`/`setCamera`, `applyView`,
  `captureImage`, `getPixelSizeMm`, `gpuInfo`… (ver `src/bench/types.ts`).
- **Modo benchmark** `?bench=1&mode=load|fps|capture&url=…|study=…&lod=…&config=C4&reps=5`
  (sin UI de React). Deja el resultado en `window.__benchResult` (y con
  `&download=1` lo descarga). Lo maneja `backend-repo/tools` (Playwright +
  SSIM + estadística); ahí está explicado qué se mide y cómo.
- Vistas fijas versionadas en `public/bench/views.json`.

### Verificado (Edge 158 en Windows 11, GPU Intel integrada vía ANGLE/D3D11)

Con los fantasmas de `backend-repo/tools` servidos en `public/phantoms/`:

- **CP-R02**: los marcadores guardados en RAS, LPS y "sagital" (PIR) se ven
  idénticos (SSIM 1,0000 entre las tres) y en su lugar: derecha del paciente
  a la izquierda en la vista anterior, superior arriba, anterior a la
  izquierda en la vista lateral izquierda.
- **CP-R03**: `sampleAt` = nibabel en 20 puntos (diferencia 0, con
  `scl_slope` 2 / `scl_inter` −1024); alfa de la FT frente a los puntos de
  control: diferencia máxima 0,39/255.
- **CP-R01** (ortográfica, umbral a media altura, preset `umbral`): esfera
  de 80 mm y cubo de 50 mm medidos con error ≤ 0,65 % en los ejes de 0,7 y
  2,5 mm.
- **Aceleración** (torso sintético de 1 mm, 3 vistas, 1024²): C2 idéntico a
  C0 píxel a píxel (diferencia máxima 0/255); C1/C3 difieren ≤ 13/255 solo
  por la terminación temprana; SSIM frente a REF: C0 ≥ 0,995, C4 ≥ 0,983,
  C3 con Δs = 2 ≥ 0,955.
- **Arnés completo** (`axial-bench` → `axial-stats`, trayectoria acortada,
  2 repeticiones, solo para probar la canalización): torso sintético de
  1 mm a 1280×720 con FPS sincronizados por fotograma: C0 28,7 → C1 31,7 →
  C2 84,7 → C3 108,7 → C4 161,3 FPS de mediana (+463 % frente a C0); en
  preview C0 116 → C4 256. Estos números son del fantasma (mucho aire), no
  de CT reales: no son resultados de la tesis.

- **Datos CT reales** (15 volúmenes abiertos, ver `backend-repo/tools`,
  sección 1b): dims, afín y ejes iguales a nibabel y `sampleAt` exacto en
  todos. Vía backend (monolito en Docker), cabeza/tórax/abdomen se ven igual
  que leídos de forma independiente (tras corregir dos bugs del backend).
- **Corrida de validación del arnés con CT reales vía backend** (Edge, 1
  repetición, trayectoria completa de 30 s, C0/C3/C4), perfil A = Intel
  integrada y perfil B = RTX 3050 (forzadas por bandera, GPU comprobada en
  los 84 JSON): mediana de FPS con C4 en full: tórax 101 (A) / 370 (B),
  abdomen 109 / 400, cabeza 135 / 500; C0 en full: 17–40 (A) y 80–149 (B).
  SSIM de C4 frente a REF ≥ 0,97 en todas las vistas. Carga en frío ≤ 5,8 s
  (full) y ≤ 0,3 s (preview). Es una validación de la canalización, no la
  medición de la tesis (faltan 5 repeticiones, 10 visitas de carga, todas
  las configuraciones y Chrome/Firefox).

### No verificado

- Firefox y Chrome (no instalados en esta máquina; Edge sí). En Firefox
  `WEBGL_debug_renderer_info` puede no estar y `layout.frame_rate = 0` debe
  comprobarse a mano; tampoco hay bandera para elegir la GPU.
- `EXT_disjoint_timer_query_webgl2` (tiempo de GPU): no implementado; la
  métrica es el tiempo de fotograma sincronizado.

## Pendiente explícito

- Instrumentar más tipos de interacción además de `rotar_volumen` y
  `cargar_volumen` (ej. cambios de paleta, de ventana HU) si el análisis de
  usabilidad de la tesis lo requiere — se dejó acotado a lo mínimo
  significativo para no sobre-construir sin un pedido concreto.
- UI de login real (hoy el campo de password es un input de texto plano de
  `lil-gui`, sin `type="password"` — aceptable para esta demo, no para producción).
- Manejo de estudios `pending`/`processing` en la lista (hoy el botón
  "Cargar" simplemente avisa que no está listo, sin poll automático).

## Desarrollo local

```bash
pnpm install
pnpm dev       # http://localhost:5173
pnpm build     # tsc && vite build
```

Necesita `api-repo` (y, para procesar estudios nuevos, `worker-repo` +
Redis/MinIO/Postgres — ver `infra-repo`) corriendo y accesible en
`VITE_AXIAL_API_URL` (default `http://localhost:8000`).
