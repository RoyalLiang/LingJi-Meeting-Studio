// A WebView can dispatch the implicit form submit in the same turn as IME confirmation.
export function guardCompositionSubmit(root: Document) {
  let input: EventTarget | null = null;
  let composing: HTMLFormElement | null = null;
  let closing: ReturnType<typeof setTimeout> | undefined;
  const formOf = (event: Event) => event.target instanceof Element ? event.target.closest('form') : null;
  root.addEventListener('compositionstart', event => {
    clearTimeout(closing);
    input = event.target;
    composing = formOf(event);
  }, true);
  root.addEventListener('compositionend', () => {
    closing = setTimeout(() => { input = null; composing = null; }, 0);
  }, true);
  root.addEventListener('keydown', event => {
    if ((event.isComposing || event.keyCode === 229 || (input && event.target === input)) &&
        (event.key === 'Enter' || event.key === 'Escape' || event.ctrlKey || event.metaKey)) {
      // Keep the platform editor's default action. Application shortcuts must wait for the committed text.
      event.stopPropagation();
    }
  }, true);
  root.addEventListener('submit', event => {
    if (composing && event.target === composing) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}
