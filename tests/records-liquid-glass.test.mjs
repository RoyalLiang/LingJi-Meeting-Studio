import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { detectGlassTier } from '../apps/web/src/glass-tier.ts';
import { createVelocityTracker, rubberBand, stepSpring } from '../apps/web/src/fluid-physics.ts';

test('detectGlassTier maps Apple, Windows, Android, Linux and accessibility preferences accurately', () => {
  assert.equal(detectGlassTier({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15', desktop: true }), 'full');
  assert.equal(detectGlassTier({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) LingJi-iOS/0.3.39.5' }), 'full');
  assert.equal(detectGlassTier({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/130.0', desktop: true }), 'blur');
  assert.equal(detectGlassTier({ userAgent: 'Mozilla/5.0 (Linux; Android 15) LingJi-Android/0.3.39.5' }), 'opaque');
  assert.equal(detectGlassTier({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15', desktop: true }), 'opaque');
  assert.equal(detectGlassTier({ userAgent: 'Mozilla/5.0 (Macintosh)', reducedTransparency: true }), 'opaque');
  assert.equal(detectGlassTier({ userAgent: 'Mozilla/5.0 (Macintosh)', highContrast: true }), 'opaque');
  assert.equal(detectGlassTier({ userAgent: 'Mozilla/5.0 (Macintosh)', hardwareConcurrency: 2 }), 'opaque');
});

test('initializeGlassTier writes dataset.glassTier and reacts to reduced-transparency changes', async () => {
  const source = stripTypeScriptTypes(await readFile(new URL('../apps/web/src/glass-tier.ts', import.meta.url), 'utf8')).replace(/^export /gm, '');
  const reduced = Object.assign(new EventTarget(), { matches: false });
  const contrast = Object.assign(new EventTarget(), { matches: false });
  const forced = Object.assign(new EventTarget(), { matches: false });
  const events = [];
  const document = Object.assign(new EventTarget(), { documentElement: { dataset: {} } });
  document.addEventListener('lingji:glass-tier', event => events.push(event.detail));
  const stop = vm.runInNewContext(`${source}\ninitializeGlassTier(true);`, {
    document,
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)', hardwareConcurrency: 8 },
    matchMedia: query => query.includes('reduced-transparency') ? reduced : query.includes('forced-colors') ? forced : contrast,
    CustomEvent,
  });
  assert.equal(document.documentElement.dataset.glassTier, 'full');
  reduced.matches = true;
  reduced.dispatchEvent(new Event('change'));
  assert.equal(document.documentElement.dataset.glassTier, 'opaque');
  assert.deepEqual(events, ['full', 'opaque']);
  reduced.matches = false;
  reduced.dispatchEvent(new Event('change'));
  forced.matches = true;
  forced.dispatchEvent(new Event('change'));
  assert.equal(document.documentElement.dataset.glassTier, 'opaque');
  stop();
});

test('AccountNavigation avoids pointermove layout thrashing and gates SVG optics to Tier 1', async () => {
  const tsx = await readFile(new URL('../apps/web/src/components/AccountNavigation.tsx', import.meta.url), 'utf8');
  const css = await readFile(new URL('../apps/web/src/components/AccountNavigation.css', import.meta.url), 'utf8');
  const moveBlock = tsx.slice(tsx.indexOf('onPointerMove={'), tsx.indexOf('onPointerUp={'));
  assert.doesNotMatch(moveBlock, /getBoundingClientRect|clientWidth/, 'onPointerMove must read cached bounds without triggering layout');
  assert.doesNotMatch(tsx, /toDataURL|createImageData/);
  assert.match(css, /\[data-glass-tier="full"\]/);
  assert.match(css, /-webkit-backdrop-filter:/);
  assert.match(css, /\[data-glass-tier="opaque"\]/);
});

test('RecordingWidget uses compositor-only scaleY bars and Liquid Glass CSS covers accessibility fallbacks', async () => {
  const widgetTsx = await readFile(new URL('../apps/web/src/components/RecordingWidget.tsx', import.meta.url), 'utf8');
  const widgetCss = await readFile(new URL('../apps/web/src/components/RecordingWidget.css', import.meta.url), 'utf8');
  const glassCss = await readFile(new URL('../apps/web/src/liquid-glass.css', import.meta.url), 'utf8');
  const tokensCss = await readFile(new URL('../apps/web/src/tokens.css', import.meta.url), 'utf8');
  assert.match(widgetTsx, /scaleY\(/);
  assert.doesNotMatch(widgetCss, /transition:\s*height/);
  assert.match(tokensCss, /--muted:var\(--ink-3\)/);
  assert.match(glassCss, /-webkit-backdrop-filter:\s*var\(--lg-blur\)/);
  assert.match(glassCss, /@media\s*\(prefers-reduced-transparency:\s*reduce\)/);
  assert.match(glassCss, /@media\s*\(prefers-contrast:\s*more\)/);
  assert.match(glassCss, /@media\s*\(forced-colors:\s*active\)/);
});

test('fluid-physics velocity tracker, rubber-band damping and damped harmonic spring behave accurately', () => {
  const tracker = createVelocityTracker(100);
  tracker.push(0, 100);
  tracker.push(1.5, 150);
  tracker.push(3.0, 200);
  assert.ok(Math.abs(tracker.get() - 0.03) < 1e-6);
  tracker.reset();
  assert.equal(tracker.get(), 0);

  // Rubber-band passes interior values untouched and damps past bounds
  assert.equal(rubberBand(1, 0, 2, 0.28), 1);
  const under = rubberBand(-1, 0, 2, 0.28);
  assert.ok(under < 0 && under > -0.28);
  const over = rubberBand(4, 0, 2, 0.28);
  assert.ok(over > 2 && over < 2.28);

  // Spring converges cleanly to target with initial velocity handoff
  let state = { value: 0, velocity: 4 };
  for (let i = 0; i < 180; i += 1) {
    state = stepSpring(state, 2, 360, 28, 1 / 60);
  }
  assert.equal(state.value, 2);
  assert.equal(state.velocity, 0);
});

test('Apple Liquid Glass v2 enforces de-boxed hairlines, specular rims, spatial recession and draggable mobile sheet', async () => {
  const glassCss = await readFile(new URL('../apps/web/src/liquid-glass.css', import.meta.url), 'utf8');
  const mobileSheet = await readFile(new URL('../apps/web/src/components/MobileSheet.tsx', import.meta.url), 'utf8');
  const voiceprint = await readFile(new URL('../apps/web/src/components/VoiceprintDialog.tsx', import.meta.url), 'utf8');
  const appTsx = await readFile(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8');
  assert.match(glassCss, /mask-composite:\s*exclude/);
  assert.match(glassCss, /--lg-lens-lifted/);
  assert.match(glassCss, /--lg-sheet-progress/);
  assert.match(glassCss, /body:has\(dialog\.modal\[open\]:not\(\.is-closing\)\)\s+\.app-shell > :is\(\.workspace, \.v10-sidebar, \.workbench-context\)/);
  assert.match(glassCss, /\.select-options\.select-portal\.select-menu/);
  assert.match(glassCss, /body:has\(\.mobile-source-sheet\[open\]\)/);
  assert.match(glassCss, /\.workspace\[data-scrolled="true"\]/);
  assert.match(glassCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(mobileSheet, /mobile-sheet-grabber/);
  assert.match(mobileSheet, /rubberBand/);
  assert.match(mobileSheet, /--lg-sheet-progress/);
  assert.match(voiceprint, /typeof crypto\.randomUUID === 'function'|typeof crypto\.randomUUID==='function'/);
  assert.match(appTsx, /data-scrolled/);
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
