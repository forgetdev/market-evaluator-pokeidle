// content.js e GERADO por build-extension.js: este prelude + o motor da v5.3 (userscript) + content-bridge.js.
// O prelude troca as APIs do Tampermonkey por equivalentes de extensao, sem mexer no motor:
//   unsafeWindow.WebSocket -> inject.js + CustomEvents | localStorage/GM_getValue -> chrome.storage.local
//   GM_xmlhttpRequest -> background.js (chrome.runtime.sendMessage) | GM_setClipboard -> navigator.clipboard
(async function () {
  'use strict';

  // 1. Garante o patch do WebSocket no contexto da pagina.
  // O manifesto ja injeta inject.js em world MAIN (sincrono, antes do jogo). Se o navegador nao suportar,
  // cai no metodo universal: <script src> de web_accessible_resources.
  const __root = document.documentElement;
  if (!__root || __root.dataset.piInjected !== '1') {
    const s = document.createElement('script');
    s.src = chrome.runtime.getURL('inject.js');
    s.onload = () => s.remove();
    (document.head || __root).appendChild(s);
  }

  // 2. Recebe mensagens desde ja (antes do storage carregar) e guarda ate o motor ficar pronto
  const __buf = [];
  let __deliver = null;
  const __ws = {
    readyState: 0,
    send(m) {
      window.dispatchEvent(new CustomEvent('PI_WS_OUT', { detail: String(m) }));
    },
  };
  window.addEventListener('PI_WS_IN', (e) => {
    const d = e.detail;
    if (typeof d !== 'string') return;
    __ws.readyState = 1;
    if (__deliver) __deliver(d);
    else if (__buf.length < 200) __buf.push(d);
  });
  window.addEventListener('PI_WS_STATE', (e) => {
    if (e.detail === 'closed') __ws.readyState = 3;
  });

  // 3. Carrega todo o armazenamento da extensao em memoria (leituras do motor sao sincronas)
  const __cache = await chrome.storage.local.get(null);
  const __save = (obj) => chrome.storage.local.set(obj).catch((e) => console.warn('[PI] storage:', e));

  // 4. Migracao unica: soma a base que o userscript guardou no localStorage do site
  if (!__cache.pi_migrated_ls) {
    try {
      const pageLs = window.localStorage;
      const old = JSON.parse(pageLs.getItem('@@STORAGE_KEY@@') || '[]');
      if (Array.isArray(old) && old.length) {
        const cur = JSON.parse(__cache['@@STORAGE_KEY@@'] || '[]');
        const ids = new Set(cur.map((x) => x && x.id));
        for (const x of old) if (x && x.id != null && !ids.has(x.id)) cur.push(x);
        __cache['@@STORAGE_KEY@@'] = JSON.stringify(cur);
      }
      const oldSp = pageLs.getItem('@@CACHE_KEY@@');
      if (oldSp && !__cache['@@CACHE_KEY@@']) __cache['@@CACHE_KEY@@'] = oldSp;
    } catch (e) {}
    __cache.pi_migrated_ls = true;
    __save({
      pi_migrated_ls: true,
      '@@STORAGE_KEY@@': __cache['@@STORAGE_KEY@@'] || '[]',
      '@@CACHE_KEY@@': __cache['@@CACHE_KEY@@'] || '{}',
    });
  }

  // 5. Shims com os mesmos nomes usados pelo motor (sombreiam os globais so dentro deste escopo)
  const localStorage = {
    getItem: (k) => (k in __cache ? __cache[k] : null),
    setItem: (k, v) => {
      v = String(v);
      __cache[k] = v;
      __save({ [k]: v });
    },
    removeItem: (k) => {
      delete __cache[k];
      chrome.storage.local.remove(k).catch(() => {});
    },
  };
  const GM_getValue = (k, d) => (k in __cache ? __cache[k] : d);
  const GM_setValue = (k, v) => {
    __cache[k] = v;
    __save({ [k]: v });
  };
  const GM_setClipboard = null; // o motor cai em navigator.clipboard
  const GM_xmlhttpRequest = (opts) => {
    const m = /\/models\/([^:/]+):generateContent/.exec(opts.url || '');
    chrome.runtime
      .sendMessage({
        type: 'AUDIT_GEMINI',
        model: m ? m[1] : '',
        apiKey: (opts.headers || {})['x-goog-api-key'] || '',
        body: opts.data,
      })
      .then((r) => {
        if (!r || r.error) {
          if (opts.onerror) opts.onerror(r);
        } else if (opts.onload) {
          opts.onload({ status: r.status, responseText: r.responseText });
        }
      })
      .catch((e) => {
        if (opts.onerror) opts.onerror(e);
      });
  };

  // ===== motor v5.3 (copiado do userscript pelo build) =====
