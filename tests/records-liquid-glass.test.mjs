import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('AccountNavigation avoids pointermove layout thrashing', async () => {
  const tsx = await readFile(new URL('../apps/web/src/components/AccountNavigation.tsx', import.meta.url), 'utf8');
  const css = await readFile(new URL('../apps/web/src/components/AccountNavigation.css', import.meta.url), 'utf8');
  const moveBlock = tsx.slice(tsx.indexOf('onPointerMove={'), tsx.indexOf('onPointerUp={'));
  assert.doesNotMatch(moveBlock, /getBoundingClientRect|clientWidth/, 'onPointerMove must read cached bounds without triggering layout');
  assert.doesNotMatch(tsx, /toDataURL|createImageData/);
  assert.match(css, /prefers-reduced-transparency/);
  assert.match(css, /prefers-reduced-motion/);
});

test('RecordingWidget uses compositor-only scaleY bars', async () => {
  const widgetTsx = await readFile(new URL('../apps/web/src/components/RecordingWidget.tsx', import.meta.url), 'utf8');
  const widgetCss = await readFile(new URL('../apps/web/src/components/RecordingWidget.css', import.meta.url), 'utf8');
  assert.match(widgetTsx, /scaleY\(/);
  assert.doesNotMatch(widgetCss, /transition:\s*height/);
});

test('voiceprint identifiers support environments without randomUUID', async () => {
  const voiceprint = await readFile(new URL('../apps/web/src/components/VoiceprintDialog.tsx', import.meta.url), 'utf8');
  assert.match(voiceprint, /typeof crypto\.randomUUID === 'function'|typeof crypto\.randomUUID==='function'/);
});

test('light meeting and module status badges keep readable foreground contrast', async t => {
  const style = name => readFile(new URL('../apps/web/src/' + name + '.css', import.meta.url), 'utf8');
  const [tokens, layout] = await Promise.all([style('tokens'), style('layout')]);
  const theme = tokens.match(/:root\s*\{([^}]+)\}/)[1];
  const colors = Object.fromEntries([...theme.matchAll(/(--[\w-]+):(#\w{6})/g)].map(match => match.slice(1)));
  const resolve = paint => paint.replace(/var\((--[\w-]+)\)/g, (_, name) => colors[name]);
  const luminance = hex => {
    assert.match(hex, /^#[0-9a-f]{6}$/i);
    const channels = hex.slice(1).match(/../g).map(pair => parseInt(pair, 16) / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  for (const selector of [
    ':root:not([data-theme=dark]) .app-shell .meeting-header[data-capture=completed] .record-meta .status',
    '.module-check-result[data-state=success] .module-check-state',
  ]) {
    const rules = layout.split(selector + '{').slice(1).map(part => part.split('}')[0]);
    const props = Object.fromEntries(rules.flatMap(rule => rule.split(';').map(prop => prop.split(':'))));
    const [dark, light] = [props.color, props.background].map(resolve).map(luminance).sort((a, b) => a - b);
    const ratio = (light + 0.05) / (dark + 0.05);
    t.diagnostic(selector + ' ' + ratio.toFixed(2));
    assert.ok(ratio >= 4.5);
  }
});

test('studio styles keep the lines between minutes topics visible', async () => {
  const style = name => readFile(new URL('../apps/web/src/' + name + '.css', import.meta.url), 'utf8');
  const [tree, studio] = await Promise.all([style('components/minutes-tree'), style('studio')]);
  assert.match(tree, /\.minutes-branch:not\(:last-child\)::before\s*\{[^}]*background:var\(--branch-line\)/);
  assert.match(tree, /\.minutes-branch:not\(:first-child\)>h4::before\s*\{[^}]*background:var\(--branch-line\)/);
  assert.doesNotMatch(studio, /\.minutes-branch[^{}]*::before[^{}]*\{[^}]*display:\s*none\b/);
});

test('v5.3 concentric radius tokens and deepened popover glass optics stay intact', async () => {
  const [tokens, selectCss, toastCss] = await Promise.all([
    readFile(new URL('../apps/web/src/tokens.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Select.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Toast.css', import.meta.url), 'utf8'),
  ]);
  for (const token of ['--r-shell:', '--r-sheet:', '--r-card:', '--r-item:', '--r-control:', '--r-micro:', '--r-pill:']) {
    assert.ok(tokens.includes(token), `Missing concentric radius token ${token}`);
  }
  assert.match(tokens, /--lg-blur-menu:\s*36px\b/);
  assert.match(selectCss, /backdrop-filter:\s*blur\(var\(--lg-blur-menu,\s*36px\)\)/);
  assert.match(toastCss, /backdrop-filter:\s*blur\(var\(--lg-blur-menu,\s*36px\)\)/);
});

test('v5.3 zero-jump scroll gutters and sub-pixel clip-path audio waveform stay intact', async () => {
  const [layoutCss, settingsCss, audioTsx, audioCss] = await Promise.all([
    readFile(new URL('../apps/web/src/layout.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/SettingsPage.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/AudioPlayer.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/AudioPlayer.css', import.meta.url), 'utf8'),
  ]);
  assert.match(layoutCss, /\.settings-pages\s*\{[^}]*scrollbar-gutter:\s*stable\b/);
  assert.match(settingsCss, /\.settings-page\s*>\s*\.settings-pages\s*\{[^}]*scrollbar-gutter:\s*stable\b/);
  assert.match(audioTsx, /clipPath\s*=\s*`inset\(0 \$\{remaining\}% 0 0\)`/);
  assert.match(audioCss, /\.player-wave-fill\s*\{[^}]*clip-path:\s*inset\(0 100% 0 0\)/);
});
