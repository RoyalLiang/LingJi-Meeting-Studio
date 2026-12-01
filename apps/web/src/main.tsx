import { createRoot } from 'react-dom/client';
import { isTauri } from '@tauri-apps/api/core';
import { initializeTheme, readReducedTransparency } from './native-theme';
import { guardCompositionSubmit } from './composition-submit';
import './styles.css';
import './workbench.css';
import './studio-material.css';
guardCompositionSubmit(document);
initializeTheme();
document.documentElement.toggleAttribute('data-studio-opaque', readReducedTransparency());
const desktop = isTauri();
const widgetMode = desktop && location.hash === '#recording-widget';
if (desktop) document.addEventListener('contextmenu', event => event.preventDefault());
document.documentElement.classList.toggle('webview2',desktop && /Windows/.test(navigator.userAgent));
document.documentElement.classList.toggle('recording-capsule-mode',widgetMode);
const root = createRoot(document.getElementById('root')!);
const screen = widgetMode
  ? import('./components/RecordingWidget').then(({ RecordingWidget }) => <RecordingWidget/>)
  : import('./App').then(({ default: App }) => <App/>);
void screen.then(view => root.render(view)).catch(() => root.render(<p role="alert">界面加载失败，请重新打开聆记。</p>));
