import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { detectGlassTier } from '../apps/web/src/glass-tier.ts';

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
