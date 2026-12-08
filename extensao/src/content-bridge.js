  // ===== fim do motor v5.3 =====

  // Liga a ponte ao motor e entrega o que chegou enquanto o storage carregava
  __deliver = (raw) => handleMessage(raw, __ws);
  for (const raw of __buf.splice(0)) __deliver(raw);

  // Reatividade: mudancas feitas pelo popup chegam na aba do jogo sem F5
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    for (const k of ['@@API_KEY_STORAGE@@', 'pi_hud', 'pi_auto_search']) {
      if (!(k in ch)) continue;
      if (ch[k].newValue === undefined) delete __cache[k];
      else __cache[k] = ch[k].newValue;
    }
    if ('@@API_KEY_STORAGE@@' in ch) updateBar(); // chave salva pelo popup: atualiza o aviso da pilula
    if ('pi_hud' in ch) {
      hudEnabled = ch.pi_hud.newValue !== false;
      updateBar();
      schedulePaint();
    }
    if ('pi_auto_search' in ch) {
      autoSearch = !!ch.pi_auto_search.newValue;
      if (!autoSearch) {
        fetchQueue = [];
        queuedSet.clear();
      }
      updateBar();
    }
    // Importacao pelo popup (ou seed da instalacao): soma as vendas gravadas as que estao em memoria
    if ('pi_sales_rev' in ch) {
      chrome.storage.local.get('@@STORAGE_KEY@@').then((o) => {
        let arr = [];
        try {
          arr = JSON.parse(o['@@STORAGE_KEY@@'] || '[]');
        } catch (e) {}
        let added = 0;
        for (const s of arr) {
          if (!s || s.id == null || salesMap.has(s.id)) continue;
          salesMap.set(s.id, s);
          added++;
        }
        if (!added) return;
        salesVersion++;
        __cache['@@STORAGE_KEY@@'] = JSON.stringify(Array.from(salesMap.values()));
        updateBar('Base atualizada: +' + added);
        schedulePaint();
      });
    }
  });
})();
