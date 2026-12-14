import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { transform } from 'esbuild';

test('AccountNavigation avoids pointermove layout thrashing', async () => {
  const [tsx, css, materialCss] = await Promise.all([
    readFile(new URL('../apps/web/src/components/AccountNavigation.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/AccountNavigation.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio-material.css', import.meta.url), 'utf8'),
  ]);
  const moveBlock = tsx.slice(tsx.indexOf('onPointerMove={'), tsx.indexOf('onPointerUp={'));
  assert.doesNotMatch(moveBlock, /getBoundingClientRect|clientWidth/, 'onPointerMove must read cached bounds without triggering layout');
  assert.doesNotMatch(tsx, /toDataURL|createImageData/);
  assert.match(css, /prefers-reduced-transparency/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /\.account-navigation:not\(\[data-dragging\]\)\s*>\s*button\[aria-current="page"\]\s*\{[^}]*background:/);
  assert.match(css, /\.account-navigation-lens\s*\{[^}]*opacity:\s*0;[^}]*transition:\s*none;/);
  assert.match(css, /\.account-navigation\[data-dragging\]\s+\.account-navigation-lens\s*\{\s*opacity:\s*1;/);
  assert.match(materialCss, /:root:not\(\[data-studio-opaque\]\)\s+\.app-shell\s+\.account-navigation:not\(\[data-dragging\]\)\s*>\s*button\[aria-current="page"\]/);
  assert.doesNotMatch(materialCss, /\.account-navigation-lens\s*\{[^}]*transition-timing-function:\s*var\(--studio-spring\)/);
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

test('v5.3 light and dark semantic controls keep WCAG AA foreground contrast', async t => {
  const style = name => readFile(new URL('../apps/web/src/' + name + '.css', import.meta.url), 'utf8');
  const [tokens, studio, layout, syncCss] = await Promise.all([
    style('tokens'),
    style('studio'),
    style('layout'),
    style('components/PrivateSyncSettings'),
  ]);
  const extractVars = block => Object.fromEntries(
    [...block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{3,6})\b/gi)].map(([, k, v]) => [k, v]),
  );
  const rootLight = extractVars(tokens.match(/:root\s*\{([^}]+)\}/)[1]);
  const rootDark = extractVars(tokens.match(/:root\[data-theme=dark\]\s*\{([^}]+)\}/)[1]);
  const studioLight = {
    ...rootLight,
    ...extractVars(tokens.match(/:root:not\(\.recording-capsule-mode\):has\(\.app-shell\)\s*\{([^}]+)\}/)[1]),
  };
  const studioDark = {
    ...rootDark,
    ...extractVars(tokens.match(/:root\[data-theme=dark\]:not\(\.recording-capsule-mode\):has\(\.app-shell\)\s*\{([^}]+)\}/)[1]),
  };
  const expandHex = hex => {
    const clean = hex.replace(/^#/, '');
    return '#' + (clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean);
  };
  const luminance = hex => {
    const h = expandHex(hex);
    assert.match(h, /^#[0-9a-f]{6}$/i);
    const channels = h.slice(1).match(/../g).map(pair => parseInt(pair, 16) / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const contrast = (a, b) => {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (light + 0.05) / (dark + 0.05);
  };
  const resolveVar = (palette, expr) => {
    const m = expr.match(/var\((--[\w-]+)(?:,\s*var\((--[\w-]+)\))?\)/);
    if (m) return palette[m[1]] || (m[2] && palette[m[2]]);
    return expr.trim();
  };

  // .button.danger:hover in Light and Dark
  const dangerLightRule = studio.match(/:is\(\.app-shell,\s*\.modal\)\s*\.button\.danger:hover:not\(:disabled\)\s*\{([^}]+)\}/)[1];
  const dangerDarkRule = studio.match(/:root\[data-theme=dark\]\s*:is\(\.app-shell,\s*\.modal\)\s*\.button\.danger:hover:not\(:disabled\)\s*\{([^}]+)\}/)[1];
  const dangerLightBg = resolveVar(studioLight, dangerLightRule.match(/background:\s*([^;]+)/)[1]);
  const dangerLightFg = dangerLightRule.match(/color:\s*([^;]+)/)[1].trim();
  const dangerDarkFg = dangerDarkRule.match(/color:\s*([^;]+)/)[1].trim();
  const dangerDarkBg = resolveVar(studioDark, dangerLightRule.match(/background:\s*([^;]+)/)[1]);
  const dangerLightRatio = contrast(dangerLightFg, dangerLightBg);
  const dangerDarkRatio = contrast(dangerDarkFg, dangerDarkBg);
  t.diagnostic(`danger:hover light=${dangerLightRatio.toFixed(2)} dark=${dangerDarkRatio.toFixed(2)}`);
  assert.ok(dangerLightRatio >= 4.5, `Light .button.danger:hover contrast ${dangerLightRatio.toFixed(2)} < 4.5`);
  assert.ok(dangerDarkRatio >= 4.5, `Dark .button.danger:hover contrast ${dangerDarkRatio.toFixed(2)} < 4.5`);

  // .account-avatar in Light and Dark (both gradient stops against --on-accent)
  const avatarRule = syncCss.match(/\.account-overview-banner\s+\.account-avatar\s*\{([^}]+)\}/)[1];
  assert.match(avatarRule, /color:\s*var\(--on-accent\)/);
  for (const [mode, palette] of [['light', studioLight], ['dark', studioDark]]) {
    for (const stop of ['--brand-bright', '--brand']) {
      const ratio = contrast(palette['--on-accent'], palette[stop]);
      t.diagnostic(`account-avatar ${mode} ${stop}=${ratio.toFixed(2)}`);
      assert.ok(ratio >= 4.5, `${mode} .account-avatar (${stop}) contrast ${ratio.toFixed(2)} < 4.5`);
    }
  }

  // .module-check-result[data-state=success] in Light and Dark
  assert.match(layout, /\.module-check-result\[data-state=success\]\s+\.module-check-state\{background:var\(--accent-soft\);color:var\(--up\)\}/);
  for (const [mode, palette] of [['light', studioLight], ['dark', studioDark]]) {
    const ratio = contrast(palette['--up'], palette['--accent-soft']);
    t.diagnostic(`module-check-result[success] ${mode}=${ratio.toFixed(2)}`);
    assert.ok(ratio >= 4.5, `${mode} .module-check-result[data-state=success] contrast ${ratio.toFixed(2)} < 4.5`);
  }
});

test('v5.3 prefers-contrast:more gates, [open] dialog gating, CSS hygiene, and recording-capsule-mode integrity', async () => {
  const [tokens, material, voiceCss, agentCss] = await Promise.all([
    readFile(new URL('../apps/web/src/tokens.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio-material.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/VoiceprintDialog.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingAgentCenter.css', import.meta.url), 'utf8'),
  ]);

  // prefers-contrast: more must use :not(.recording-capsule-mode) to out-specify v5.3 blocks
  const contrastBlock = material.slice(material.indexOf('@media (prefers-contrast: more)'));
  assert.match(contrastBlock, /:root:not\(\.recording-capsule-mode\):has\(\.app-shell\)/);
  assert.match(contrastBlock, /:root\[data-theme=dark\]:not\(\.recording-capsule-mode\):has\(\.app-shell\)/);

  // Zero resize: vertical and zero bare vh units across all apps/web/src/**/*.css
  const cssRoot = fileURLToPath(new URL('../apps/web/src/', import.meta.url));
  const entries = await readdir(cssRoot, { recursive: true });
  const cssFiles = entries.filter(entry => entry.endsWith('.css'));
  assert.ok(cssFiles.length > 0, 'Expected CSS files under apps/web/src');
  for (const file of cssFiles) {
    const css = await readFile(join(cssRoot, file), 'utf8');
    assert.doesNotMatch(css, /resize:\s*vertical\b/, `${file} must not contain resize: vertical`);
    assert.doesNotMatch(css, /(?:^|[^a-zA-Z0-9_-])[0-9]+(?:\.[0-9]+)?vh\b/, `${file} must use dvh/svh/lvh instead of bare vh`);
  }

  // dialog/modal display:flex rules in VoiceprintDialog.css & MeetingAgentCenter.css must be gated behind [open]
  for (const [name, css] of [['VoiceprintDialog.css', voiceCss], ['MeetingAgentCenter.css', agentCss]]) {
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*display\s*:\s*flex[^}]*)\}/g)) {
      const sel = m[1].trim();
      if (/(?:^|[\s.>~+])(dialog|\.modal)(?=[\s.:[#,{]|$)/i.test(sel) && !/\.modal-(header|body|footer|actions)/.test(sel)) {
        assert.match(sel, /\[open\]/, `${name} selector "${sel}" sets display:flex without [open] gate`);
      }
    }
  }

  // :root.recording-capsule-mode stays intact
  assert.match(tokens, /:root\.recording-capsule-mode\{color-scheme:light;--page:#e8efeb;--bg:#f7faf8;[^}]*--accent:#286249;[^}]*--on-accent:#f8fcf9;/);
  assert.match(tokens, /:root\.recording-capsule-mode\[data-theme=dark\]\{color-scheme:dark;--page:#121c17;--bg:#1b2821;[^}]*--accent:#a6d9b7;[^}]*--on-accent:#143421;/);
});

test('Wave-6 desktop overlay chrome, gutter-free workspace, and thin scrollbars stay intact', async () => {
  const [mainRs, layoutCss, studioCss, controlsCss] = await Promise.all([
    readFile(new URL('../apps/desktop/src-tauri/src/main.rs', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/layout.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/controls.css', import.meta.url), 'utf8'),
  ]);

  // 1. Tauri macOS overlay titlebar + Light/Dark window canvas colors
  assert.match(mainRs, /title_bar_style\(\s*tauri::TitleBarStyle::Overlay\s*\)/);
  assert.match(mainRs, /\.hidden_title\(\s*true\s*\)/);
  assert.match(mainRs, /tauri::webview::Color\(\s*255,\s*255,\s*255,\s*255\s*\)/);
  assert.match(mainRs, /tauri::webview::Color\(\s*17,\s*18,\s*20,\s*255\s*\)/);
  assert.doesNotMatch(mainRs, /TitleBarStyle::Transparent/);
  assert.doesNotMatch(mainRs, /Color\(\s*234,\s*240,\s*236\b/);
  assert.doesNotMatch(mainRs, /Color\(\s*27,\s*36,\s*33\b/);

  // 2. .app-shell > .workspace has no non-none box-shadow in layout.css (no gray gutter leak)
  const workspaceRules = [...layoutCss.matchAll(/\.app-shell\s*>\s*\.workspace\s*\{([^}]*)\}/g)];
  assert.ok(workspaceRules.length > 0, 'Expected .app-shell > .workspace rules in layout.css');
  for (const [, body] of workspaceRules) {
    for (const shadowMatch of body.matchAll(/box-shadow\s*:\s*([^;]+)/g)) {
      assert.equal(shadowMatch[1].trim(), 'none', `.app-shell > .workspace must not set box-shadow (${shadowMatch[1]})`);
    }
  }
  // html & body share --bg-canvas, and fixed desktop sidebar resets height:auto
  assert.match(layoutCss, /html:not\(\.recording-capsule-mode\):has\(\.app-shell\)/);
  assert.match(studioCss, /\.app-shell\s*>\s*\.v10-sidebar\s*\{[^}]*height:\s*auto\b/);

  // 3. controls.css defines custom thin 6px ::-webkit-scrollbar (without overriding it via scrollbar-width:thin in Blink)
  assert.match(
    controlsCss,
    /::-webkit-scrollbar\s*\{[^}]*width:\s*6px\b[^}]*height:\s*6px\b/,
  );
  assert.match(controlsCss, /@supports not selector\(::-webkit-scrollbar\)/);
});

test('Settings and Extensions GlassNavigation menus share geometry and keep relative lens anchor', async () => {
  const [agentCss, layoutCss, studioCss] = await Promise.all([
    readFile(new URL('../apps/web/src/components/MeetingAgentCenter.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/layout.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio.css', import.meta.url), 'utf8'),
  ]);
  assert.match(agentCss, /\.ma-navigation\s*\{[^}]*position:\s*relative\b[^}]*flex:\s*0 1 auto\b[^}]*width:\s*fit-content\b/);
  assert.doesNotMatch(agentCss, /\.ma-navigation\s*\{[^}]*flex:\s*1\b/);
  assert.doesNotMatch(layoutCss, /\.ma-navigation\s*\{[^}]*position:\s*(?:static|sticky)\b/);
  assert.match(layoutCss, /\.workspace\s+\.workspace-scroll\s*\{[^}]*scrollbar-gutter:\s*stable\b/);
  assert.match(studioCss, /\.app-shell\s+\.account-navigation\s*\{[^}]*align-items:\s*stretch\b[^}]*gap:\s*0\b[^}]*padding:\s*4px\b/);
});

test('Option B isolates macOS overlay traffic lights, enables main drag, and fixes overlays/Toasts', async () => {
  const [mainRs, studioCss, layoutCss, appTsx, minutesTsx, minutesCss] = await Promise.all([
    readFile(new URL('../apps/desktop/src-tauri/src/main.rs', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/layout.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Minutes.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Minutes.css', import.meta.url), 'utf8'),
  ]);

  assert.match(mainRs, /CapabilityBuilder::new\("local-capture"\)\.window\("main"\)[\s\S]*core:window:allow-start-dragging[\s\S]*core:window:allow-internal-toggle-maximize[\s\S]*core:window:allow-is-fullscreen/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\s+\.app-shell\s*>\s*\.v10-sidebar\s*\{\s*top:\s*32px;/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\s+\.app-shell\s*>\s*\.macos-sidebar-toggle/);
  assert.match(studioCss, /width:\s*calc\(var\(--sidebar-w,\s*244px\)\s*\+\s*10px\)/);
  assert.match(studioCss, /\.macos-traffic-rail/);
  assert.doesNotMatch(layoutCss, /\.rail-brand\s+\.brand\s+b\s*\{\s*display:\s*none\s*\}/);
  assert.match(layoutCss, /\.workspace\s+\.meeting-highlights-slot\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*72px 20px auto auto/);
  assert.match(layoutCss, /\.workspace\s+\.workspace-reading-row\s*>\s*\.workspace-scroll\s*\{\s*flex:\s*1 1 0%;\s*height:\s*auto/);
  assert.match(appTsx, /className="workspace-reading-row"[^>]*><div className="meeting-highlights-slot" ref=\{setFocusTarget\}\/><div ref=\{scrollRoot\} className=/);
  assert.match(minutesTsx, /createPortal\(focusToggle,\s*focusTarget\?\.closest\('\.workspace-reading-row'\)/);
  assert.match(minutesCss, /\.toast\.feedback-toast\.minutes-failure-toast\s*\{[^}]*color-mix\(in srgb,\s*var\(--warn\)\s*10%,\s*color-mix\(in srgb,\s*var\(--bg-elev,\s*var\(--bg\)\)\s*94%,\s*transparent\)\)/);
});

test('Direct 1-click quick record, tooltip visibility checks, and dark recording card tokens', async () => {
  const [appTsx, probeJs, uiTsx, studioCss] = await Promise.all([
    readFile(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/desktop/src-tauri/src/probe.js', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/ui.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio.css', import.meta.url), 'utf8'),
  ]);

  assert.match(appTsx, /quick=\{startQuickRecord\}/);
  assert.doesNotMatch(appTsx, /studio-record-stage|openQuickPage/);
  assert.doesNotMatch(probeJs, /section\[aria-label="快速记录"\]/);
  assert.match(uiTsx, /getComputedStyle\(parent\)\.display\s*===\s*'none'/);
  assert.match(uiTsx, /anchor\.removeAttribute\('aria-describedby'\)/);
  assert.match(uiTsx, /title=\{props\.disabled\s*\?\s*label\s*:\s*undefined\}/);
  assert.match(studioCss, /\.meeting-header:is\(\[data-capture=recording\],\[data-capture=paused\]\)\s*>\s*\.meeting-controls\s*\{[^}]*--ink-3:\s*#b4b5bd/);
  assert.match(studioCss, /\.audio-player\[data-dock=expanded\]\s+\.studio-player-expand\s*\{[^}]*grid-column:\s*3/);
  assert.match(studioCss, /\.meeting-playback-dock:has\(\[data-dock=expanded\]\)\s*\{[^}]*z-index:\s*30/);
});

test('Post-meeting finish never raises main window, partial errors stay visible, orphan quick records clean up, and P2 polish holds', async () => {
  const [widgetRs, statusRs, appTsx, contextTsx, highlightsTsx] = await Promise.all([
    readFile(new URL('../apps/desktop/src-tauri/src/recording_widget.rs', import.meta.url), 'utf8'),
    readFile(new URL('../apps/desktop/src-tauri/src/status_bar.rs', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/WorkbenchContext.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingHighlights.tsx', import.meta.url), 'utf8'),
  ]);

  assert.match(widgetRs, /pub suppress_auto_minimize:\s*bool/);
  assert.match(widgetRs, /fn hide_floating\(/);
  const updateBody = widgetRs.slice(widgetRs.indexOf('pub async fn recording_widget_update'), widgetRs.indexOf('pub fn prepare('));
  assert.doesNotMatch(updateBody, /resident::show/);
  const nativeFinish = widgetRs.slice(widgetRs.indexOf('"finish" =>'), widgetRs.indexOf('"toggle" | "pause" if status.can_resume'));
  assert.doesNotMatch(nativeFinish, /resident::show/);
  assert.match(statusRs, /if event\.id\.as_ref\(\) == "status-resume" \{ show\(app\); \}/);
  assert.match(appTsx, /suppressAutoMinimize=\{captureIssues\.length>0\}/);
  assert.match(appTsx, /pending\.id===record\.id && pending\.cursor===record\.cursor/);
  assert.match(appTsx, /emptyAt=.*encodeURIComponent\(pending\.cursor\)/);
  assert.match(contextTsx, /lingji:action-reviewed/);
  assert.match(highlightsTsx, /<Button type="button" variant="ghost"/);
});

test('Feishu/Git automation parity, unclipped Liquid Glass topbar, and deep performance optimizations hold', async () => {
  const [
    feishuTsx,
    feishuConnTsx,
    gitTsx,
    feishuCss,
    gitCss,
    studioCss,
    toastCss,
    selectCss,
    agentCss,
    navTsx,
    popoverTsx,
    tokenTsx,
    appTsx,
    materialCss,
    discussionCss,
    updatesTs,
    moduleCheckTsx,
    uiTsx,
    controlsCss,
    layoutCss,
    followTsx,
    homeCss,
    minutesCss,
    feishuExportTsx,
  ] = await Promise.all([
    readFile(new URL('../apps/web/src/components/FeishuAutomation.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/FeishuConnection.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/GitAutomation.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/FeishuExport.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/GitAutomation.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Toast.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Select.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingAgentCenter.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/AccountNavigation.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingActionsPopover.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/TokenActivity.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio-material.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/CurrentDiscussion.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/useClientUpdates.ts', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/ModuleConnectionCheck.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/ui.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/controls.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/layout.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/ContentFollowAction.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/WorkspaceHome.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Minutes.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/FeishuExport.tsx', import.meta.url), 'utf8'),
  ]);

  // 1. Feishu & Git automation unified header (shared CapabilitySwitch), 2-column card rhythm, Screenshot 2 full-width diagnostic note, form/button/a11y parity, and active polling guard
  assert.match(feishuTsx, /className="automation-heading feishu-heading"/);
  assert.match(feishuTsx, /<CapabilitySwitch\s+label="会后自动导出"/);
  assert.match(feishuTsx, /className="automation-setting-row collaboration-tools"/);
  assert.match(feishuTsx, /className="feishu-saved" role="status"/);
  assert.match(feishuTsx, /if\(!active\|\|!policy\?\.enabled\)return;/);
  assert.match(feishuConnTsx, /if\(!active\|\|!value\?\.enabled\)return;/);
  assert.match(feishuConnTsx, /aria-expanded=\{editing\}/);
  assert.match(feishuConnTsx, /className="collaboration-tool-chevron"/);
  assert.match(feishuConnTsx, /hideInlineMessage onStateChange=\{handleCheckState\}/);
  assert.match(feishuConnTsx, /className=\{`collaboration-tool-note \$\{checkState\.status\}`\}/);
  assert.match(feishuConnTsx, /className="feishu-config-grid"/);
  assert.match(moduleCheckTsx, /passed\|\|hideInlineMessage\?'sr-only':undefined/);
  assert.match(gitTsx, /if\(!isActive\|\|\(!policy\?\.enabled&&!policy\?\.recent\.some\(active\)\)\)return;/);
  assert.match(gitTsx, /footerTarget\?createPortal\(saveActions,footerTarget\):/);
  assert.match(feishuCss, /\.automation-setting-row\s*\{[^}]*grid-template-columns:\s*148px minmax\(0,\s*1fr\)/);
  assert.match(feishuCss, /\.feishu-automation \.collaboration-tool\s*\{[^}]*align-items:\s*center/);
  assert.match(feishuCss, /\.feishu-export \.collaboration-tool-controls,\s*\.feishu-automation \.collaboration-tool-controls\s*\{[^}]*align-items:\s*center/);
  assert.match(feishuCss, /\.feishu-automation \.collaboration-tool-controls \.module-check-result\s*\{[^}]*display:\s*flex;\s*align-items:\s*center;\s*min-height:\s*36px/);
  assert.match(feishuCss, /\.feishu-automation \.collaboration-tool-controls \.capability-switch\s*\{[^}]*height:\s*36px/);
  assert.match(feishuCss, /\.collaboration-tool-note\s*\{[^}]*border-top:\s*1px solid/);
  assert.match(feishuCss, /\.feishu-config-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(feishuCss, /\.feishu-actions \.button\s*\{[^}]*font-size:\s*12px;\s*white-space:\s*nowrap/);
  assert.match(feishuCss, /\.app-shell \.workspace \.meeting-agent-center \.feishu-automation \.button,\s*\.meeting-agent-center \.feishu-automation \.button\s*\{[^}]*height:\s*max\(36px,\s*var\(--touch-target\)\)/);
  assert.match(gitCss, /\.app-shell \.workspace \.meeting-agent-center \.git-automation \.button,\s*\.meeting-agent-center \.git-automation \.button\s*\{[^}]*height:\s*max\(36px,\s*var\(--touch-target\)\)/);
  assert.match(feishuCss, /\.feishu-automation input\[type=checkbox\]\s*\{[^}]*width:\s*18px;[^}]*accent-color:\s*var\(--brand/);
  assert.match(gitCss, /\.account-navigation\.automation-targets\s*\{[^}]*width:\s*fit-content/);

  // 2. Liquid Glass topbar unclipped, aligned controls, disabled contrast, portal glass tokens, searchable select chevron, sibling Toast fix, Button tooltip placement, meeting-learning moved to more-actions popover
  assert.match(studioCss, /\.app-shell \.workspace \.record-header-host \.meeting-header[\s\S]*?overflow:\s*visible/);
  assert.match(studioCss, /\.app-shell \.record-header-host \.meeting-header\s*>\s*\.meeting-controls\s*\{[^}]*max-width:\s*var\(--studio-reading-w,\s*800px\)/);
  assert.match(studioCss, /\.meeting-glass-topbar\s*\{[^}]*padding-block:\s*10px/);
  assert.doesNotMatch(appTsx, /className="meeting-heading-title">[\s\S]*?meeting-learning[\s\S]*?<\/div><div className="record-meta"/);
  assert.match(appTsx, /<MeetingActionsPopover>[\s\S]*?className="meeting-icon meeting-learning"[\s\S]*?删除本次记录[\s\S]*?<\/MeetingActionsPopover>/);
  assert.match(studioCss, /:is\(\.app-shell,\s*\.modal\)\s*\.button:disabled:where\(/);
  assert.match(selectCss, /\.select-options\.select-portal\.select-menu\.select-compact/);
  assert.match(selectCss, /\.select\.select-enhanced\.is-open\s*>\s*\.select-editable\s*>\s*svg/);
  assert.match(materialCss, /:root\[data-studio-shell="true"\],\s*\.app-shell\s*\{[^}]*--liquid-solid:\s*#f6f6f5/);
  assert.match(discussionCss, /\.workbench-context \.current-discussion\.discussion-dock\s*\{[^}]*backdrop-filter:\s*none/);
  assert.match(agentCss, /\.ma-layer \.modal\.glass\[open\]\s*\{[^}]*border-radius:\s*var\(--r-shell,\s*26px\)/);
  assert.match(popoverTsx, /aria-expanded=\{open\}/);
  assert.doesNotMatch(toastCss, /^\.toast\.feedback-toast\s*~\s*\.toast\.feedback-toast\s*\{/m);
  assert.match(toastCss, /\.toast\.feedback-toast:popover-open\s*~\s*\.toast\.feedback-toast:popover-open/);
  assert.match(uiTsx, /window\.visualViewport/);
  assert.match(uiTsx, /el\.style\.left='0px';el\.style\.top='0px';/);
  assert.match(uiTsx, /el\.dataset\.placement=placement/);
  assert.match(controlsCss, /\.button-tooltip\[data-placement="bottom"\]:popover-open\{opacity:0;transform:translateY\(-3px\)/);

  // 3. Performance optimizations: no SVG feDisplacementMap, no hot ancestor :has() on .app-shell/.workspace-body/.workspace-reading-row, no height transition on overview bars, hidden-tab interval guards, safe containment & real memoization
  assert.doesNotMatch(navTsx, /feDisplacementMap|account-navigation-rim/);
  assert.doesNotMatch(toastCss, /:root:has\(|\.app-shell[^}]*:has\(/);
  assert.match(toastCss, /\.app-shell\[data-showing-meeting="true"\]\[data-has-usage="true"\] \.toast\.feedback-toast/);
  assert.match(toastCss, /\.app-shell\[data-showing-meeting="true"\]\[data-has-playback="true"\] \.toast\.feedback-toast/);
  assert.match(toastCss, /\.app-shell\[data-showing-meeting="true"\]\[data-has-follow-actions="true"\] \.toast\.feedback-toast/);
  assert.doesNotMatch(layoutCss, /\.workspace-reading-row:has\(/);
  assert.match(layoutCss, /\.workspace-reading-row\[data-has-playback="true"\]::after/);
  assert.doesNotMatch(studioCss, /\.workspace-reading-row:has\(|\.workspace-body:has\(|:root:has\(\.app-shell\)/);
  assert.match(studioCss, /\.workspace-reading-row\[data-playback-dock="true"\] \.record-reading/);
  assert.match(studioCss, /\.workspace\.showing-record \.workspace-body\[data-playback-dock="true"\] \.content-follow-actions/);
  assert.match(followTsx, /shell\.dataset\.hasFollowActions\s*=\s*'true'/);
  assert.doesNotMatch(minutesCss, /\.workspace:has\(/);
  assert.match(minutesCss, /\.workspace\[data-minutes-expanded="true"\] \.scroll-top/);
  assert.match(feishuExportTsx, /document\.visibilityState==='hidden'/);
  assert.match(gitTsx, /if\(document\.visibilityState==='visible'\)setClock\(Date\.now\(\)\)/);
  assert.doesNotMatch(homeCss, /transition:\s*height\b/);
  assert.doesNotMatch(studioCss, /\.app-shell\s*>\s*\.workspace\s*\{[^}]*transition:\s*padding-left/);
  assert.doesNotMatch(studioCss, /\.app-shell \.workspace:has\(>\s*\.record-header-host/);
  assert.match(studioCss, /\.app-shell \.workspace-scroll\s*\{\s*contain:\s*style;/);
  assert.match(studioCss, /contain:\s*layout style\b/);
  assert.match(studioCss, /content-visibility:\s*auto\b/);
  assert.match(appTsx, /const MemoAppSidebar = memo\(AppSidebar\)/);
  assert.match(appTsx, /const sidebarVersion = useMemo\(/);
  assert.match(appTsx, /meetingControlsState\(record\)/);
  assert.match(appTsx, /data-showing-meeting=\{showingMeeting\?'true':undefined\}/);
  assert.match(appTsx, /data-has-usage=\{showingMeeting\?'true':undefined\}/);
  assert.match(appTsx, /data-has-playback=\{hasRecordingPlayback\?'true':undefined\}/);
  assert.match(appTsx, /data-playback-dock=\{hasPlaybackDock\?'true':undefined\}/);
  assert.match(appTsx, /data-inline-header=\{inlineHeader\?'true':undefined\}/);
  assert.match(appTsx, /document\.documentElement\.dataset\.studioShell\s*=\s*'true'/);
  assert.match(appTsx, /if \(document\.visibilityState === 'visible'\) void load\(\);/);
  assert.match(appTsx, /if \(document\.visibilityState === 'visible'\) void probe\(\);/);
  assert.match(appTsx, /if \(recording \|\| pending \|\| document\.visibilityState === 'visible'\) void upload\(\);/);
  assert.match(updatesTs, /return useMemo\(/);
  assert.match(tokenTsx, /export const TokenActivity=memo\(/);
  assert.doesNotMatch(tokenTsx, /onPointerMove=/);
});

test('ModuleConnectionCheck hideInlineMessage keeps sr-only live text and emits state changes', async () => {
  const source = await readFile(new URL('../apps/web/src/components/ModuleConnectionCheck.tsx', import.meta.url), 'utf8');
  const code = (await transform(
    source.replace(/^import .*$/gm, '').replace(/^export type .*$/gm, '').replace('export function', 'function') + '\nexports.render=ModuleConnectionCheck;',
    { loader: 'tsx' },
  )).code;
  const slots = [];
  const effects = [];
  let cursor = 0;
  const box = {
    exports: {},
    AbortController,
    messageOf: error => error.message,
    React: { createElement: (type, props, ...children) => ({ type, props, children }) },
    Button() {},
    ArrowsClockwise() {},
    Clock() {},
    WarningCircle() {},
    useState: initial => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef: initial => {
      const i = cursor++;
      return slots[i] ||= { current: initial };
    },
    useEffect: (run, deps) => {
      const i = cursor++;
      if (!slots[i] || deps.some((value, index) => value !== slots[i][index])) effects.push(run);
      slots[i] = deps;
    },
  };
  vm.runInNewContext(code, box);
  const render = props => {
    cursor = 0;
    const tree = box.exports.render(props);
    effects.splice(0).forEach(effect => effect());
    return tree;
  };
  const nodes = value => (value && typeof value === 'object' ? [value, ...(value.children || []).flat(Infinity).flatMap(nodes)] : []);
  const updates = [];
  const onStateChange = next => updates.push(next);
  let props = {
    label: '飞书连接',
    revision: 'v1',
    hideInlineMessage: true,
    onStateChange,
    check: async () => { throw new Error('尚未配置飞书凭据。'); },
  };
  let tree = render(props);
  assert.equal(updates.at(-1).status, 'idle');
  nodes(tree).find(node => node.props?.onClick).props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  tree = render(props);
  assert.deepEqual({ ...updates.at(-1) }, { status: 'error', message: '尚未配置飞书凭据。', passed: false });
  const small = nodes(tree).find(node => node.type === 'small');
  assert.ok(small, 'sr-only live diagnostic text must remain inside role="status"');
  assert.equal(small.props.className, 'sr-only');
  assert.equal(small.children[0], '尚未配置飞书凭据。');
  props = { ...props, blockedReason: '请先保存配置，再刷新连接状态。' };
  render(props);
  assert.deepEqual({ ...updates.at(-1) }, { status: 'stale', message: '请先保存配置，再刷新连接状态。', passed: false });
});

test('UI stability wave: TokenActivity zero-jitter, light recording capsule, account/storage polish, zero-jump checks, Git-parity settings, sticky tabs & scroll boundary', async () => {
  const [
    tokenTsx,
    studioCss,
    layoutCss,
    controlsCss,
    settingsCss,
    agentCss,
    syncCss,
    storageTsx,
    storageCss,
    automationTsx,
    providerTsx,
    feishuConnTsx,
    gitTsx,
    clientUpdatesTsx,
    correctionTsx,
    tokensCss,
  ] = await Promise.all([
    readFile(new URL('../apps/web/src/components/TokenActivity.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/layout.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/controls.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/SettingsPage.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingAgentCenter.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/PrivateSyncSettings.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/AccountStorage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/AccountStorage.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingAutomation.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/ProviderSettings.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/FeishuConnection.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/GitAutomation.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/ClientUpdates.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/CorrectionSuggestions.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/tokens.css', import.meta.url), 'utf8'),
  ]);

  // 1. TokenActivity omits jitter-inducing usageIncomplete meta text
  assert.doesNotMatch(tokenTsx, /token-aside-meta|未记录用量|含未上报请求/);

  // 2. Light theme recording bar uses light Liquid Glass capsule while dark keeps obsidian
  assert.match(studioCss, /:root:not\(\[data-theme=dark\]\)\s+\.app-shell\s+\.record-header-host\s+\.meeting-header:is\(\[data-capture=recording\],\[data-capture=paused\]\)\s*>\s*\.meeting-controls/);
  assert.match(studioCss, /button\[aria-label="暂停或结束会议"\]:not\(:disabled\)/);

  // 3. Personal Center full-width sections, balanced overview bento grid, warning feedback banner, 3-col storage tiles + percent badge
  assert.match(syncCss, /\.account-section\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(syncCss, /\.account-overview-card\.account-overview-security:last-child:nth-child\(odd\)\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
  assert.match(syncCss, /\.sync-settings\s*>\s*\.account-feedback\s*\{[^}]*background:\s*var\(--warn-soft\)/);
  assert.match(storageTsx, /storage-percent/);
  assert.match(storageCss, /\.storage-breakdown\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);

  // 4. Zero-jump connection checks (fixed inline pill/button geometry + permanent 1-line status note)
  assert.match(layoutCss, /\.module-connection-check>\{\.button\}|\.module-connection-check>\.button\{[^}]*min-width:\s*96px/);
  assert.match(layoutCss, /\.module-check-state\{[^}]*min-width:\s*100px/);
  assert.match(layoutCss, /\.module-check-note\{[^}]*min-height:\s*20px/);
  assert.match(providerTsx, /hideInlineMessage onStateChange=/);
  assert.doesNotMatch(feishuConnTsx, /\{checkState&&checkState\.message&&!checkState\.passed&&/);
  assert.doesNotMatch(gitTsx, /className="git-catalog-note"/);
  assert.doesNotMatch(clientUpdatesTsx, /status\.error\s*&&\s*<FeedbackNotice/);

  // 5. Settings page synced to Git 2-column 148px configuration layout across all 4 tabs (including translation)
  assert.match(studioCss, /\.app-shell\s+\.settings-page\s+\.provider-module\s*\{[^}]*grid-template-columns:\s*148px\s+minmax\(0,\s*1fr\)/);
  assert.match(layoutCss, /\.settings-page\s+\.settings-language\s+\.translation-provider-module:not\(\[hidden\]\)\s*\{\s*display:\s*grid;\s*\}/);
  assert.match(settingsCss, /\.settings-page\s+\.provider-module-fields\s+\.checkbox-label/);
  assert.match(providerTsx, /<div className="provider-module-copy"><h3>语音转录<\/h3><\/div>/);

  // 6. Sticky tab menu on Extensions page (keeps .ma-navigation relative) & single-row topbar sync-state with ScrollToTop
  assert.match(agentCss, /\.ma-heading\s*\{[^}]*position:\s*sticky;\s*top:\s*0/);
  assert.match(layoutCss, /\.workspace\s+\.meeting-agent-center>\.ma-heading\{position:sticky;top:0;/);
  assert.match(controlsCss, /\.topbar\s+\.sync-state\s*\{[^}]*display:\s*inline-flex;/);

  // 7. Zero-jump Feishu <-> Git panel switch (keeps visited panels mounted with hidden toggle)
  assert.doesNotMatch(automationTsx, /className="automation-panel"\s+key=\{target\}/);
  assert.match(automationTsx, /hidden=\{target!=='feishu'\}/);
  assert.match(automationTsx, /hidden=\{target!=='git'\}/);

  // 8. Settings scroll boundary keeps breathing room & borderless floating islands
  assert.match(settingsCss, /\.settings-page\s*>\s*\.studio-section-tabs\s*\{[^}]*margin-bottom:\s*14px/);
  assert.match(settingsCss, /\.settings-page:not\(\.account-surface\)\s*>\s*\.settings-pages\s*\{[^}]*border-top:\s*0/);

  // 9. Transcript & CorrectionSuggestions clarity, light pill hairline contrast, and zero-shift scroll containers
  assert.match(tokensCss, /--lg-btn-shadow:[^;]*0 0 0 0\.5px rgba\(18,\s*20,\s*26,\s*0\.085\)/);
  assert.match(correctionTsx, /className="correction-review-icon"/);
  assert.match(correctionTsx, /className="correction-model-check"/);
  assert.match(studioCss, /\.app-shell\s+\.transcript-disclosure\s*\{[^}]*border-top:\s*0/);
  assert.match(studioCss, /\.app-shell\s+\.correction-review\s*\{[^}]*background:\s*var\(--bg-surface-1\)/);
  assert.match(layoutCss, /\.workspace\s+\.workspace-scroll\s*\{[^}]*overflow-y:scroll;scrollbar-gutter:stable/);
  assert.match(layoutCss, /\.settings-pages\s*\{[^}]*overflow-y:scroll;scrollbar-gutter:stable/);
  assert.match(syncCss, /\.account-page\.settings-pages\s*\{[^}]*overflow-y:\s*scroll;\s*scrollbar-gutter:\s*stable/);
  assert.match(studioCss, /\.app-shell\s+\.meeting-agent-center\s*>\s*\.ma-heading\s*>\s*\.ma-navigation\s*\{\s*flex:\s*0\s+0\s+auto;/);

  // 10. Audio & Backup spacing tightened + Personal Center unified sticky header & tonal hero card
  assert.match(settingsCss, /\.settings-page\s+\.device-settings\s+\.playback-source-settings\s*\{[^}]*border-top:\s*1px solid/);
  assert.match(settingsCss, /\.settings-page\s+\.audio-backup-settings\s+\.audio-backup-row\s*\{[^}]*grid-template-columns:\s*88px\s+minmax\(0,\s*1fr\)/);
  assert.match(syncCss, /\.account-desktop\s+\.account-sticky-header\s*\{[^}]*position:\s*sticky;\s*top:\s*0/);
  assert.match(syncCss, /\.account-overview-banner\s*\{[^}]*var\(--bg-surface-1,\s*var\(--panel-2\)\)/);

  // 11. Widened desktop stage & Personal Center widths + macOS overlay traffic-light clearance when collapsed
  assert.match(tokensCss, /--studio-stage-w:\s*1680px;/);
  assert.match(tokensCss, /--studio-account-w:\s*1280px;/);
  assert.match(syncCss, /\.account-page\.settings-pages\s*>\s*div\s*\{[^}]*max-width:\s*var\(--studio-account-w,\s*1160px\)/);
  assert.match(studioCss, /\.app-shell\s+\.settings-page\.account-surface\s*>\s*\.surface-heading\s*\{[^}]*width:\s*min\(100%,\s*var\(--studio-account-w,\s*1280px\)\)/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\s+\.app-shell\s+\.settings-page\s*>\s*\.surface-heading\s*\{[^}]*padding-top:\s*43px/);
  assert.match(layoutCss, /\.workspace-home\[data-view=overview\]\{--overview-width:var\(--studio-stage-w,1680px\)\}/);
});

test('Workspace dropdown transparent scrollbar, full-year single-row TokenActivity, and Proposal C floating glass island hold', async () => {
  const [selectCss, controlsCss, tokenTsx, tokenCss, tokensCss, materialCss, studioCss, appSidebarTsx, treeCss, tablesCss] = await Promise.all([
    readFile(new URL('../apps/web/src/components/Select.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/controls.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/TokenActivity.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/TokenActivity.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/tokens.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio-material.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/AppSidebar.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/minutes-tree.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/summary-tables.css', import.meta.url), 'utf8'),
  ]);

  // a) .select-options::-webkit-scrollbar transparent track + pill thumb & no un-gated scrollbar-width
  assert.match(selectCss, /\.select-options\.select-portal\.select-menu[^{]*\{[^}]*overflow-x:\s*hidden;\s*overflow-y:\s*auto;/);
  assert.match(selectCss, /\.select-options::-webkit-scrollbar\s*\{[^}]*width:\s*5px;\s*height:\s*5px;\s*background:\s*transparent;/);
  assert.match(selectCss, /\.select-options::-webkit-scrollbar-track,\s*\.select-options::-webkit-scrollbar-corner\s*\{[^}]*background:\s*transparent;[^}]*border:\s*0;[^}]*box-shadow:\s*none;/);
  assert.match(selectCss, /\.select-options::-webkit-scrollbar-thumb\s*\{[^}]*border-radius:\s*var\(--r-pill,\s*999px\)/);
  assert.doesNotMatch(selectCss, /scrollbar-width\s*:/);
  assert.match(controlsCss, /:is\([^)]*\.select-options,\s*\.select-menu\)::-webkit-scrollbar\s*\{/);

  // b) TokenActivity removes 22w/365d toggle buttons and locks to full-year single-row data-mode="year"
  assert.doesNotMatch(tokenTsx, /token-activity-range|22 周|365 天|token-activity-aside|setExpanded/);
  assert.match(tokenTsx, /data-range="year"\s+data-mode="year"/);
  assert.match(tokenTsx, /'--token-cols':Math\.max\(53,columns\)/);
  assert.doesNotMatch(tokenCss, /\.token-activity-range|\.token-activity-aside/);

  // c) Proposal C: sage mist canvas, floating 20px borderless glass sidebar + native toggle, merged single top row, concentric inner controls
  assert.match(tokensCss, /--bg-canvas:\s*#edf1ee;[\s\S]*--sidebar-w:\s*244px;\s*--sidebar-bg:\s*#eef2ef;\s*--sidebar-border:\s*transparent;/);
  assert.match(tokensCss, /:root\[data-theme=dark\]:not\(\.recording-capsule-mode\):has\(\.app-shell\)\s*\{[^}]*--sidebar-bg:\s*#171a1c;\s*--sidebar-border:\s*transparent;/);
  assert.match(materialCss, /\.app-shell\s+\.liquid-rail\s*\{[^}]*border:\s*0;\s*box-shadow:\s*var\(--lg-sidebar-shadow\)/);
  assert.match(appSidebarTsx, /className="sidebar-collapse-toggle"/);
  assert.match(studioCss, /\.app-shell\s+:is\(\.workbench-page-identity,\s*\.meeting-project-identity\)\s*>\s*\.brand\s*\{\s*display:\s*none;/);
  assert.match(studioCss, /\.app-shell\s+\.workspace\s*>\s*\.studio-page-topbar\s+\.workbench-page-identity\s*\{\s*display:\s*none;/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\s+\.app-shell\s*>\s*\.macos-sidebar-toggle\s*\{[^}]*top:\s*4px;\s*left:\s*76px;/);
  assert.match(studioCss, /\.app-shell\s+\.workspace\s*>\s*\.studio-page-topbar\s*\{[^}]*min-height:\s*48px;[^}]*border:\s*0;/);
  assert.match(studioCss, /\.app-shell:not\(\.is-sidebar-collapsed\):not\(\.sidebar-collapsed\)\s+\.workspace\s*>\s*\.studio-page-topbar\s*>\s*\.topbar-start\s*\{\s*display:\s*none;/);
  assert.match(studioCss, /\.app-shell:is\(\.is-sidebar-collapsed,\s*\.sidebar-collapsed\)\s+\.workspace\s*>\s*\.studio-page-topbar\s*>\s*\.topbar-start/);
  assert.match(studioCss, /\.meeting-glass-topbar\s*\{[^}]*min-height:\s*52px;/);
  assert.match(studioCss, /\.app-shell\s+\.workspace\s+\.workspace-scroll:not\(\.record-reading\)\s*\{\s*padding-top:\s*52px;\s*padding-inline:\s*24px;/);
  assert.match(studioCss, /\.app-shell:not\(\.is-sidebar-collapsed\):not\(\.sidebar-collapsed\)\s+\.workspace\s+\.workspace-scroll:not\(\.record-reading\)\s*\{\s*margin-top:\s*20px;\s*padding-top:\s*0;\s*padding-inline:\s*24px;/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\s+\.app-shell:not\(\.is-sidebar-collapsed\):not\(\.sidebar-collapsed\)\s+\.workspace\s+\.workspace-scroll:not\(\.record-reading\)\s*\{\s*margin-top:\s*43px;\s*padding-top:\s*0;/);
  assert.match(studioCss, /\.app-shell:not\(\.is-sidebar-collapsed\):not\(\.sidebar-collapsed\)\s+\.workspace-home\[data-view\]\s*>\s*\.studio-page-heading[\s\S]*?position:\s*sticky;\s*top:\s*0;/);
  assert.match(tokensCss, /--studio-reading-w:\s*800px;/);
  assert.match(treeCss, /\.minutes-tree\.is-compact>\.minutes-branch:first-child>h4\{z-index:1;background:transparent\}/);
  assert.match(studioCss, /\.app-shell\s+\.minutes-tree\.is-compact\s+\.branch-node\.branch-summary\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--branch-color\)/);
  assert.match(tablesCss, /\.summary-table\s+th\s*\{[^}]*background:\s*transparent;/);
  const [playerCss, popoverTsxFromTest, notesCss, selectCssFull] = await Promise.all([
    readFile(new URL('../apps/web/src/components/AudioPlayer.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingActionsPopover.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/workbench.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Select.css', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(studioCss, /\.app-shell\s+\.minutes-tree\.is-compact\s+\.branch-node:not\(\.branch-table\):hover\s*\{[^}]*transform:\s*translateX/);
  assert.match(studioCss, /\.app-shell\s+\.minutes-tree\.is-compact\s+\.branch-node\.branch-summary\s*\{[^}]*color-mix\(in srgb,\s*var\(--branch-color\)\s*14%,\s*#ffffff\)/);
  assert.match(playerCss, /\.player-rate\s+\.select\.select-enhanced\s+\.select-trigger\s*\{[^}]*width:\s*78px;\s*min-width:\s*78px;/);
  assert.match(studioCss, /\.meeting-glass-topbar\s+\.meeting-more-actions:popover-open\s*\{[^}]*display:\s*flex;[^}]*height:\s*fit-content;/);
  assert.match(popoverTsxFromTest, /height:\s*'auto'/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\s+\.app-shell\s*>\s*\.workbench-context\.is-open\s*\{\s*top:\s*32px;\s*right:\s*10px;\s*bottom:\s*10px;\s*border-radius:\s*18px;/);
  assert.match(notesCss, /\.app-shell\s+\.notes-workbench\s+\.button\s*\{\s*margin-top:\s*0;/);
  assert.match(selectCssFull, /\.select\.select-enhanced\.is-open\s*>\s*\.select-trigger:focus-visible\s*\{\s*outline:\s*none;/);

  const [voiceTsx, voiceCss, settingsTsx, agentTsx, homeCss] = await Promise.all([
    readFile(new URL('../apps/web/src/components/VoiceprintDialog.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/VoiceprintDialog.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/SettingsPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingAgentCenter.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/WorkspaceHome.css', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(voiceTsx, /授权自动深化|enable-learning/);
  assert.match(voiceCss, /\.voice-person-list\s*>\s*button\.voice-person-row\[aria-pressed="true"\]\s*\{[^}]*inset 3px 0 0 var\(--brand/);
  assert.match(settingsTsx, /<SectionNavigation\s+tabs=\{settingsTabs\}/);
  assert.match(agentTsx, /<SectionNavigation\s+tabs=\{navigation\}/);
  assert.match(homeCss, /\.app-shell\s+\.workspace-home\[data-view="overview"\]\s*>\s*\.directory-charts\s*>\s*section[\s\S]*?padding:\s*20px 22px;/);

  // d) Upgraded desktop alignment, non-overlapping highlights, zoom/wide-viewport resilience, fullscreen toggle/padding, and dock clearance
  assert.doesNotMatch(studioCss, /\.app-shell\s+\.meeting-glass-topbar\s*\{\s*height:\s*52px\b/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\[data-macos-fullscreen="true"\]\s+\.app-shell\s*>\s*\.v10-sidebar/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\[data-macos-fullscreen="true"\]\s+\.app-shell\s*>\s*\.macos-sidebar-toggle\s*\{\s*display:\s*none;/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\[data-macos-fullscreen="true"\]\s+\.app-shell\s+\.workspace:not\(\[data-inline-header="true"\]\)\s+\.workspace-scroll\.record-reading\s*\{\s*padding-top:\s*68px;/);
  assert.match(studioCss, /\.workspace-reading-row\[data-playback-dock="true"\]\s+\.record-reading\s*\{[^}]*padding-bottom:\s*156px;/);
  assert.doesNotMatch(studioCss, /calc\(\(100%\s*-\s*var\(--studio-pad-l,\s*0px\)\s*-\s*var\(--studio-pad-r,\s*0px\)\s*-\s*var\(--studio-stage-w/);
  assert.match(studioCss, /\.app-shell\s+\.minutes-tree\.is-compact\s+:is\(\.branch-point,\s*\.branch-summary\)\s*>\s*p\s*\{[^}]*flex:\s*1 0 100%;/);

  // e) v5.4 spec alignment: zero pure black, empty-slot hiding, single-line dock status, opaque Toast, right-paired Notes toolbar, Dark brand CTA, flat account KPI tiles, and safe randomId
  const [layoutCssV54, toastCssV54, privateSyncCss, randomIdTs, appTsxV54, minutesCssV54, highlightsTsxV54] = await Promise.all([
    readFile(new URL('../apps/web/src/layout.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Toast.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/PrivateSyncSettings.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/random-id.ts', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Minutes.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/MeetingHighlights.tsx', import.meta.url), 'utf8'),
  ]);
  for (const css of [studioCss, tokensCss, materialCss]) {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(stripped, /#000000\b|rgba\(\s*0\s*,\s*0\s*,\s*0\s*,/);
  }
  assert.match(layoutCssV54, /\.workspace\s+\.meeting-highlights-slot:empty\s*\{\s*display:\s*none\s*\}/);
  assert.match(appTsxV54, /className="workspace-reading-row"[^>]*><div className="meeting-highlights-slot" ref=\{setFocusTarget\}\/><div ref=\{scrollRoot\} className=/);
  assert.match(minutesCssV54, /\.meeting-highlights-slot\s*\{[^}]*position:\s*absolute;/);
  assert.match(layoutCssV54, /\.workspace\s+\.meeting-highlights-slot\s*\{[^}]*position:\s*absolute;/);
  assert.match(studioCss, /\.app-shell\s+\.workspace\[data-inline-header="true"\]\s+\.meeting-highlights-slot[\s\S]*?top:\s*12px;/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\s+\.app-shell\s+\.workspace:not\(\[data-inline-header="true"\]\)\s+\.meeting-highlights-slot\s*\{\s*top:\s*96px;/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\[data-macos-fullscreen="true"\]\s+\.app-shell\s+\.workspace:not\(\[data-inline-header="true"\]\)\s+\.meeting-highlights-slot\s*\{\s*top:\s*68px;/);
  assert.match(highlightsTsxV54, /setPointerCapture/);
  assert.match(highlightsTsxV54, /onPointerDown=\{onHeaderPointerDown\}/);
  assert.match(highlightsTsxV54, /onPointerMove=\{onHeaderPointerMove\}/);
  assert.match(highlightsTsxV54, /onLostPointerCapture=\{finishDrag\}/);
  assert.match(highlightsTsxV54, /onDoubleClick=\{onHeaderDoubleClick\}/);
  assert.match(highlightsTsxV54, /\.record-header-host \.meeting-controls/);
  assert.match(highlightsTsxV54, /event\.altKey/);
  assert.match(highlightsTsxV54, /data-floating="true"/);
  assert.match(highlightsTsxV54, /data-draggable="true"/);
  const pointerMoveBody = highlightsTsxV54.slice(
    highlightsTsxV54.indexOf('const onHeaderPointerMove'),
    highlightsTsxV54.indexOf('const finishDrag'),
  );
  assert.doesNotMatch(pointerMoveBody, /getBoundingClientRect/);
  assert.match(playerCss, /\.player-wave-status\s*\{[^}]*white-space:\s*nowrap;[^}]*text-overflow:\s*ellipsis;/);
  assert.match(toastCssV54, /\.toast\.feedback-toast\s*\{[^}]*color-mix\(in srgb,\s*var\(--bg-elev,\s*var\(--glass-strong\)\)\s*93%,\s*transparent\)/);
  assert.match(toastCssV54, /\.toast\.feedback-toast\.is-warning\s*\{[^}]*color-mix\(in srgb,\s*var\(--bg-elev,\s*var\(--bg\)\)\s*94%,\s*transparent\)/);
  assert.match(notesCss, /\.app-shell\s+\.notes-workbench\s+\.notes-toolbar\s+\.notes-mode\s*\{\s*margin-left:\s*auto;/);
  assert.match(notesCss, /\.app-shell\s+\.notes-workbench\s+\.notes-toolbar\s+\.notes-save\s*\{\s*margin-left:\s*0;/);
  assert.match(studioCss, /\.record-header-host\s+\.meeting-header:is\(\[data-capture=recording\],\[data-capture=paused\]\)\s*>\s*\.meeting-controls\s+\.button\.primary\s*\{\s*background:\s*var\(--brand\);/);
  assert.match(studioCss, /--studio-reading-w:\s*1080px;/);
  assert.match(studioCss, /--studio-reading-w:\s*1220px;/);
  assert.match(studioCss, /\.app-shell\s+\.workspace\s*>\s*\.record-header-host\s+\.meeting-header\s*>\s*\.meeting-glass-topbar\s*\{[^}]*max-width:\s*calc\(var\(--studio-reading-w,\s*800px\)\s*\+\s*260px\);/);
  assert.match(toastCssV54, /\.app-shell\[data-showing-meeting="true"\]\[data-has-playback="true"\]\s+\.toast\.feedback-toast\s*\{\s*bottom:\s*calc\(124px\s*\+/);
  assert.match(privateSyncCss, /\.account-panel\.is-plain\s*\{\s*padding:\s*0;/);
  assert.match(randomIdTs, /export function randomId\(/);
});
