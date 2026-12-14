'use strict';
// Service worker: shows Handoff's push notifications, opens the right chat when one is tapped, answers
// an approval straight from its Allow / Deny buttons, and takes text, links and files shared to Handoff
// from other apps. It doesn't cache pages or intercept anything else.

const SHARE_CACHE = 'handoff-share';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Handoff', {
    body: d.body || '',
    tag: d.tag || undefined,          // a newer alert for the same chat replaces the older one
    renotify: !!d.tag,
    icon: '/icon-192.png',
    badge: '/badge-96.png',
    actions: Array.isArray(d.actions) ? d.actions : [],
    requireInteraction: !!d.permission, // an approval stays until it is answered
    data: { url: d.url || '/', permission: d.permission || null }
  }));
});

// open (or bring forward) Handoff at a page
async function openPage(url) {
  const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find(c => c.url.startsWith(self.location.origin));
  if (open) {
    await open.focus();
    return open.navigate(url).catch(() => {});
  }
  return self.clients.openWindow(url);
}

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {};
  const url = new URL(data.url || '/', self.location.origin).href;
  if ((e.action === 'allow' || e.action === 'deny') && data.permission) {
    // Allow / Deny on the notification: answer without opening the app, and say so for a moment.
    // Already answered (elsewhere, or handed back to the laptop): say that. Anything else (signed
    // out, offline): open the chat instead.
    e.waitUntil((async () => {
      let r;
      try {
        r = await fetch(`/api/permissions/${encodeURIComponent(data.permission)}`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Handoff': '1' },
          body: JSON.stringify({ allow: e.action === 'allow' })
        });
      } catch { return openPage(url); }
      if (!r.ok && r.status !== 404) return openPage(url);
      const title = r.status === 404 ? 'Already answered' : e.action === 'allow' ? '✓ Allowed' : '✕ Denied';
      const tag = e.notification.tag || 'handoff-answer';
      await self.registration.showNotification(title, { body: e.notification.body, tag, icon: '/icon-192.png', badge: '/badge-96.png', silent: true, data: { url: data.url } });
      await new Promise(res => setTimeout(res, 4000));
      for (const n of await self.registration.getNotifications({ tag })) if (n.title === title) n.close();
    })());
    return;
  }
  e.waitUntil(openPage(url));
});

// "Share → Handoff" from another app (manifest share_target): keep what was shared (text, links, and up
// to 8 files of any kind) for the share page, which asks where to send it and clears it.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'POST' || url.origin !== self.location.origin || url.pathname !== '/share') return;
  e.respondWith((async () => {
    try {
      const form = await e.request.formData();
      const cache = await caches.open(SHARE_CACHE);
      for (const key of await cache.keys()) await cache.delete(key);
      const text = ['title', 'text', 'url'].map(k => String(form.get(k) || '').trim()).filter(Boolean)
        .filter((v, i, all) => all.indexOf(v) === i).join('\n');
      const files = [...form.getAll('files'), ...form.getAll('photos')].filter(f => f && typeof f === 'object' && f.size > 0).slice(0, 8);
      await cache.put('/shared/text', new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
      await Promise.all(files.map((f, i) => cache.put(`/shared/file/${i}`, new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || '') } }))));
    } catch { /* nothing usable was shared: the page opens empty */ }
    return Response.redirect('/#/shared', 303);
  })());
});
