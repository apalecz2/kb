// The one page the app runs in. Every address (quiz.html, library.html?source=x, ...) serves the
// same index.html; this module mounts the page module for it and swaps pages without a reload.
//
// A page module exports `mount(el, ctx)`. ctx.on, ctx.onKbChange and ctx.signal end when the page is
// left, so a page needs no clean-up for those; it may return a function for anything else.
import { topbar, setCurrent, showFatal } from './common.js';
import { api, on, onKbChange } from './api.js';

const PAGES = {
  'quiz.html': ['Study', () => import('./quiz.js'), 'narrow'],
  'dashboard.html': ['Progress', () => import('./dashboard.js'), 'viz'],
  'library.html': ['Library', () => import('./library.js'), ''],
  'activity.html': ['Activity', () => import('./activity.js'), ''],
  'settings.html': ['Settings', () => import('./settings.js'), 'narrow'],
  'note.html': ['Note', () => import('./note.js'), 'narrow'],
};
const pageOf = url => { const p = url.pathname.slice(1) || 'quiz.html'; return url.origin === location.origin && Object.hasOwn(PAGES, p) ? p : null; };

let leave = () => {}, shown = null;

async function show({ focus = false } = {}) {
  const page = pageOf(location), [title, load, className] = PAGES[page];
  leave();
  shown = location.pathname + location.search;
  const abort = new AbortController(), { signal } = abort;
  let unmount = null;
  leave = () => { abort.abort(); unmount?.(); unmount = null; };
  const scoped = subscribe => (...args) => { if (!signal.aborted) signal.addEventListener('abort', subscribe(...args)); };

  // A fresh element each time: a slow page that finishes after you left writes to a detached one.
  const old = document.getElementById('app'), el = document.createElement('main');
  Object.assign(el, { id: 'app', className, tabIndex: -1 });
  document.body.dataset.page = page.replace('.html', '');
  document.title = `${title} · Study KB`;
  setCurrent(page);
  old.replaceWith(el);
  if (focus) el.focus({ preventScroll: true });
  try {
    const { mount } = await load();
    if (signal.aborted) return;
    const done = await mount(el, { signal, on: scoped(on), onKbChange: scoped(onKbChange) });
    if (signal.aborted) return done?.();
    unmount = done;
    if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
  } catch (e) { if (!signal.aborted) { console.error(e); showFatal(e); } }
}

/** Go to a page of the app, as a link would. */
export function navigate(href) {
  history.pushState(null, '', new URL(href, location.href));
  scrollTo(0, 0);
  return show({ focus: true });
}

document.addEventListener('click', e => {
  const a = e.target.closest('a[href]');
  if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target || a.hasAttribute('download')) return;
  const url = new URL(a.href);
  if (!pageOf(url)) return;
  if (url.hash && url.pathname + url.search === location.pathname + location.search) return; // a jump within the page
  e.preventDefault();
  navigate(url);
});
addEventListener('popstate', () => { if (location.pathname + location.search !== shown) show(); });

topbar();
api.kb().catch(() => {}); // start loading while the page module arrives
show();
