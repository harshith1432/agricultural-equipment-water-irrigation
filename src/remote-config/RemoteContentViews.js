/**
 * Remote config - views for server-provided content.
 *
 * Announcements, custom home cards, server-defined pages and the update
 * prompts are built with createElement + textContent only, so remote text
 * is never parsed as HTML. Icons come from the app's bundled icon set.
 */
import { icon } from '../utils/icons.js';
import { t } from '../utils/i18n.js';

const DISMISSED_KEY = 'agrispectra_rc_dismissed';
const POPUPS_SEEN_KEY = 'agrispectra_rc_popups_seen';
const UPDATE_SNOOZE_KEY = 'agrispectra_rc_update_snoozed';

const TONE_CLASSES = {
  info: 'bg-sky-50 dark:bg-sky-950/50 border-sky-200 dark:border-sky-800 text-sky-900 dark:text-sky-100',
  success: 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-100',
  warning: 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-100',
  critical: 'bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-100'
};

function readSet(key) {
  try {
    const raw = localStorage.getItem(key);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set();
  }
}

function addToSet(key, value) {
  try {
    const set = readSet(key);
    set.add(value);
    localStorage.setItem(key, JSON.stringify([...set].slice(-200)));
  } catch {}
}

function node(tag, className = '', text = null) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== null && text !== undefined && text !== '') el.textContent = String(text);
  return el;
}

function iconNode(name, className = 'w-5 h-5') {
  const span = node('span', 'inline-flex items-center justify-center shrink-0');
  span.setAttribute('aria-hidden', 'true');
  // Bundled SVG markup from utils/icons.js; `name` is validated to letters only.
  span.innerHTML = icon(/^[a-zA-Z]{1,32}$/.test(name || '') ? name : 'bell', className);
  return span;
}

/** Perform a CTA: a bottom-nav tab, a server page, or an external https link. */
export function runCta(target, { onNavigate } = {}) {
  if (!target) return;
  if (target.type === 'tab' && onNavigate) onNavigate(target.value);
  else if (target.type === 'page' && onNavigate) onNavigate(`page:${target.value}`);
  else if (target.type === 'url' && /^https:\/\//.test(target.value) && typeof window !== 'undefined' && window.open) {
    window.open(target.value, '_blank', 'noopener,noreferrer');
  }
}

function ctaButton(label, target, opts, className = '') {
  if (!label || !target) return null;
  const btn = node('button', className || 'mt-2 inline-flex items-center gap-1.5 min-h-[40px] px-4 py-2 rounded-full bg-[#0E5431] text-white text-xs font-bold active:scale-95 transition cursor-pointer', label);
  btn.type = 'button';
  btn.addEventListener('click', () => runCta(target, opts));
  return btn;
}

function imageNode(url, alt, className) {
  if (!url) return null;
  const img = node('img', className);
  img.setAttribute('src', url);
  img.setAttribute('alt', alt || '');
  img.setAttribute('loading', 'lazy');
  img.setAttribute('referrerpolicy', 'no-referrer');
  // Offline or broken image: drop it rather than show a broken icon.
  img.addEventListener('error', () => img.remove());
  return img;
}

export function createAnnouncementBanner(ann, opts = {}) {
  const wrap = node('section', `remote-announcement relative w-full rounded-3xl border p-4 shadow-sm ${TONE_CLASSES[ann.tone] || TONE_CLASSES.info}`);
  wrap.setAttribute('data-announcement-id', ann.id);
  wrap.setAttribute('role', ann.tone === 'critical' ? 'alert' : 'status');
  const img = imageNode(ann.imageUrl, '', 'w-full max-h-40 object-cover rounded-2xl mb-3');
  if (img) wrap.appendChild(img);
  const row = node('div', 'flex items-start gap-3');
  row.appendChild(iconNode(ann.icon, 'w-5 h-5 mt-0.5'));
  const textCol = node('div', 'min-w-0 flex-1');
  textCol.appendChild(node('h3', 'text-sm font-extrabold leading-snug', ann.title));
  if (ann.body) textCol.appendChild(node('p', 'text-xs font-semibold mt-1 leading-relaxed opacity-90', ann.body));
  const cta = ctaButton(ann.ctaLabel, ann.ctaTarget, opts);
  if (cta) textCol.appendChild(cta);
  row.appendChild(textCol);
  if (ann.dismissible) {
    const close = node('button', 'w-8 h-8 -mr-1 -mt-1 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer');
    close.type = 'button';
    close.setAttribute('aria-label', t('dismiss', 'Dismiss'));
    close.appendChild(iconNode('x', 'w-4 h-4'));
    close.addEventListener('click', () => {
      addToSet(DISMISSED_KEY, ann.id);
      wrap.remove();
      if (typeof opts.onDismiss === 'function') opts.onDismiss(ann.id);
    });
    row.appendChild(close);
  }
  wrap.appendChild(row);
  return wrap;
}

/** Banners for one placement that the user has not dismissed. */
export function createAnnouncementList(announcements, opts = {}) {
  const dismissed = readSet(DISMISSED_KEY);
  const visible = (announcements || []).filter(a => !a.dismissible || !dismissed.has(a.id));
  if (!visible.length) return null;
  const list = node('div', 'remote-announcements space-y-3');
  for (const ann of visible.slice(0, 5)) list.appendChild(createAnnouncementBanner(ann, opts));
  return list;
}

export function createCustomCard(comp, opts = {}) {
  const card = node('section', `remote-custom-card w-full rounded-3xl border p-4 shadow-sm ${TONE_CLASSES[comp.tone] || 'bg-white dark:bg-slate-900 border-emerald-900/10 dark:border-slate-800'}`);
  card.setAttribute('data-component-id', comp.id);
  const img = imageNode(comp.imageUrl, comp.title, 'w-full max-h-44 object-cover rounded-2xl mb-3');
  if (img) card.appendChild(img);
  card.appendChild(node('h2', 'text-base font-extrabold leading-snug', comp.title));
  if (comp.body) card.appendChild(node('p', 'text-sm font-medium mt-1 leading-relaxed opacity-90', comp.body));
  const cta = ctaButton(comp.ctaLabel, comp.ctaTarget, opts);
  if (cta) card.appendChild(cta);
  return card;
}

/** A page assembled from supported blocks (heading, text, image, callout, button, divider, list). */
export function createDynamicPage(page, opts = {}) {
  const container = node('div', 'remote-dynamic-page w-full space-y-4 pb-32 text-slate-900 dark:text-slate-100');
  container.setAttribute('data-page-id', page?.id || '');
  if (!page) {
    container.appendChild(node('p', 'text-sm text-slate-600 dark:text-slate-300 p-6 text-center', t('rc_page_unavailable', 'This page is not available right now.')));
    return container;
  }
  container.appendChild(node('h1', 'text-xl font-black tracking-tight px-1', page.title));
  for (const block of page.blocks || []) {
    let el = null;
    switch (block.type) {
      case 'heading':
        el = node('h2', 'text-base font-extrabold px-1 pt-2', block.text);
        break;
      case 'text':
        el = node('p', 'text-sm leading-relaxed px-1 whitespace-pre-line', block.text);
        break;
      case 'image':
        el = imageNode(block.url, block.alt, 'w-full rounded-3xl object-cover max-h-72');
        break;
      case 'callout':
        el = node('div', `rounded-2xl border p-4 ${TONE_CLASSES[block.tone] || TONE_CLASSES.info}`);
        if (block.title) el.appendChild(node('div', 'text-sm font-extrabold', block.title));
        el.appendChild(node('p', 'text-xs font-semibold mt-1 leading-relaxed', block.text));
        break;
      case 'button':
        el = ctaButton(block.label, block.target, opts, 'w-full min-h-[48px] px-4 py-3 rounded-2xl bg-[#0E5431] text-white text-sm font-bold active:scale-95 transition cursor-pointer');
        break;
      case 'list': {
        el = node('ul', 'list-disc pl-6 space-y-1 text-sm');
        for (const item of block.items || []) el.appendChild(node('li', '', item));
        break;
      }
      case 'divider':
        el = node('hr', 'border-slate-200 dark:border-slate-800');
        break;
      default:
        break;
    }
    if (el) container.appendChild(el);
  }
  return container;
}

/**
 * Show popup announcements one at a time. "once" popups are remembered per
 * device; "every_launch" popups show once per app session.
 */
const shownThisSession = new Set();
export function showPopupAnnouncements(announcements, opts = {}) {
  if (typeof document === 'undefined' || !document.body) return;
  const seen = readSet(POPUPS_SEEN_KEY);
  const queue = (announcements || []).filter(a =>
    !shownThisSession.has(a.id) && (a.frequency === 'every_launch' || !seen.has(a.id))
  );
  if (!queue.length || document.getElementById('remote-popup-overlay')) return;
  const ann = queue[0];
  shownThisSession.add(ann.id);
  if (ann.frequency !== 'every_launch') addToSet(POPUPS_SEEN_KEY, ann.id);

  const overlay = node('div', 'fixed inset-0 z-[120] flex items-end sm:items-center justify-center bg-black/50 p-4');
  overlay.id = 'remote-popup-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  const sheet = node('div', 'w-full max-w-md bg-white dark:bg-slate-900 rounded-3xl p-5 shadow-2xl space-y-3');
  const img = imageNode(ann.imageUrl, '', 'w-full max-h-48 object-cover rounded-2xl');
  if (img) sheet.appendChild(img);
  const head = node('div', 'flex items-center gap-2');
  head.appendChild(iconNode(ann.icon, 'w-5 h-5 text-[#0E5431]'));
  head.appendChild(node('h2', 'text-lg font-black text-slate-900 dark:text-white', ann.title));
  sheet.appendChild(head);
  if (ann.body) sheet.appendChild(node('p', 'text-sm text-slate-700 dark:text-slate-200 leading-relaxed', ann.body));
  const actions = node('div', 'flex gap-2 pt-1');
  const close = () => {
    overlay.remove();
    // Next queued popup, if any.
    showPopupAnnouncements(announcements, opts);
  };
  if (ann.ctaLabel && ann.ctaTarget) {
    const go = node('button', 'flex-1 min-h-[46px] rounded-2xl bg-[#0E5431] text-white text-sm font-bold cursor-pointer', ann.ctaLabel);
    go.type = 'button';
    go.addEventListener('click', () => {
      close();
      runCta(ann.ctaTarget, opts);
    });
    actions.appendChild(go);
  }
  const ok = node('button', 'flex-1 min-h-[46px] rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 text-sm font-bold cursor-pointer', t('rc_popup_close', 'OK'));
  ok.type = 'button';
  ok.addEventListener('click', close);
  actions.appendChild(ok);
  sheet.appendChild(actions);
  overlay.appendChild(sheet);
  document.body.appendChild(overlay);
}

/**
 * Update prompts. A required update blocks the app (only when the admin set
 * a minimum supported version above this build). An optional one is a
 * dismissible banner, snoozed for 3 days once closed.
 */
export function createUpdatePrompt(req) {
  if (!req) return null;
  const openStore = () => {
    if (req.url && typeof window !== 'undefined' && window.open) window.open(req.url, '_blank', 'noopener,noreferrer');
  };
  if (req.required) {
    const overlay = node('div', 'remote-update-gate fixed inset-0 z-[150] flex items-center justify-center bg-[#07190F]/95 p-6 text-center');
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    const box = node('div', 'max-w-sm w-full space-y-4 text-white');
    box.appendChild(iconNode('download', 'w-12 h-12 mx-auto text-emerald-300'));
    box.appendChild(node('h1', 'text-2xl font-black', t('rc_update_required_title', 'Update required')));
    box.appendChild(node('p', 'text-sm text-emerald-100 leading-relaxed', req.message || t('rc_update_required_body', 'This version of the app is no longer supported. Please install the latest version to continue.')));
    box.appendChild(node('p', 'text-xs text-emerald-200/80 font-mono', `${req.currentVersion} → ${req.latestVersion || ''}`.trim()));
    const btn = node('button', 'w-full min-h-[50px] rounded-2xl bg-white text-[#0E5431] text-base font-black cursor-pointer', t('rc_update_now', 'Update now'));
    btn.type = 'button';
    btn.addEventListener('click', openStore);
    box.appendChild(btn);
    overlay.appendChild(box);
    return overlay;
  }
  try {
    const snoozed = Number(localStorage.getItem(UPDATE_SNOOZE_KEY) || 0);
    if (snoozed && Date.now() - snoozed < 3 * 86400000) return null;
  } catch {}
  const bar = node('div', 'remote-update-banner w-full rounded-2xl border border-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-100 px-3.5 py-2.5 flex items-center gap-2 text-xs font-bold');
  bar.appendChild(iconNode('download', 'w-4 h-4'));
  bar.appendChild(node('span', 'flex-1 min-w-0', req.message || t('rc_update_available', 'A new version of the app is available.')));
  const get = node('button', 'px-3 py-1.5 rounded-full bg-[#0E5431] text-white cursor-pointer', t('rc_update', 'Update'));
  get.type = 'button';
  get.addEventListener('click', openStore);
  const later = node('button', 'px-2 py-1.5 rounded-full cursor-pointer opacity-70', t('rc_later', 'Later'));
  later.type = 'button';
  later.addEventListener('click', () => {
    try { localStorage.setItem(UPDATE_SNOOZE_KEY, String(Date.now())); } catch {}
    bar.remove();
  });
  bar.appendChild(get);
  bar.appendChild(later);
  return bar;
}
