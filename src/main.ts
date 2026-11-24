import './style.css'
import App from './App.ts'
import { mountUi } from './ui/main.tsx'
import { isBenchMode } from './bench/runner.ts'

App.init()
// En modo benchmark (?bench=1) no se monta la UI de React: solo el canvas,
// sin paneles encima que cambien lo que se mide.
if (!isBenchMode()) mountUi()
