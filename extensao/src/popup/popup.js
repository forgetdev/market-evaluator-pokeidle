'use strict';

/*@@SHARED@@*/

const API_KEY = '@@API_KEY_STORAGE@@';
const $ = (id) => document.getElementById(id);

function msg(text, ok) {
  $('msg').textContent = text;
  $('msg').className = 'small ' + (ok ? 'ok' : 'err');
}

function readSales(store) {
  try {
    const arr = JSON.parse(store[STORAGE_KEY] || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

async function refresh() {
  const st = await chrome.storage.local.get([STORAGE_KEY, 'pi_alt_skipped', 'pi_hud', 'pi_auto_search', API_KEY]);
  $('nSales').textContent = readSales(st).length.toLocaleString('pt-BR');
  $('nAlts').textContent = String(st.pi_alt_skipped || 0);
  $('hud').checked = st.pi_hud !== false;
  $('auto').checked = !!st.pi_auto_search;
  $('keyStatus').textContent = st[API_KEY] ? 'Chave salva.' : 'Nenhuma chave salva.';
}

$('ver').textContent = 'v' + chrome.runtime.getManifest().version;
const openGuide = (hash) => (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL('guia/guia.html' + (hash ? '#' + hash : '')) });
  window.close();
};
$('guide').onclick = openGuide('');
$('howKey').onclick = openGuide('chave');
$('hud').onchange = () => chrome.storage.local.set({ pi_hud: $('hud').checked });
$('auto').onchange = () => chrome.storage.local.set({ pi_auto_search: $('auto').checked });

$('saveKey').onclick = async () => {
  const k = $('key').value.trim();
  if (k) await chrome.storage.local.set({ [API_KEY]: k });
  else await chrome.storage.local.remove(API_KEY);
  $('key').value = '';
  msg(k ? 'Chave salva.' : 'Chave removida.', true);
  refresh();
};

$('export').onclick = async () => {
  const st = await chrome.storage.local.get(STORAGE_KEY);
  const vendas = readSales(st);
  const data = JSON.stringify({ formato: STORAGE_KEY, exportadoEm: Date.now(), vendas });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  a.download = 'pokeidle-vendas-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
  msg('Exportadas ' + vendas.length + ' vendas.', true);
};

// No Firefox o seletor de arquivo fecha o popup e mata o handler: importa numa aba propria
const isFirefox = navigator.userAgent.includes('Firefox');
const inTab = new URLSearchParams(location.search).has('aba');
$('import').onclick = () => {
  if (isFirefox && !inTab) {
    chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html?aba=1') });
    window.close();
    return;
  }
  $('file').click();
};

$('file').onchange = async () => {
  const file = $('file').files && $('file').files[0];
  $('file').value = '';
  if (!file) return;
  let arr = null;
  try {
    const j = JSON.parse(await file.text());
    arr = Array.isArray(j) ? j : j && j.vendas;
  } catch (e) {}
  if (!Array.isArray(arr)) {
    msg('Arquivo invalido.', false);
    return;
  }
  const st = await chrome.storage.local.get(STORAGE_KEY);
  const cur = readSales(st);
  const ids = new Set(cur.map((s) => s && s.id));
  let added = 0;
  for (const raw of arr) {
    const s = cleanImported(raw);
    if (!s || ids.has(s.id)) continue;
    ids.add(s.id);
    cur.push(s);
    added++;
  }
  if (added) {
    cur.sort((a, b) => toMs(b.em) - toMs(a.em));
    await chrome.storage.local.set({
      [STORAGE_KEY]: JSON.stringify(cur.slice(0, MAX_SALES)),
      pi_sales_rev: Date.now(),
    });
  }
  msg('Importadas ' + added + ' vendas novas (' + (arr.length - added) + ' repetidas ou invalidas).', true);
  refresh();
};

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local') refresh();
});
refresh();
