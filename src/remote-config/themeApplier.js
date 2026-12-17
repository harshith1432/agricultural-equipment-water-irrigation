/**
 * Remote config - applies supported appearance settings live.
 *
 * Built-in themes are the CSS the app already ships (body.theme-*). On top
 * of that, a validated palette / button / card / typography override is
 * written into one <style> element. Every value is checked against a strict
 * whitelist or pattern first, so config text can never inject CSS.
 */
const STYLE_ID = 'remote-config-theme';
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const BRAND = '#0E5431';
const FONT_STACKS = {
  system: '',
  inter: "'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  serif: "Georgia, 'Times New Roman', serif",
  mono: "ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace"
};

/** Theme the app should use given the user's saved choice and the config. */
export function resolveEffectiveTheme(theme, userChoice) {
  if (theme?.forceTheme) return theme.forceTheme;
  const allowed = Array.isArray(theme?.allowedThemes) && theme.allowedThemes.length ? theme.allowedThemes : null;
  if (userChoice && (!allowed || allowed.includes(userChoice))) return userChoice;
  return theme?.defaultTheme || userChoice || 'creamy-agri';
}

export function buildThemeCss(theme = {}) {
  const rules = [];
  const primary = HEX_RE.test(theme.palette?.primary || '') ? theme.palette.primary : '';
  const accent = HEX_RE.test(theme.palette?.accent || '') ? theme.palette.accent : '';
  if (primary) {
    // The app's brand green is written as Tailwind arbitrary classes, so
    // retarget exactly those class tokens.
    rules.push(`:root{--rc-primary:${primary};}`);
    rules.push(`[class~="bg-[${BRAND}]"]{background-color:var(--rc-primary)!important;}`);
    rules.push(`[class~="text-[${BRAND}]"]{color:var(--rc-primary)!important;}`);
    rules.push(`[class~="border-[${BRAND}]"]{border-color:var(--rc-primary)!important;}`);
    rules.push(`[class~="from-[${BRAND}]"]{--tw-gradient-from:var(--rc-primary) var(--tw-gradient-from-position)!important;--tw-gradient-stops:var(--tw-gradient-from),var(--tw-gradient-to)!important;}`);
  }
  if (accent) {
    rules.push(`:root{--rc-accent:${accent};}`);
    rules.push('.native-mobile-app .bg-emerald-600,.native-mobile-app .bg-emerald-500{background-color:var(--rc-accent)!important;}');
    rules.push('.native-mobile-app .text-emerald-600,.native-mobile-app .text-emerald-700{color:var(--rc-accent)!important;}');
  }
  if (theme.buttonStyle === 'pill') {
    rules.push('.native-mobile-app button[class*="rounded"]{border-radius:9999px!important;}');
  } else if (theme.buttonStyle === 'square') {
    rules.push('.native-mobile-app button[class*="rounded"]{border-radius:6px!important;}');
  }
  if (theme.cardStyle === 'flat') {
    rules.push('.native-mobile-app main [class*="rounded-3xl"],.native-mobile-app main [class*="rounded-[28px]"]{box-shadow:none!important;}');
  } else if (theme.cardStyle === 'outlined') {
    rules.push('.native-mobile-app main [class*="rounded-3xl"]{box-shadow:none!important;border:1px solid rgba(15,23,42,0.18)!important;}');
  }
  const stack = FONT_STACKS[theme.fontFamily] || '';
  if (stack) rules.push(`.native-mobile-app{font-family:${stack}!important;}`);
  const scale = Number(theme.fontScale);
  if (Number.isFinite(scale) && scale !== 1 && scale >= 0.85 && scale <= 1.3) {
    rules.push(`html{font-size:${Math.round(scale * 1000) / 10}%;}`);
  }
  return rules.join('\n');
}

export function applyThemeOverrides(theme) {
  if (typeof document === 'undefined' || !document.head) return;
  let style = document.getElementById(STYLE_ID);
  const css = buildThemeCss(theme);
  if (!css) {
    if (style) style.remove();
    return;
  }
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = css;
}
