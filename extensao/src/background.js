// Service worker (Chrome) / background script (Firefox).
// 1) Chama a API do Gemini pelo content.js (fora do CSP da pagina, via host_permissions).
// 2) Na instalacao, carrega data/seed_sales.json se a base estiver vazia.
'use strict';

/*@@SHARED@@*/

const GEMINI_HOST = 'https://generativelanguage.googleapis.com/v1beta/models/';

// Abre o guia de uso embutido (so ancoras conhecidas)
const GUIDE_HASHES = ['', 'comecar', 'leitura', 'avisos', 'chave', 'barra', 'backup', 'duvidas', 'privacidade'];
// Devolve true se a aba abriu (o content.js usa isso para cair no plano B se falhar)
async function openGuide(hash) {
  const h = GUIDE_HASHES.includes(hash) ? hash : '';
  try {
    if (!chrome.tabs || typeof chrome.tabs.create !== 'function') return false;
    await chrome.tabs.create({ url: chrome.runtime.getURL('guia/guia.html' + (h ? '#' + h : '')) });
    return true;
  } catch (e) {
    console.warn('[PI] nao abriu o guia:', e);
    return false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || sender.id !== chrome.runtime.id) return false;
  if (msg.type === 'OPEN_GUIDE') {
    openGuide(String(msg.hash || '')).then((ok) => sendResponse({ ok }));
    return true; // resposta assincrona
  }
  if (msg.type !== 'AUDIT_GEMINI') return false;
  const model = String(msg.model || '');
  if (!/^[a-z0-9.\-]+$/i.test(model)) {
    sendResponse({ error: 'modelo invalido' });
    return false;
  }
  if (typeof msg.body !== 'string' || msg.body.length > 200000 || !msg.apiKey) {
    sendResponse({ error: 'requisicao invalida' });
    return false;
  }
  fetch(GEMINI_HOST + model + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': String(msg.apiKey) },
    body: msg.body,
  })
    .then(async (r) => sendResponse({ status: r.status, responseText: await r.text() }))
    .catch((e) => sendResponse({ error: String(e) }));
  return true; // resposta assincrona
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason !== 'install') return;
  openGuide('comecar').catch(() => {}); // boas-vindas: abre o guia na primeira instalacao
  try {
    const cur = await chrome.storage.local.get(STORAGE_KEY);
    let existing = [];
    try {
      existing = JSON.parse(cur[STORAGE_KEY] || '[]');
    } catch (e) {}
    if (Array.isArray(existing) && existing.length) return;

    const res = await fetch(chrome.runtime.getURL('data/seed_sales.json'));
    const j = await res.json();
    const arr = Array.isArray(j) ? j : j && j.vendas;
    if (!Array.isArray(arr) || !arr.length) return;
    const clean = arr.map(cleanImported).filter(Boolean);
    const seen = new Set();
    const uniq = clean.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
    uniq.sort((a, b) => toMs(b.em) - toMs(a.em));
    await chrome.storage.local.set({
      [STORAGE_KEY]: JSON.stringify(uniq.slice(0, MAX_SALES)),
      pi_sales_rev: Date.now(),
    });
  } catch (e) {
    console.warn('[PI] seed falhou:', e);
  }
});
