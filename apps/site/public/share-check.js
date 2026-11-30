const widget = document.querySelector('#verification');
const message = document.querySelector('[role=status]');
const retry = () => {
  message.textContent = '验证暂未完成，请重试。';
  document.querySelector('button').hidden = false;
};
document.querySelector('button').onclick = () => location.reload();
window.addEventListener('error', event => {
  if (event.target instanceof HTMLScriptElement && event.target.src.startsWith('https://challenges.cloudflare.com/')) retry();
}, true);
window.showShareCheck = () => {
  const id = location.pathname.split('/').pop();
  window.turnstile.render(widget, {
    sitekey: widget.dataset.sitekey, action: 'encrypted_share', cData: id,
    'error-callback': retry,
    callback: async token => {
      try {
        const response = await fetch(location.pathname, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
        });
        if (!response.ok) return retry();
        widget.hidden = true;
        document.querySelector('button').hidden = true;
        message.textContent = '验证完成。请返回聆记，重试刚才的分享操作。';
      } catch { retry(); }
    },
  });
};
