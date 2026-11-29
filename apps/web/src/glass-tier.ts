export type GlassTier = 'full' | 'blur' | 'opaque';

export interface GlassTierEnvironment {
  userAgent?: string;
  desktop?: boolean;
  reducedTransparency?: boolean;
  highContrast?: boolean;
  hardwareConcurrency?: number;
}

export function detectGlassTier({
  userAgent = '',
  desktop = false,
  reducedTransparency = false,
  highContrast = false,
  hardwareConcurrency,
}: GlassTierEnvironment): GlassTier {
  if (reducedTransparency || highContrast) return 'opaque';
  if (typeof hardwareConcurrency === 'number' && hardwareConcurrency > 0 && hardwareConcurrency <= 2) return 'opaque';
  if (/\b(?:LingJi-Android|Android)\b/i.test(userAgent)) return 'opaque';
  if (desktop && /\bLinux\b/i.test(userAgent)) return 'opaque';
  if (/\bWindows\b/i.test(userAgent)) return 'blur';
  if (/\b(?:LingJi-iOS|Macintosh|iPhone|iPad)\b/i.test(userAgent)) return 'full';
  if (/\bLinux\b/i.test(userAgent) && !/\b(?:Chrome|Chromium|Edg|Firefox)\b/i.test(userAgent)) return 'opaque';
  return 'blur';
}

export function initializeGlassTier(desktop = false) {
  const reduced = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-transparency: reduce)') : null;
  const contrast = typeof matchMedia === 'function' ? matchMedia('(prefers-contrast: more)') : null;
  const forced = typeof matchMedia === 'function' ? matchMedia('(forced-colors: active)') : null;
  const apply = () => {
    const tier = detectGlassTier({
      userAgent: typeof navigator === 'object' ? navigator.userAgent : '',
      desktop,
      reducedTransparency: reduced?.matches ?? false,
      highContrast: Boolean(contrast?.matches || forced?.matches),
      hardwareConcurrency: typeof navigator === 'object' ? navigator.hardwareConcurrency : undefined,
    });
    if (document.documentElement.dataset.glassTier !== tier) {
      document.documentElement.dataset.glassTier = tier;
      document.dispatchEvent(new CustomEvent('lingji:glass-tier', { detail: tier }));
    }
    return tier;
  };
  apply();
  reduced?.addEventListener('change', apply);
  contrast?.addEventListener('change', apply);
  forced?.addEventListener('change', apply);
  return () => {
    reduced?.removeEventListener('change', apply);
    contrast?.removeEventListener('change', apply);
    forced?.removeEventListener('change', apply);
  };
}
