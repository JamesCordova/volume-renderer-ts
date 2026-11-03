import { useRef } from 'react'
import { useNiftiUploadStore } from '../store/upload.ts'
import UploadProgress from './UploadProgress.tsx'

const BUSY_PHASES = new Set(['unzipping', 'creating', 'uploading', 'confirming', 'processing'])

/** Subir un NIfTI (.nii / .nii.gz). A diferencia de un RAW, la cabecera ya trae
 * dimensiones, espaciado, orientacion y escala; solo se elige como interpretar
 * los valores. Un NIfTI 4D se procesa con su primer volumen (queda advertencia). */
export default function UploadNifti() {
    const name = useNiftiUploadStore((s) => s.name)
    const file = useNiftiUploadStore((s) => s.file)
    const valueKind = useNiftiUploadStore((s) => s.valueKind)
    const progress = useNiftiUploadStore((s) => s.progress)
    const setName = useNiftiUploadStore((s) => s.setName)
    const setFile = useNiftiUploadStore((s) => s.setFile)
    const setValueKind = useNiftiUploadStore((s) => s.setValueKind)
    const upload = useNiftiUploadStore((s) => s.upload)

    const fileInputRef = useRef<HTMLInputElement>(null)
    const isBusy = BUSY_PHASES.has(progress.phase)
    const inputClass = 'rounded border border-[var(--color-border)] bg-[var(--color-bg-subtle)] px-2 py-1 outline-none focus:border-[var(--color-border-strong)] disabled:opacity-50'

    return (
        <div className="pointer-events-auto flex w-72 max-w-[90vw] flex-col gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-3 text-xs text-[var(--color-fg)] shadow-[0_1px_3px_var(--color-shadow)]">
            <span className="font-medium">Subir volumen NIfTI</span>

            <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Nombre del estudio"
                disabled={isBusy}
                className={inputClass}
            />

            <button
                type="button"
                disabled={isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="rounded border border-[var(--color-border-strong)] px-2 py-1 text-left hover:bg-[var(--color-hover)] disabled:opacity-50"
            >
                {file ? `${file.name} (${file.size} bytes)` : 'Elegir archivo .nii / .nii.gz'}
            </button>
            <input
                ref={fileInputRef}
                type="file"
                accept=".nii,.gz"
                className="hidden"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />

            <label className="flex flex-col gap-0.5">
                <span className="text-[10px] text-[var(--color-fg-subtle)]">Valores</span>
                <select
                    value={valueKind}
                    disabled={isBusy}
                    onChange={(e) => setValueKind(e.target.value as typeof valueKind)}
                    className={inputClass}
                >
                    <option value="auto">Automatico (HU si hay aire, &lt; -500)</option>
                    <option value="hu">Unidades Hounsfield (CT)</option>
                    <option value="normalized">Otra escala (se normaliza)</option>
                </select>
            </label>

            <button
                type="button"
                disabled={isBusy || !file}
                onClick={() => { void upload() }}
                className="rounded bg-[var(--color-invert)] px-2 py-1 text-[var(--color-invert-fg)] hover:bg-[var(--color-invert-hover)] disabled:opacity-50"
            >
                Subir y procesar
            </button>

            <UploadProgress progress={progress} />
        </div>
    )
}
