(() => {
  const q = selector => document.querySelector(selector);
  const assert = (condition, name, value) => {
    if (!condition) throw new Error(name + ' ' + JSON.stringify(value));
  };
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const framePair = async () => { await frame(); await frame(); };
  const until = async (predicate, name) => {
    const deadline = performance.now() + 10000;
    while (performance.now() < deadline) {
      const value = predicate();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 35));
    }
    throw new Error('Timed out: ' + name);
  };
  const box = selector => {
    const {x, y, width, height, right, bottom} = q(selector).getBoundingClientRect();
    return {x, y, width, height, right, bottom};
  };
  const visible = selector => {
    const node = q(selector);
    return Boolean(node?.getClientRects().length && getComputedStyle(node).visibility === 'visible');
  };
  const click = async selector => (await until(() => visible(selector) && q(selector), selector)).click();
  const materials = () => {
    const css = getComputedStyle(q('.v10-sidebar'));
    return {filter: css.backdropFilter, gradient: css.backgroundImage, shadow: css.boxShadow};
  };
  const geometry = () => ({
    viewport: {width: innerWidth, height: innerHeight, ratio: devicePixelRatio},
    sidebar: box('.v10-sidebar'),
    stage: box('.workspace'),
    inspector: visible('#workbench-context') ? box('#workbench-context') : null,
    header: box('.meeting-glass-topbar'),
    nav: box('.meeting-navigation'),
    actions: box('.meeting-glass-actions'),
    playing: visible('.meeting-playback-dock .recording-playback') ? box('.meeting-playback-dock') : null,
    inert: q('.workspace').inert,
  });
  const checkWide = async (expectedWidth) => {
    await until(() => innerWidth === expectedWidth, 'native window width');
    await until(() => getComputedStyle(q('#workbench-context')).opacity === '1', 'end of opening animation');
    const view = geometry(), {sidebar, inspector, header, nav, actions, playing, inert} = view;
    if (window.__TAURI_INTERNALS__) {
      assert(document.documentElement.dataset.macosOverlay === 'true' && sidebar.y === 32, 'native titlebar and traffic-light clearance', view);
    }
    assert(sidebar.width === 244 && inspector?.width === 332 && !inert, 'rail sizing', view);
    assert(Math.abs(sidebar.y - inspector.y) < 1 && Math.abs(sidebar.bottom - inspector.bottom) < 1, 'vertical symmetry', view);
    assert(header.x >= sidebar.right + 16 && header.right <= inspector.x - 16, 'meeting toolbar clears both rails', view);
    const readingTop = box('.meeting-document-heading').y;
    assert(header.width > 0 && nav.right <= actions.x + 1 && actions.right <= header.right + 1 &&
      Math.max(nav.bottom, actions.bottom) < readingTop, 'toolbar clears the first line of the meeting', {...view, readingTop});
    if (playing) assert(playing.x >= sidebar.right && playing.right <= inspector.x, 'playback remains in stage', view);
    return view;
  };
  const frameStates = (selectors) => selectors.map(selector => {
    const node = q(selector), css = getComputedStyle(node);
    return {box: box(selector), filter: css.backdropFilter, opacity: css.opacity, visibility: css.visibility};
  });
  window.studioSmoke = {
    async start() {
      await until(() => visible('.studio-overview-chart'), 'project overview');
      const wasDark = document.documentElement.dataset.theme === 'dark';
      if (wasDark) await click('button[aria-label="切换浅色"]');
      await framePair();
      const glass = materials();
      assert(glass.filter === 'none' && glass.gradient.includes('linear-gradient') && glass.shadow !== 'none', 'fixed rail retains its material without a second backdrop', glass);
      return {userAgent: navigator.userAgent, standalone: !window.__TAURI_INTERNALS__, glass, width: innerWidth};
    },
    async meeting() {
      await click('.record-row:first-child');
      await until(() => visible('.minutes-tree') && visible('.recording-playback'), 'tree and waveform');
      assert(document.querySelectorAll('.minutes-branch').length >= 3, 'tree topics');
      const spine = getComputedStyle(q('.minutes-tree.is-compact > .minutes-branch:not(:last-child)'), '::before');
      assert(spine.content !== 'none' && parseFloat(spine.width) >= 2 &&
        spine.backgroundColor !== 'transparent' && spine.backgroundColor !== 'rgba(0, 0, 0, 0)', 'connected topic spine', spine.backgroundColor);
      return geometry();
    },
    async open() {
      await click('[aria-label="本场会议速览"]');
      await until(() => visible('#workbench-context'), 'inline meeting inspector');
      return await checkWide(1440);
    },
    checkWide,
    async drawer(width) {
      await until(() => innerWidth === width && q('.workspace').inert && q('#workbench-context').getAttribute('aria-modal') === 'true', 'modal drawer');
      const view = geometry();
      assert(view.inspector.width === 332 && getComputedStyle(q('#workbench-context')).position === 'fixed', 'drawer is fixed', view);
      assert(width === 1239 ? view.stage.right > view.inspector.x : true, 'drawer overlays stage', view);
      return view;
    },
    async close() {
      await click('#workbench-context .context-close');
      await until(() => !visible('#workbench-context') && !q('.workspace').inert, 'drawer closes and focus restored');
      return geometry();
    },
    async darkTranslation() {
      await click('button[aria-label="切换深色"]');
      await click('button[aria-label="更多操作"]');
      await until(() => visible('.meeting-more-actions:popover-open'), 'more menu');
      assert(getComputedStyle(q('.meeting-more-actions')).backdropFilter.includes('blur'), 'glass popover');
      await click('.meeting-more-actions [aria-label="实时翻译"]');
      await until(() => visible('#workbench-context[data-mode="translation"] .translation-panel'), 'translation inspector');
      return await checkWide(1440);
    },
    async opaque() {
      document.documentElement.setAttribute('data-studio-opaque', '');
      await framePair();
      const glass = materials();
      assert(glass.filter === 'none' && glass.gradient === 'none', 'opaque accessibility preference', glass);
      document.documentElement.removeAttribute('data-studio-opaque');
      return glass;
    },
    async settings() {
      await click('.rail-top-actions [aria-label="设置与诊断"]');
      await until(() => visible('.settings-page button[aria-label="转录方式"]:not(:disabled)'), 'models settings');
      assert(!visible('#workbench-context') && !visible('.studio-page-topbar [aria-label="项目速览"]'), 'settings has room to scroll');
      await click('.settings-page button[aria-label="转录方式"]');
      await until(() => visible('.select-menu:popover-open'), 'provider menu');
      const menu = q('.select-menu:popover-open'), rect = menu.getBoundingClientRect(), css = getComputedStyle(menu);
      assert(css.backdropFilter.includes('blur') && css.backgroundImage.includes('linear-gradient'), 'native provider glass', css.backdropFilter);
      assert(rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight, 'provider menu viewport', rect.toJSON());
      return {filter: css.backdropFilter, gradient: css.backgroundImage};
    },
    async scroll(scroller, fixed) {
      const moving = await until(() => visible(scroller) && q(scroller), scroller);
      const max = moving.scrollHeight - moving.clientHeight;
      assert(max >= 140, 'fixture has meaningful scrollability', max);
      const baseline = JSON.stringify(frameStates(fixed));
      const start = performance.now();
      let samples = 0, travel = 0, last = moving.scrollTop;
      for (let i = 0; i < 60; i++) {
        await frame();
        const next = i < 30 ? (i + 1) / 30 : (59 - i) / 30;
        moving.scrollTop = Math.round(max * next);
        travel += Math.abs(last - moving.scrollTop);
        last = moving.scrollTop;
        assert(JSON.stringify(frameStates(fixed)) === baseline, 'fixed elements changed during WebKit frame ' + i, frameStates(fixed));
        samples++;
      }
      assert(travel >= 270, 'measured scroll travel', travel);
      return {samples, travel, elapsedMs: Math.round(performance.now() - start)};
    },
    async step(scroller, fraction) {
      const moving = q(scroller), max = moving.scrollHeight - moving.clientHeight;
      moving.scrollTop = Math.round(max * fraction);
      await framePair();
      return moving.scrollTop;
    },
    async noNativeSelect() { return document.querySelectorAll('select').length === 0; },
  };
})()

;(async () => {
  if (window.__studioProbeStarted) return;
  window.__studioProbeStarted = true;
  const bridge = window.__TAURI_INTERNALS__.invoke;
  const check = window.studioSmoke;
  const native = payload => bridge('client_probe', {result: payload});
  const width = size => native({studioSize: size});
  const receipt = {platform: 'macOS', nativeShell: 'Tauri / WKWebView'};
  try {
    receipt.window = await width(1440);
    receipt.light = await check.start();
    if (receipt.light.standalone || !receipt.window.visible || !receipt.light.userAgent.includes('AppleWebKit')) {
      throw new Error('Expected the visible Tauri window and real macOS WebKit');
    }
    receipt.overview = await check.scroll('.workspace-scroll', ['.v10-sidebar','.studio-page-topbar']);
    const closed = await check.meeting();
    receipt.wide = await check.open();
    if (Math.abs(closed.header.width - receipt.wide.header.width - 346) >= 1) throw new Error('Expected toolbar to move inward by 346 px');
    receipt.meeting = await check.scroll('.record-reading',['.v10-sidebar','.meeting-glass-topbar','.meeting-playback-dock','#workbench-context']);
    await width(1240);
    receipt.boundaryWide = await check.checkWide(1240);
    await width(1239);
    receipt.boundaryDrawer = await check.drawer(1239);
    await width(1024);
    receipt.drawer = await check.drawer(1024);
    await check.close();
    await width(1440);
    receipt.translationDark = await check.darkTranslation();
    receipt.opaque = await check.opaque();
    receipt.provider = await check.settings();
    receipt.settings = await check.scroll('.settings-route:not([hidden]) .settings-pages',['.v10-sidebar','.settings-page > .surface-heading','.settings-page .studio-section-tabs']);
    receipt.noNativeSelect = await check.noNativeSelect();
    if (!receipt.noNativeSelect) throw new Error('Native HTML select found');
    await native({...receipt, status: 'passed'});
  } catch (error) {
    await native({...receipt, status: 'failed', error: String(error), stack: error?.stack});
  }
})();
