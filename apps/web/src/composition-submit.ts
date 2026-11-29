// A WebView can dispatch the implicit form submit in the same turn as IME confirmation.
export function guardCompositionSubmit(root: Document) {
  let composing: HTMLFormElement | null = null;
  let closing: ReturnType<typeof setTimeout> | undefined;
  const formOf = (event: Event) => event.target instanceof Element ? event.target.closest('form') : null;
  root.addEventListener('compositionstart', event => {
    clearTimeout(closing);
    composing = formOf(event);
  }, true);
  root.addEventListener('compositionend', () => {
    closing = setTimeout(() => { composing = null; }, 0);
  }, true);
  root.addEventListener('submit', event => {
    if (composing && event.target === composing) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}
