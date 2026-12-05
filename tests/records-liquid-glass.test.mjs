import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const [mainRs, studioCss, layoutCss, toastCss] = await Promise.all([
    readFile(new URL('../apps/desktop/src-tauri/src/main.rs', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/studio.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/layout.css', import.meta.url), 'utf8'),
    readFile(new URL('../apps/web/src/components/Toast.css', import.meta.url), 'utf8'),
  ]);

  assert.match(mainRs, /CapabilityBuilder::new\("local-capture"\)\.window\("main"\)[\s\S]*core:window:allow-start-dragging[\s\S]*core:window:allow-internal-toggle-maximize/);
  assert.match(studioCss, /html\[data-macos-overlay="true"\]\s+\.app-shell\s*>\s*\.v10-sidebar\s*\{\s*top:\s*38px/);
  assert.match(studioCss, /\.macos-traffic-rail/);
  assert.doesNotMatch(layoutCss, /\.rail-brand\s+\.brand\s+b\s*\{\s*display:\s*none\s*\}/);
  assert.match(layoutCss, /\.workspace\s+\.meeting-highlights-slot\s*\{[^}]*inset:\s*72px\s+20px\s+auto\s+auto/);
  assert.match(toastCss, /bottom:\s*calc\(116px\s*\+/);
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
  assert.match(appTsx, /pendingQuickCleanup\.current\s*=\s*true/);
  assert.match(contextTsx, /lingji:action-reviewed/);
  assert.match(highlightsTsx, /<Button type="button" variant="ghost"/);
});
