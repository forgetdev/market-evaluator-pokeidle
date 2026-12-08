// ==UserScript==
// @name         PokeIdle Market Evaluator v5.3.1 (KNN + Decomposicao + HUD)
// @namespace    http://tampermonkey.net/
// @version      5.3.1
// @description  Motor KNN com decomposicao de extras, indice de confianca, HUD limpo e IA auditora
// @match        https://pokeidle.io/*
// @run-at       document-start
// @noframes
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        GM_openInTab
// @connect      generativelanguage.googleapis.com
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '5.3.1'; // igual ao @version (o build confere)
  const GEMINI_MODEL = 'gemini-3.5-flash-lite';
  const STORAGE_KEY = 'pi_market_sales_v3';
  const CACHE_KEY = 'pi_market_species_cache_v1';
  const API_KEY_STORAGE = 'pi_gemini_api_key';
  const CACHE_TTL_MS = 30 * 60 * 1000;
  const MAX_SALES = 6000;
  const REQ_INTERVAL_MS = 650; // intervalo minimo entre requisicoes ao servidor (global)
  const AUTO_SEARCH_MAX_PER_PAGE = 6; // no maximo N especies novas buscadas a cada vitrine aberta

  // Valor liquido estimado de extras instalados (em gemas, ~70-80% do craft)
  const EXTRA_VAL_AOE = 4400;
  const EXTRA_VAL_ZMOVE = 1200;
  const EXTRA_VAL_REFINO_UNIT = 175; // fallback linear (so temos refinoTotal)
  const TANK_MIN_BULK = 90; // media de base de HP/DEF/SP.DEF para a especie contar como tank
  const TANK_MAX_OFF_RATIO = 0.9; // base do ataque principal / bulk medio (tank se <= isso)
  const EXTRA_VAL_REFINO_CUBIC = 140; // quando o payload traz refino por stat: custo cresce ~r^2.2 por stat
  // Extras nunca explicam mais que essa fracao do preco de uma venda
  // (evita pokemon barato com AoE virar "pokemon de 1 gema")
  const EXTRA_MAX_FRAC = 0.6;
  // "PECA UNICA" so quando os extras sao relevantes (AoE, Z-Move ou refino alto); +1 de refino nao conta
  const UNIQUE_EXTRAS_MIN = 1000;
  // Vendas mais distantes que isso (mesma metrica do KNN) nao sao enviadas como comparaveis para a IA
  const AI_MAX_DIST = 3.0;

  // Peso de recencia das vendas: meia-vida em dias, com piso para nao zerar vendas antigas
  const RECENCY_HALF_LIFE_DAYS = 5;
  const RECENCY_MIN_W = 0.25;

  let salesMap = new Map();
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    for (const s of saved) salesMap.set(s.id, s);
  } catch (e) {}

  let speciesCache = {};
  try {
    speciesCache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
  } catch (e) {}

  const aiResults = new Map();
  let activeWs = null;
  let lastVitrine = [];
  let fetchQueue = [];
  let queuedSet = new Set();
  let isProcessingQueue = false;
  let isPullingGlobal = false;
  let hudEnabled = true;
  // Auto-busca por especie (manda buscas extras ao servidor). OFF = so coleta passiva do que voce navega.
  let autoSearch = GM_getValue('pi_auto_search', false);
  let seqCounter = 1000000000; // alto, para nao colidir com o seq do proprio jogo
  let altSkipped = 0;
  const debugLogged = {};

  // Memoizacao do preco de referencia (invalida quando entram vendas novas)
  let salesVersion = 0;
  let refCache = new Map();
  let refCacheVer = -1;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Throttle global: pullGlobalPages e processQueue dividem o mesmo ritmo
  let nextSlot = 0;
  async function throttle() {
    const now = Date.now();
    const wait = Math.max(0, nextSlot - now);
    nextSlot = Math.max(now, nextSlot) + REQ_INTERVAL_MS;
    if (wait > 0) await sleep(wait);
  }

  function wsReady() {
    return !!activeWs && activeWs.readyState === 1;
  }

  function sendMarket(extra) {
    if (!wsReady()) return false;
    seqCounter++;
    try {
      activeWs.send(
        JSON.stringify(
          Object.assign(
            { t: 'market.historicoGlobal', pagina: 0, seq: seqCounter, tipo: 'pokemon' },
            extra
          )
        )
      );
      return true;
    } catch (e) {
      return false;
    }
  }

  // 1. Interceptacao do WebSocket
  const NativeWebSocket = unsafeWindow.WebSocket;
  function PatchedWebSocket(url, protocols) {
    const ws = protocols
      ? new NativeWebSocket(url, protocols)
      : new NativeWebSocket(url);
    ws.addEventListener('message', (event) => handleMessage(event.data, ws));
    return ws;
  }
  PatchedWebSocket.prototype = NativeWebSocket.prototype;
  PatchedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
  PatchedWebSocket.OPEN = NativeWebSocket.OPEN;
  PatchedWebSocket.CLOSING = NativeWebSocket.CLOSING;
  PatchedWebSocket.CLOSED = NativeWebSocket.CLOSED;
  unsafeWindow.WebSocket = PatchedWebSocket;

  function handleMessage(raw, ws) {
    if (typeof raw !== 'string' || !raw.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!msg || msg.t !== 'market' || !Array.isArray(msg.linhas)) return;

    // So o socket que realmente fala de mercado vira o canal de envio
    activeWs = ws;

    // Diagnostico: loga um exemplo de cada aba (1x) para conferir os nomes dos campos (F12 > Console, filtro "[PI]")
    if (!debugLogged[msg.aba] && msg.linhas[0]) {
      debugLogged[msg.aba] = true;
      try {
        console.log('[PI] exemplo de linha em "' + msg.aba + '":', JSON.stringify(msg.linhas[0]).slice(0, 3000));
      } catch (e) {}
    }

    if (msg.aba === 'historicoGlobal') {
      ingestSales(msg.linhas);
    } else if (msg.aba === 'vitrine') {
      lastVitrine = msg.linhas.filter((l) => l.tipo === 'pokemon' && l.ficha);
      enqueueVitrineSpecies(lastVitrine);
      schedulePaint();
      updateBar();
    }
  }

  // 2. Coleta Global (+10 pags) e Fila por Especie
  async function pullGlobalPages(pages) {
    if (isPullingGlobal) return;
    if (!wsReady()) {
      updateBar('Abra o Mercado primeiro');
      return;
    }
    isPullingGlobal = true;
    for (let p = 0; p < pages; p++) {
      if (!wsReady()) break;
      await throttle();
      if (!sendMarket({ pagina: p })) break;
      updateBar('Global ' + (p + 1) + '/' + pages);
    }
    isPullingGlobal = false;
    updateBar();
    schedulePaint();
  }

  function saveCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(speciesCache));
    } catch (e) {}
  }

  function enqueueVitrineSpecies(items) {
    if (!autoSearch) return;
    const now = Date.now();
    let added = 0;
    for (const item of items) {
      if (added >= AUTO_SEARCH_MAX_PER_PAGE) break;
      const nome = (item.ficha && item.ficha.nome) || '';
      const key = nome.trim().toLowerCase();
      if (!key) continue;

      const lastFetched = speciesCache[key] || 0;
      if (now - lastFetched < CACHE_TTL_MS) continue;
      if (queuedSet.has(key)) continue;

      queuedSet.add(key);
      fetchQueue.push({ key, nome });
      added++;
    }
    if (fetchQueue.length > 0 && !isProcessingQueue) {
      processQueue();
    }
  }

  async function processQueue() {
    if (isProcessingQueue) return;
    isProcessingQueue = true;

    while (fetchQueue.length > 0) {
      if (!wsReady() || !autoSearch) break;
      const next = fetchQueue.shift();
      queuedSet.delete(next.key);

      await throttle();
      if (!wsReady()) break; // nao cacheia: sera reenfileirado na proxima vitrine

      if (sendMarket({ pagina: 0, busca: next.nome })) {
        speciesCache[next.key] = Date.now(); // so marca como buscado se enviou de fato
        saveCache();
      }
      updateBar('Buscando: ' + next.nome + ' (' + fetchQueue.length + ')');
    }

    isProcessingQueue = false;
    updateBar();
    schedulePaint();
  }

  // 3. Limpeza (Anti-Alt) e Persistencia
  function normNick(name) {
    return (name || '').toLowerCase().replace(/[0-9_.-]+/g, '');
  }

  function isLikelyAlt(vendedor, comprador) {
    const a = normNick(vendedor);
    const b = normNick(comprador);
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.length >= 4 && b.length >= 4) {
      if (a.includes(b) || b.includes(a)) return true;
      if (a.slice(0, 5) === b.slice(0, 5)) return true;
    }
    return false;
  }

  function ingestSales(linhas) {
    let added = 0;
    for (const item of linhas) {
      if (item.tipo !== 'pokemon' || !item.ficha || !item.bruto) continue;
      if (salesMap.has(item.id)) continue;
      if (isLikelyAlt(item.vendedor, item.comprador)) {
        altSkipped++;
        continue;
      }

      const f = item.ficha;
      salesMap.set(item.id, {
        id: item.id,
        moeda: item.moeda,
        preco: item.bruto,
        em: item.em,
        speciesId: f.speciesId,
        nome: f.nome,
        level: f.level,
        nota: typeof f.nota === 'number' ? f.nota : 0,
        lend: isLegendary(f),
        potencia: f.potencia,
        quality: f.quality,
        shiny: !!f.shiny,
        tmAoe: !!f.tmAoe,
        hasTmEl: !!f.tmElemental,
        refino: f.refinoTotal || 0,
        refinoObj: f.refino && typeof f.refino === 'object' ? f.refino : null,
      });
      added++;
    }

    if (added > 0) {
      const arr = Array.from(salesMap.values())
        .sort((a, b) => toMs(b.em) - toMs(a.em))
        .slice(0, MAX_SALES);
      salesMap = new Map(arr.map((x) => [x.id, x]));
      salesVersion++;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(arr));
      } catch (e) {}
      updateBar();
      schedulePaint();
    }
  }

  // 4. Motor de Preco Justo v5.1 (Decomposicao + KNN Ponderado + Recencia + Confianca)
  function toMs(em) {
    if (typeof em === 'string') {
      const p = Date.parse(em);
      return isNaN(p) ? 0 : p;
    }
    if (typeof em !== 'number' || !isFinite(em) || em <= 0) return 0;
    return em < 1e11 ? em * 1000 : em; // aceita segundos ou milissegundos
  }

  function recencyWeight(em) {
    const ms = toMs(em);
    if (!ms) return 1;
    const ageDays = Math.max(0, (Date.now() - ms) / 86400000);
    return Math.max(RECENCY_MIN_W, Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS));
  }

  // Lendario/Mitico (x4) NAO tem nota: o jogo mostra INESTIMAVEL/GLITCH. Detecta por flag ou por nota nao numerica.
  function isLegendary(f) {
    if (f.lendario === true || f.legendary === true || f.mitico === true || f.mythical === true) return true;
    return f.nota === null || typeof f.nota === 'string';
  }

  function catTier(nome, speciesId, lend) {
    if (lend) return 'LENDARIO';
    if ((nome || '').startsWith('Mega ') || speciesId >= 3000) return 'MEGA';
    if (speciesId >= 2001 && speciesId < 3000) return 'OUTLAND';
    return 'NORMAL';
  }

  function isEndgameTrophy(f) {
    const medals = (f.medalhasGuerra || 0) + (f.trofeusMundial || 0) + (f.trofeusAmador || 0);
    return (
      isLegendary(f) ||
      f.level >= 3500 ||
      (f.refinoTotal || 0) >= 10 ||
      medals > 0 ||
      (f.nota || 0) >= 7.2
    );
  }

  // refinoObj (opcional): refino por stat vindo do payload. Se existir, usa custo superlinear
  // (+5 concentrado vale bem mais que +1 espalhado em 5 stats); senao cai no linear por refinoTotal.
  function calcExtrasGemas(tmAoe, hasTmEl, refino, refinoObj) {
    let val = 0;
    if (tmAoe) val += EXTRA_VAL_AOE;
    if (hasTmEl) val += EXTRA_VAL_ZMOVE;
    if (refinoObj && typeof refinoObj === 'object') {
      let units = 0;
      for (const v of Object.values(refinoObj)) {
        const r = Number(v) || 0;
        if (r > 0) units += Math.pow(r, 2.2);
      }
      val += units * EXTRA_VAL_REFINO_CUBIC;
    } else if (refino > 0) {
      val += refino * EXTRA_VAL_REFINO_UNIT;
    }
    return val;
  }

  function weightedPercentile(pairs, pct) {
    const sorted = pairs.slice().sort((a, b) => a.val - b.val);
    const totalW = sorted.reduce((acc, x) => acc + x.w, 0);
    let cum = 0;
    for (let i = 0; i < sorted.length; i++) {
      cum += sorted[i].w;
      if (cum >= totalW * pct) return sorted[i].val;
    }
    return sorted[sorted.length - 1].val;
  }

  // Distancia entre o anuncio (ficha f) e uma venda s. Usada pelo KNN e pela selecao de vendas da IA.
  function calcDist(f, s) {
    const targetLogLvl = Math.log10(Math.max(10, f.level || 1));
    const targetNota = f.nota || 3.5;
    const targetIsP5 = f.potencia >= 5;
    const sLogLvl = Math.log10(Math.max(10, s.level || 1));
    const dLvl = Math.abs(sLogLvl - targetLogLvl) * 3.5;
    // Lendario nao tem nota: usa a diferenca de qualidade no lugar
    const dNota =
      isLegendary(f) || s.lend
        ? Math.abs((s.quality || 1) - (f.quality || 1)) * 2.5
        : Math.abs((s.nota || 3.5) - targetNota) * 1.2;
    const sIsP5 = s.potencia >= 5;
    const dPot =
      Math.abs((s.potencia || 1) - (f.potencia || 1)) * 0.7 + (sIsP5 !== targetIsP5 ? 2.5 : 0);
    const dSp = s.speciesId === f.speciesId ? 0 : 0.6;
    return dLvl + dNota + dPot + dSp;
  }

  function getReferencePrice(item) {
    if (refCacheVer !== salesVersion) {
      refCache.clear();
      refCacheVer = salesVersion;
    }
    const hit = refCache.get(item.id);
    if (hit) return hit;
    const r = computeReference(item);
    refCache.set(item.id, r);
    return r;
  }

  function computeReference(item) {
    const f = item.ficha;
    const cat = catTier(f.nome, f.speciesId, isLegendary(f));
    // 'orb' e o valor interno de moeda no jogo; na tela chamamos de gemas
    const isGemas = item.moeda === 'orb';
    const extrasRaw = isGemas ? calcExtrasGemas(!!f.tmAoe, !!f.tmElemental, f.refinoTotal || 0, f.refino) : 0;

    const candidates = [];
    for (const s of salesMap.values()) {
      if (s.moeda !== item.moeda) continue;
      if (s.shiny !== !!f.shiny) continue;
      if (catTier(s.nome, s.speciesId, s.lend) !== cat) continue;

      const dist = calcDist(f, s);
      if (dist > 2.2) continue;

      // Desconta extras da venda, limitado a uma fracao do preco
      const sExtras = isGemas
        ? Math.min(calcExtrasGemas(!!s.tmAoe, !!s.hasTmEl, s.refino || 0, s.refinoObj), s.preco * EXTRA_MAX_FRAC)
        : 0;
      const pokePrice = Math.max(1, s.preco - sExtras);
      const weight = recencyWeight(s.em) / (0.15 + dist * dist);

      candidates.push({ s, dist, w: weight, val: pokePrice });
    }

    if (candidates.length < 3) {
      return { ok: false, extras: extrasRaw, conf: 0, n: candidates.length };
    }

    // K=10 mais proximos
    candidates.sort((a, b) => a.dist - b.dist);
    const topK = candidates.slice(0, 10);

    // Remove outliers do preco-base do pokemon (IQR, cercas superior e inferior)
    const rawVals = topK.map((x) => x.val).sort((a, b) => a - b);
    const q1 = rawVals[Math.floor(rawVals.length * 0.25)];
    const q3 = rawVals[Math.floor(rawVals.length * 0.75)];
    const med = rawVals[Math.floor(rawVals.length * 0.5)];
    const iqr = q3 - q1;
    const fence = Math.max(iqr, med * 0.1); // evita cerca colapsada quando os precos sao iguais
    const lo = Math.max(q1 - 1.8 * fence, med * 0.15);
    const hi = q3 + 1.8 * fence;
    const cleanK = topK.filter((x) => x.val >= lo && x.val <= hi);
    const refK = cleanK.length >= 3 ? cleanK : topK;

    const pokeP25 = weightedPercentile(refK, 0.25);
    const pokeP50 = weightedPercentile(refK, 0.5);
    const pokeP75 = weightedPercentile(refK, 0.75);

    // Extras aplicados no alvo: simetrico ao desconto das vendas (extras <= 60% do total => <= 1.5x o pokemon)
    const extras = Math.min(extrasRaw, pokeP50 * 1.5);

    // Indice de Confianca (0-100%)
    const avgDist = refK.reduce((acc, x) => acc + x.dist, 0) / refK.length;
    const nScore = Math.min(1, refK.length / 6);
    const distScore = Math.max(0, 1 - avgDist / 1.8);
    const spread = pokeP50 > 0 ? (pokeP75 - pokeP25) / pokeP50 : 1;
    const spreadScore = Math.max(0.2, 1 - Math.min(0.8, spread / 1.5));

    let conf = Math.round((nScore * 0.45 + distScore * 0.35 + spreadScore * 0.2) * 100);
    if (isEndgameTrophy(f) && avgDist > 0.75) {
      conf = Math.min(conf, 35);
    }

    return {
      ok: true,
      p25: Math.round(pokeP25 + extras),
      p50: Math.round(pokeP50 + extras),
      pokeP50: Math.round(pokeP50),
      extras: Math.round(extras),
      n: refK.length,
      conf,
    };
  }

  // ==POKEDEX-BEGIN== (gerado por build-pokedex.js a partir do CSV da pokedex; nao editar a mao)
  // dex|especie|hp,atk,def,spatk,spdef,spd|pool de golpes (F=so fisico, E=so especial, B=ambos)
  const POKEDEX_RAW = `1|Bulbasaur|45,49,49,65,65,45|E
2|Ivysaur|60,62,63,80,80,60|B
3|Venusaur|80,82,83,100,100,80|E
4|Charmander|39,52,43,60,50,65|E
5|Charmeleon|58,64,58,80,65,80|B
6|Charizard|78,84,78,109,85,100|E
7|Squirtle|44,48,65,50,64,43|B
8|Wartortle|59,63,80,65,80,58|B
9|Blastoise|79,83,100,85,105,78|B
10|Caterpie|45,30,35,20,20,45|F
11|Metapod|50,20,55,25,25,30|B
12|Butterfree|60,45,50,90,80,70|E
13|Weedle|40,35,30,20,20,50|F
14|Kakuna|45,25,50,25,25,35|B
15|Beedrill|65,90,40,45,80,75|F
16|Pidgey|40,45,40,35,35,56|F
17|Pidgeotto|63,60,55,50,50,71|F
18|Pidgeot|83,80,75,70,70,101|B
19|Rattata|30,56,35,25,35,72|F
20|Raticate|55,81,60,50,70,97|F
21|Spearow|40,60,30,31,31,70|F
22|Fearow|65,90,65,61,61,100|F
23|Ekans|35,60,44,40,54,55|F
24|Arbok|60,95,69,65,79,80|F
25|Pikachu|35,55,40,50,50,90|B
26|Raichu|60,90,55,90,80,110|B
27|Sandshrew|50,75,85,20,30,40|F
28|Sandslash|75,100,110,45,55,65|F
29|Nidoran Female|55,47,52,40,40,41|F
30|Nidorina|70,62,67,55,55,56|B
31|Nidoqueen|90,92,87,75,85,76|F
32|Nidoran Male|46,57,40,40,40,50|F
33|Nidorino|61,72,57,55,55,65|B
34|Nidoking|81,102,77,85,75,85|F
35|Clefairy|70,45,48,60,65,35|B
36|Clefable|95,70,73,95,90,60|E
37|Vulpix|38,41,40,50,65,65|E
38|Ninetales|73,76,75,81,100,100|B
39|Jigglypuff|115,45,20,45,25,20|B
40|Wigglytuff|140,70,45,85,50,45|E
41|Zubat|40,45,35,30,40,55|F
42|Golbat|75,80,70,65,75,90|F
43|Oddish|45,50,55,75,65,30|E
44|Gloom|60,65,70,85,75,40|B
45|Vileplume|75,80,85,110,90,50|E
46|Paras|35,70,55,45,55,25|F
47|Parasect|60,95,80,60,80,30|F
48|Venonat|60,55,50,40,55,45|F
49|Venomoth|70,65,60,90,75,90|E
50|Diglett|10,55,25,35,45,95|F
51|Dugtrio|35,100,50,50,70,120|F
52|Meowth|40,45,35,40,40,90|B
53|Persian|65,70,60,65,65,115|B
54|Psyduck|50,52,48,65,50,55|E
55|Golduck|80,82,78,95,80,85|E
56|Mankey|40,80,35,35,45,70|F
57|Primeape|65,105,60,60,70,95|F
58|Growlithe|55,70,45,70,50,60|B
59|Arcanine|90,110,80,100,80,95|B
60|Poliwag|40,50,40,40,40,90|F
61|Poliwhirl|65,65,65,50,50,90|F
62|Poliwrath|90,95,95,70,90,70|F
63|Abra|25,20,15,105,55,90|E
64|Kadabra|40,35,30,120,70,105|E
65|Alakazam|55,50,45,135,95,120|E
66|Machop|70,80,50,35,35,35|F
67|Machoke|80,100,70,50,60,45|F
68|Machamp|90,130,80,65,85,55|F
69|Bellsprout|50,75,35,70,30,40|B
70|Weepinbell|65,90,50,85,45,55|B
71|Victreebel|80,105,65,100,70,70|B
72|Tentacool|40,40,35,50,100,70|E
73|Tentacruel|80,70,65,80,120,100|B
74|Geodude|40,80,100,30,30,20|F
75|Graveler|55,95,115,45,45,35|F
76|Golem|80,120,130,55,65,45|F
77|Ponyta|50,85,55,65,65,90|F
78|Rapidash|65,100,70,80,80,105|F
79|Slowpoke|90,65,65,40,40,15|F
80|Slowbro|95,75,110,100,80,30|E
81|Magnemite|25,35,70,95,55,45|E
82|Magneton|50,60,95,120,70,70|B
83|Farfetchd|52,90,55,58,62,60|F
84|Doduo|35,85,45,35,35,75|F
85|Dodrio|60,110,70,60,60,110|F
86|Seel|65,45,55,45,70,45|B
87|Dewgong|90,70,80,70,95,70|B
88|Grimer|80,80,50,40,50,25|F
89|Muk|105,105,75,65,100,50|F
90|Shellder|30,65,100,45,25,40|F
91|Cloyster|50,95,180,85,45,70|B
92|Gastly|30,35,30,100,35,80|E
93|Haunter|45,50,45,115,55,95|B
94|Gengar|60,65,60,130,75,110|E
95|Onix|35,45,160,30,45,70|F
96|Drowzee|60,48,45,43,90,42|B
97|Hypno|85,73,70,73,115,67|B
98|Krabby|30,105,90,25,25,50|F
99|Kingler|55,130,115,50,50,75|F
100|Voltorb|40,30,50,55,55,100|E
101|Electrode|60,50,70,80,80,150|E
102|Exeggcute|60,40,80,60,45,40|E
103|Exeggutor|95,95,85,125,75,55|E
104|Cubone|50,50,95,40,50,35|F
105|Marowak|60,80,110,50,80,45|F
106|Hitmonlee|50,120,53,35,110,87|F
107|Hitmonchan|50,105,79,35,110,76|F
108|Lickitung|90,55,75,60,75,30|B
109|Koffing|40,65,95,60,45,35|B
110|Weezing|65,90,120,85,70,60|B
111|Rhyhorn|80,85,95,30,30,25|F
112|Rhydon|105,130,120,45,45,40|F
113|Chansey|250,5,5,35,105,50|B
114|Tangela|65,55,115,100,40,60|E
115|Kangaskhan|105,95,80,40,80,90|F
116|Horsea|30,40,70,70,25,60|E
117|Seadra|55,65,95,95,45,85|B
118|Goldeen|45,67,60,35,50,63|F
119|Seaking|80,92,65,65,80,68|F
120|Staryu|30,45,55,70,55,85|E
121|Starmie|60,75,85,100,85,115|E
122|Mr. Mime|40,45,65,100,120,90|E
123|Scyther|70,110,80,55,80,105|F
124|Jynx|65,50,35,115,95,95|E
125|Electabuzz|65,83,57,95,85,105|B
126|Magmar|65,95,57,100,85,93|B
127|Pinsir|65,125,100,55,70,85|F
128|Tauros|75,100,95,40,70,110|F
129|Magikarp|20,10,55,15,20,80|E
130|Gyarados|95,125,79,60,100,81|F
131|Lapras|130,85,80,85,95,60|B
132|Ditto|48,48,48,48,48,48|B
133|Eevee|55,55,50,45,65,55|F
134|Vaporeon|130,65,60,110,95,65|E
135|Jolteon|65,65,60,110,95,130|E
136|Flareon|65,130,60,95,110,65|F
137|Porygon|65,60,70,85,75,40|E
138|Omanyte|35,40,100,90,55,35|E
139|Omastar|70,60,125,115,70,55|E
140|Kabuto|30,80,90,55,45,55|F
141|Kabutops|60,115,105,65,70,80|F
142|Aerodactyl|80,105,65,60,75,130|F
143|Snorlax|160,110,65,65,110,30|F
144|Articuno|90,85,100,95,125,85|B
145|Zapdos|90,90,85,125,90,100|E
146|Moltres|90,100,90,125,85,90|E
147|Dratini|41,64,45,50,50,50|F
148|Dragonair|61,84,65,70,70,70|B
149|Dragonite|91,134,95,100,100,80|F
150|Mewtwo|106,110,90,154,90,130|E
151|Mew|100,100,100,100,100,100|B
152|Chikorita|45,49,65,49,65,45|B
153|Bayleef|60,62,80,63,80,60|B
154|Meganium|80,82,100,83,100,80|B
155|Cyndaquil|39,52,43,60,50,65|E
156|Quilava|58,64,58,80,65,80|B
157|Typhlosion|78,84,78,109,85,100|E
158|Totodile|50,65,64,44,48,43|F
159|Croconaw|65,80,80,59,63,58|F
160|Feraligatr|85,105,100,79,83,78|F
161|Sentret|35,46,34,35,45,20|F
162|Furret|85,76,64,45,55,90|F
163|Hoothoot|60,30,30,36,56,50|E
164|Noctowl|100,50,50,86,96,70|E
165|Ledyba|40,20,30,40,80,55|E
166|Ledian|55,35,50,55,110,85|E
167|Spinarak|40,60,40,40,40,30|F
168|Ariados|70,90,70,60,70,40|F
169|Crobat|85,90,80,70,80,130|F
170|Chinchou|75,38,38,56,56,67|E
171|Lanturn|125,58,58,76,76,67|E
172|Pichu|20,40,15,35,35,60|B
173|Cleffa|50,25,28,45,55,15|E
174|Igglybuff|90,30,15,40,20,15|E
175|Togepi|35,20,65,40,65,20|E
176|Togetic|55,40,85,80,105,40|E
177|Natu|40,50,45,70,45,70|E
178|Xatu|65,75,70,95,70,95|E
179|Mareep|55,40,40,65,45,35|E
180|Flaaffy|70,55,55,80,60,45|E
181|Ampharos|90,75,85,115,90,55|E
182|Bellossom|75,80,95,90,100,50|B
183|Marill|70,20,50,20,50,40|B
184|Azumarill|100,50,80,60,80,50|E
185|Sudowoodo|70,100,115,30,65,30|F
186|Politoed|90,75,75,90,100,70|E
187|Hoppip|35,35,40,35,55,50|B
188|Skiploom|55,45,50,45,65,80|B
189|Jumpluff|75,55,70,55,95,110|B
190|Aipom|55,70,55,40,55,85|F
191|Sunkern|30,30,30,30,30,30|B
192|Sunflora|75,75,55,105,85,30|E
193|Yanma|65,65,45,75,45,95|E
194|Wooper|55,45,45,25,25,15|F
195|Quagsire|95,85,85,65,65,35|F
196|Espeon|65,65,60,130,95,110|E
197|Umbreon|95,65,110,60,130,65|B
198|Murkrow|60,85,42,85,42,91|B
199|Slowking|95,75,80,100,110,30|E
200|Misdreavus|60,60,60,85,85,85|E
201|Unown|48,72,48,72,48,48|B
202|Wobbuffet|190,33,58,33,58,33|B
203|Girafarig|70,80,65,90,65,85|B
204|Pineco|50,65,90,35,35,15|F
205|Forretress|75,90,140,60,60,40|F
206|Dunsparce|100,70,70,65,65,45|B
207|Gligar|65,75,105,35,65,85|F
208|Steelix|75,85,200,55,65,30|F
209|Snubbull|60,80,50,40,40,30|F
210|Granbull|90,120,75,60,60,45|F
211|Qwilfish|65,95,85,55,55,85|F
212|Scizor|70,130,100,55,80,65|F
213|Shuckle|20,10,230,10,230,5|B
214|Heracross|80,125,75,40,95,85|F
215|Sneasel|55,95,55,35,75,115|F
216|Teddiursa|60,80,50,50,50,40|F
217|Ursaring|90,130,75,75,75,55|B
218|Slugma|40,40,40,70,40,20|E
219|Magcargo|60,50,120,90,80,30|E
220|Swinub|50,50,40,30,30,50|F
221|Piloswine|100,100,80,60,60,50|B
222|Corsola|65,55,95,65,95,35|E
223|Remoraid|35,65,35,65,35,65|B
224|Octillery|75,105,75,105,75,45|B
225|Delibird|45,55,45,65,45,75|E
226|Mantine|85,40,70,80,140,70|E
227|Skarmory|65,80,140,40,70,70|F
228|Houndour|45,60,30,80,50,65|E
229|Houndoom|75,90,50,110,80,95|E
230|Kingdra|75,95,95,95,95,85|B
231|Phanpy|90,60,60,40,40,40|F
232|Donphan|90,120,120,60,60,50|F
233|Porygon2|85,80,90,105,95,60|B
234|Stantler|73,95,62,85,65,85|B
235|Smeargle|55,20,35,20,45,75|B
236|Tyrogue|35,35,35,35,35,35|B
237|Hitmontop|50,95,95,35,110,70|F
238|Smoochum|45,30,15,85,65,65|E
239|Elekid|45,63,37,65,55,95|B
240|Magby|45,75,37,70,55,83|B
241|Miltank|95,80,105,40,70,100|F
242|Blissey|255,10,10,75,135,55|E
243|Raikou|90,85,75,115,100,115|E
244|Entei|115,115,85,90,75,100|F
245|Suicune|100,75,115,90,115,85|E
246|Larvitar|50,64,50,45,50,41|F
247|Pupitar|70,84,70,65,70,51|F
248|Tyranitar|100,134,110,95,100,61|F
249|Lugia|106,90,130,90,154,110|B
250|Ho-oh|106,130,90,110,154,90|F
251|Celebi|100,100,100,100,100,100|B
252|Treecko|40,45,35,65,55,70|E
253|Grovyle|50,65,45,85,65,95|B
254|Sceptile|70,85,65,105,85,120|E
255|Torchic|45,60,40,70,50,45|E
256|Combusken|60,85,60,85,60,55|B
257|Blaziken|80,120,70,110,70,80|B
258|Mudkip|50,70,50,50,50,40|F
259|Marshtomp|70,85,70,60,70,50|F
260|Swampert|100,110,90,85,90,60|F
261|Poochyena|35,55,35,30,30,35|F
262|Mightyena|70,90,70,60,60,70|F
263|Zigzagoon|38,30,41,30,41,60|B
264|Linoone|78,70,61,50,61,100|F
265|Wurmple|45,45,35,20,30,20|F
266|Silcoon|50,35,55,25,25,15|F
267|Beautifly|60,70,50,100,50,65|E
268|Cascoon|50,35,55,25,25,15|F
269|Dustox|60,50,70,50,90,65|B
270|Lotad|40,30,30,40,50,30|E
271|Lombre|60,50,50,60,70,50|B
272|Ludicolo|80,70,70,90,100,70|E
273|Seedot|40,40,50,30,30,30|F
274|Nuzleaf|70,70,40,60,40,60|B
275|Shiftry|90,100,60,90,60,80|B
276|Taillow|40,55,30,30,30,85|F
277|Swellow|60,85,60,75,50,125|B
278|Wingull|40,30,30,55,30,85|E
279|Pelipper|60,50,100,95,70,65|E
280|Ralts|28,25,25,45,35,40|E
281|Kirlia|38,35,35,65,55,50|E
282|Gardevoir|68,65,65,125,115,80|E
283|Surskit|40,30,32,50,52,65|E
284|Masquerain|70,60,62,100,82,80|E
285|Shroomish|60,40,60,40,60,35|B
286|Breloom|60,130,80,60,60,70|F
287|Slakoth|60,60,60,35,35,30|F
288|Vigoroth|80,80,80,55,55,90|F
289|Slaking|150,160,100,95,65,100|F
290|Nincada|31,45,90,30,30,40|F
291|Ninjask|61,90,45,50,50,160|F
292|Shedinja|35,90,45,30,30,40|B
293|Whismur|64,51,23,51,23,28|B
294|Loudred|84,71,43,71,43,48|B
295|Exploud|104,91,63,91,73,68|B
296|Makuhita|72,60,30,20,30,25|F
297|Hariyama|144,120,60,40,60,50|F
298|Azurill|50,20,40,20,40,20|B
299|Nosepass|30,45,135,45,90,30|B
300|Skitty|50,45,45,35,35,50|F
301|Delcatty|70,65,65,55,55,90|F
302|Sableye|50,75,75,65,65,50|F
303|Mawile|50,85,85,55,55,50|F
304|Aron|50,70,100,40,40,30|F
305|Lairon|60,90,140,50,50,40|F
306|Aggron|70,110,180,60,60,50|F
307|Meditite|30,40,55,40,55,60|B
308|Medicham|60,60,75,60,75,80|B
309|Electrike|40,45,40,65,40,65|E
310|Manectric|70,75,60,105,60,105|E
311|Plusle|60,50,40,85,75,95|E
312|Minun|60,40,50,75,85,95|E
313|Volbeat|65,73,75,47,85,85|F
314|Illumise|65,47,75,73,85,85|E
315|Roselia|50,60,45,100,80,65|B
316|Gulpin|70,43,53,43,53,40|B
317|Swalot|100,73,83,73,83,55|B
318|Carvanha|45,90,20,65,20,65|F
319|Sharpedo|70,120,40,95,40,95|F
320|Wailmer|130,70,35,70,35,60|B
321|Wailord|170,90,45,90,45,60|B
322|Numel|60,60,40,65,45,35|B
323|Camerupt|70,100,70,105,75,40|B
324|Torkoal|70,85,140,85,70,20|B
325|Spoink|60,25,35,70,80,60|E
326|Grumpig|80,45,65,90,110,80|E
327|Spinda|60,60,60,60,60,60|B
328|Trapinch|45,100,45,45,45,10|F
329|Vibrava|50,70,50,50,50,70|F
330|Flygon|80,100,80,80,80,100|F
331|Cacnea|50,85,40,85,40,35|B
332|Cacturne|70,115,60,115,60,55|B
333|Swablu|45,40,60,40,75,50|B
334|Altaria|75,70,90,70,105,80|B
335|Zangoose|73,115,60,60,60,90|F
336|Seviper|73,100,60,100,60,65|B
337|Lunatone|90,55,65,95,85,70|E
338|Solrock|90,95,85,55,65,70|F
339|Barboach|50,48,43,46,41,60|B
340|Whiscash|110,78,73,76,71,60|B
341|Corphish|43,80,65,50,35,35|F
342|Crawdaunt|63,120,85,90,55,55|F
343|Baltoy|40,40,55,40,70,55|B
344|Claydol|60,70,105,70,120,75|B
345|Lileep|66,41,77,61,87,23|E
346|Cradily|86,81,97,81,107,43|B
347|Anorith|45,95,50,40,50,75|F
348|Armaldo|75,125,100,70,80,45|F
349|Feebas|20,15,20,10,55,80|F
350|Milotic|95,60,79,100,125,81|E
351|Castform|70,70,70,70,70,70|B
352|Kecleon|60,90,70,60,120,40|F
353|Shuppet|44,75,35,63,33,45|F
354|Banette|64,115,65,83,63,65|F
355|Duskull|20,40,90,30,90,25|F
356|Dusclops|40,70,130,60,130,25|B
357|Tropius|99,68,83,72,87,51|B
358|Chimecho|75,50,80,95,90,65|E
359|Absol|65,130,60,75,60,75|F
360|Wynaut|95,23,48,23,48,23|B
361|Snorunt|50,50,50,50,50,50|B
362|Glalie|80,80,80,80,80,80|B
363|Spheal|70,40,50,55,50,25|E
364|Sealeo|90,60,70,75,70,45|B
365|Walrein|110,80,90,95,90,65|E
366|Clamperl|35,64,85,74,55,32|E
367|Huntail|55,104,105,94,75,52|B
368|Gorebyss|55,84,105,114,75,52|E
369|Relicanth|100,90,130,45,65,55|F
370|Luvdisc|43,30,55,40,65,97|E
371|Bagon|45,75,60,40,30,50|F
372|Shelgon|65,95,100,60,50,50|F
373|Salamence|95,135,80,110,80,100|F
374|Beldum|40,55,80,35,60,30|F
375|Metang|60,75,100,55,80,50|B
376|Metagross|80,135,130,95,90,70|F
377|Regirock|80,100,200,50,100,50|F
378|Regice|80,50,100,100,200,50|E
379|Registeel|80,75,150,75,150,50|B
380|Latias|80,80,90,110,130,110|E
381|Latios|80,90,80,130,110,110|E
382|Kyogre|100,100,90,150,140,90|E
383|Groudon|100,150,140,100,90,90|F
384|Rayquaza|105,150,90,150,90,95|B
385|Jirachi|100,100,100,100,100,100|B
386|Deoxys|50,150,50,150,50,150|B
387|Turtwig|55,68,64,45,55,31|F
388|Grotle|75,89,85,55,65,36|F
389|Torterra|95,109,105,75,85,56|F
390|Chimchar|44,58,44,58,44,61|B
391|Monferno|64,78,52,78,52,81|B
392|Infernape|76,104,71,104,71,108|B
393|Piplup|53,51,53,61,56,40|E
394|Prinplup|64,66,68,81,76,50|B
395|Empoleon|84,86,88,111,101,60|E
396|Starly|40,55,30,30,30,60|F
397|Staravia|55,75,50,40,40,80|F
398|Staraptor|85,120,70,50,60,100|F
399|Bidoof|59,45,40,35,40,31|F
400|Bibarel|79,85,60,55,60,71|F
401|Kricketot|37,25,41,25,41,25|B
402|Kricketune|77,85,51,55,51,65|F
403|Shinx|45,65,34,40,34,45|F
404|Luxio|60,85,49,60,49,60|B
405|Luxray|80,120,79,95,79,70|F
406|Budew|40,30,35,50,70,55|E
407|Roserade|60,70,65,125,105,90|E
408|Cranidos|67,125,40,30,30,58|F
409|Rampardos|97,165,60,65,50,58|F
410|Shieldon|30,42,118,42,88,30|B
411|Bastiodon|60,52,168,47,138,30|B
412|Burmy|40,29,45,29,45,36|B
413|Wormadam|60,59,85,79,105,36|E
414|Mothim|70,94,50,94,50,66|B
415|Combee|30,30,42,30,42,70|B
416|Vespiquen|70,80,102,80,102,40|B
417|Pachirisu|60,45,70,45,90,95|B
418|Buizel|55,65,35,60,30,85|B
419|Floatzel|85,105,55,85,50,115|F
420|Cherubi|45,35,45,62,53,35|E
421|Cherrim|70,60,70,87,78,85|E
422|Shellos|76,48,48,57,62,34|E
423|Gastrodon|111,83,68,92,82,39|B
424|Ambipom|75,100,66,60,66,115|F
425|Drifloon|90,50,34,60,44,70|E
426|Drifblim|150,80,44,90,54,80|B
427|Buneary|55,66,44,44,56,85|F
428|Lopunny|65,76,84,54,96,105|F
429|Mismagius|60,60,60,105,105,105|E
430|Honchkrow|100,125,52,105,52,71|F
431|Glameow|49,55,42,42,37,85|F
432|Purugly|71,82,64,64,59,112|F
433|Chingling|45,30,50,65,50,45|E
434|Stunky|63,63,47,41,41,74|F
435|Skuntank|103,93,67,71,61,84|F
436|Bronzor|57,24,86,24,86,23|B
437|Bronzong|67,89,116,79,116,33|B
438|Bonsly|50,80,95,10,45,10|F
439|Mime Jr.|20,25,45,70,90,60|E
440|Happiny|100,5,5,15,65,30|E
441|Chatot|76,65,45,92,42,91|E
442|Spiritomb|50,92,108,92,108,35|B
443|Gible|58,70,45,40,45,42|F
444|Gabite|68,90,65,50,55,82|F
445|Garchomp|108,130,95,80,85,102|F
446|Munchlax|135,85,40,40,85,5|F
447|Riolu|40,70,40,35,40,60|F
448|Lucario|70,110,70,115,70,90|B
449|Hippopotas|68,72,78,38,42,32|F
450|Hippowdon|108,112,118,68,72,47|F
451|Skorupi|40,50,90,30,55,65|F
452|Drapion|70,90,110,60,75,95|F
453|Croagunk|48,61,40,61,40,50|B
454|Toxicroak|83,106,65,86,65,85|F
455|Carnivine|74,100,72,90,72,46|B
456|Finneon|49,49,56,49,61,66|B
457|Lumineon|69,69,76,69,86,91|B
458|Mantyke|45,20,50,60,120,50|E
459|Snover|60,62,50,62,60,40|B
460|Abomasnow|90,92,75,92,85,60|B
461|Weavile|70,120,65,45,85,125|F
462|Magnezone|70,70,115,130,90,60|E
463|Lickilicky|110,85,95,80,95,50|B
464|Rhyperior|115,140,130,55,55,40|F
465|Tangrowth|100,100,125,110,50,50|B
466|Electivire|75,123,67,95,85,95|F
467|Magmortar|75,95,67,125,95,83|E
468|Togekiss|85,50,95,120,115,80|E
469|Yanmega|86,76,86,116,56,95|E
470|Leafeon|65,110,130,60,65,95|F
471|Glaceon|65,60,110,130,95,65|E
472|Gliscor|75,95,125,45,75,95|F
473|Mamoswine|110,130,80,70,60,80|F
474|Porygon-Z|85,80,70,135,75,90|E
475|Gallade|68,125,65,65,115,80|F
476|Probopass|60,55,145,75,150,40|E
477|Dusknoir|45,100,135,65,135,45|F
478|Froslass|70,80,70,80,70,110|B
479|Rotom|50,50,77,95,77,91|E
480|Uxie|75,75,130,75,130,95|B
481|Mesprit|80,105,105,105,105,80|B
482|Azelf|75,125,70,125,70,115|B
483|Dialga|100,120,120,150,100,90|E
484|Palkia|90,120,100,150,120,100|E
485|Heatran|91,90,106,130,106,77|E
486|Regigigas|110,160,110,80,110,100|F
487|Giratina|150,100,120,100,120,90|B
488|Cresselia|120,70,110,75,120,85|B
489|Phione|80,80,80,80,80,80|B
490|Manaphy|100,100,100,100,100,100|B
491|Darkrai|70,90,90,135,90,125|E
492|Shaymin|100,100,100,100,100,100|B
493|Arceus|120,120,120,120,120,120|B
494|Victini|100,100,100,100,100,100|B
495|Snivy|45,45,55,45,55,63|B
496|Servine|60,60,75,60,75,83|B
497|Serperior|75,75,95,75,95,113|B
498|Tepig|65,63,45,45,45,45|F
499|Pignite|90,93,55,70,55,55|B
500|Emboar|110,123,65,100,65,65|F
501|Oshawott|55,55,45,63,45,45|B
502|Dewott|75,75,60,83,60,60|B
503|Samurott|95,100,85,108,70,70|B
504|Patrat|45,55,39,35,39,42|F
505|Watchog|60,85,69,60,69,77|F
506|Lillipup|45,60,45,25,45,55|F
507|Herdier|65,80,65,35,65,60|F
508|Stoutland|85,110,90,45,90,80|F
509|Purrloin|41,50,37,50,37,66|B
510|Liepard|64,88,50,88,50,106|B
511|Pansage|50,53,48,53,48,64|B
512|Simisage|75,98,63,98,63,101|B
513|Pansear|50,53,48,53,48,64|B
514|Simisear|75,98,63,98,63,101|B
515|Panpour|50,53,48,53,48,64|B
516|Simipour|75,98,63,98,63,101|B
517|Munna|76,25,45,67,55,24|E
518|Musharna|116,55,85,107,95,29|E
519|Pidove|50,55,50,36,30,43|F
520|Tranquill|62,77,62,50,42,65|F
521|Unfezant|80,115,80,65,55,93|F
522|Blitzle|45,60,32,50,32,76|F
523|Zebstrika|75,100,63,80,63,116|F
524|Roggenrola|55,75,85,25,25,15|F
525|Boldore|70,105,105,50,40,20|B
526|Gigalith|85,135,130,60,80,25|F
527|Woobat|65,45,43,55,43,72|E
528|Swoobat|67,57,55,77,55,114|E
529|Drilbur|60,85,40,30,45,68|F
530|Excadrill|110,135,60,50,65,88|F
531|Audino|103,60,86,60,86,50|B
532|Timburr|75,80,55,25,35,35|F
533|Gurdurr|85,105,85,40,50,40|B
534|Conkeldurr|105,140,95,55,65,45|F
535|Tympole|50,50,40,50,40,64|B
536|Palpitoad|75,65,55,65,55,69|B
537|Seismitoad|105,95,75,85,75,74|B
538|Throh|120,100,85,30,85,45|F
539|Sawk|75,125,75,30,75,85|F
540|Sewaddle|45,53,70,40,60,42|F
541|Swadloon|55,63,90,50,80,42|F
542|Leavanny|75,103,80,70,80,92|F
543|Venipede|30,45,59,30,39,57|F
544|Whirlipede|40,55,99,40,79,47|F
545|Scolipede|60,100,89,55,69,112|F
546|Cottonee|40,27,60,37,50,66|E
547|Whimsicott|60,67,85,77,75,116|B
548|Petilil|45,35,50,70,50,30|E
549|Lilligant|70,60,75,110,75,90|E
550|Basculin|70,92,65,80,55,98|B
551|Sandile|50,72,35,35,35,65|F
552|Krokorok|60,82,45,45,45,74|F
553|Krookodile|95,117,80,65,70,92|F
554|Darumaka|70,90,45,15,45,50|F
555|Darmanitan|105,140,55,30,55,95|F
556|Maractus|75,86,67,106,67,60|E
557|Dwebble|50,65,85,35,35,55|F
558|Crustle|70,105,125,65,75,45|F
559|Scraggy|50,75,70,35,70,48|F
560|Scrafty|65,90,115,45,115,58|F
561|Sigilyph|72,58,80,103,80,97|E
562|Yamask|38,30,85,55,65,30|E
563|Cofagrigus|58,50,145,95,105,30|E
564|Tirtouga|54,78,103,53,45,22|F
565|Carracosta|74,108,133,83,65,32|F
566|Archen|55,112,45,74,45,70|F
567|Archeops|75,140,65,112,65,110|F
568|Trubbish|50,50,62,40,62,65|F
569|Garbodor|80,95,82,60,82,75|F
570|Zorua|40,65,40,80,40,65|E
571|Zoroark|60,105,60,120,60,105|B
572|Minccino|55,50,40,40,40,75|F
573|Cinccino|75,95,60,65,60,115|F
574|Gothita|45,30,50,55,65,45|E
575|Gothorita|60,45,70,75,85,55|E
576|Gothitelle|70,55,95,95,110,65|E
577|Solosis|45,30,40,105,50,20|E
578|Duosion|65,40,50,125,60,30|E
579|Reuniclus|110,65,75,125,85,30|E
580|Ducklett|62,44,50,44,50,55|B
581|Swanna|75,87,63,87,63,98|B
582|Vanillite|36,50,50,65,60,44|E
583|Vanillish|51,65,65,80,75,59|B
584|Vanilluxe|71,95,85,110,95,79|E
585|Deerling|60,60,50,40,50,75|F
586|Sawsbuck|80,100,70,60,70,95|F
587|Emolga|55,75,60,75,60,103|B
588|Karrablast|50,75,45,40,45,60|F
589|Escavalier|70,135,105,60,105,20|F
590|Foongus|69,55,45,55,55,15|B
591|Amoonguss|114,85,70,85,80,30|B
592|Frillish|55,40,50,65,85,40|E
593|Jellicent|100,60,70,85,105,60|E
594|Alomomola|165,75,80,40,45,65|F
595|Joltik|50,47,50,57,50,65|E
596|Galvantula|70,77,60,97,60,108|E
597|Ferroseed|44,50,91,24,86,10|F
598|Ferrothorn|74,94,131,54,116,20|F
599|Klink|40,55,70,45,60,30|F
600|Klang|60,80,95,70,85,50|F
601|Klinklang|60,100,115,70,85,90|F
602|Tynamo|35,55,40,45,40,60|F
603|Eelektrik|65,85,70,75,70,40|B
604|Eelektross|85,115,80,105,80,50|B
605|Elgyem|55,55,55,85,55,30|E
606|Beheeyem|75,75,75,125,95,40|E
607|Litwick|50,30,55,65,55,20|E
608|Lampent|60,40,60,95,60,55|B
609|Chandelure|60,55,90,145,90,80|E
610|Axew|46,87,60,30,40,57|F
611|Fraxure|66,117,70,40,50,67|F
612|Haxorus|76,147,90,60,70,97|F
613|Cubchoo|55,70,40,60,40,40|F
614|Beartic|95,130,80,70,80,50|F
615|Cryogonal|80,50,50,95,135,105|E
616|Shelmet|50,40,85,40,65,25|B
617|Accelgor|80,70,40,100,60,145|E
618|Stunfisk|109,66,84,81,99,32|E
619|Mienfoo|45,85,50,55,50,65|F
620|Mienshao|65,125,60,95,60,105|F
621|Druddigon|77,120,90,60,90,48|F
622|Golett|59,74,50,35,50,35|F
623|Golurk|89,124,80,55,80,55|F
624|Pawniard|45,85,70,40,40,60|F
625|Bisharp|65,125,100,60,70,70|F
626|Bouffalant|95,110,95,40,95,55|F
627|Rufflet|70,83,50,37,50,60|F
628|Braviary|100,123,75,57,75,80|F
629|Vullaby|70,55,75,45,65,60|F
630|Mandibuzz|110,65,105,55,95,80|F
631|Heatmor|85,97,66,105,66,65|B
632|Durant|58,109,112,48,48,109|F
633|Deino|52,65,50,45,50,38|F
634|Zweilous|72,85,70,65,70,58|F
635|Hydreigon|92,105,90,125,90,98|E
636|Larvesta|55,85,55,50,55,60|F
637|Volcarona|85,60,65,135,105,100|E
638|Cobalion|91,90,129,90,72,108|B
639|Terrakion|91,129,90,72,90,108|F
640|Virizion|91,90,72,90,129,108|B
641|Tornadus|79,115,70,125,80,111|B
642|Thundurus|79,115,70,125,80,111|B
643|Reshiram|100,120,100,150,120,90|E
644|Zekrom|100,150,120,120,100,90|F
645|Landorus|89,125,90,115,80,101|B
646|Kyurem|125,130,90,130,90,95|B
647|Keldeo|91,72,90,129,90,108|E
648|Meloetta|100,77,77,128,128,90|E
649|Genesect|71,120,95,120,95,99|B
650|Chespin|56,61,65,48,45,38|F
651|Quilladin|61,78,95,56,58,57|F
652|Chesnaught|88,107,122,74,75,64|F
653|Fennekin|40,45,40,62,60,60|E
654|Braixen|59,59,58,90,70,73|E
655|Delphox|75,69,72,114,100,104|E
656|Froakie|41,56,40,62,44,71|B
657|Frogadier|54,63,52,83,56,97|E
658|Greninja|72,95,67,103,71,122|B
659|Bunnelby|38,36,38,32,36,57|B
660|Diggersby|85,56,77,50,77,78|B
661|Fletchling|45,50,43,40,38,62|F
662|Fletchinder|62,73,55,56,52,84|B
663|Talonflame|78,81,71,74,69,126|B
664|Scatterbug|38,35,40,27,25,35|F
665|Spewpa|45,22,60,27,30,29|B
666|Vivillon|80,52,50,90,50,89|E
667|Litleo|62,50,58,73,54,72|E
668|Pyroar|86,68,72,109,66,106|E
669|Flabebe|44,38,39,61,79,42|E
670|Floette|54,45,47,75,98,52|E
671|Florges|78,65,68,112,154,75|E
672|Skiddo|66,65,48,62,57,52|B
673|Gogoat|123,100,62,97,81,68|B
674|Pancham|67,82,62,46,48,43|F
675|Pangoro|95,124,78,69,71,58|F
676|Furfrou|75,80,60,65,90,102|F
677|Espurr|62,48,54,63,60,68|E
678|Meowstic|74,48,76,83,81,104|E
679|Honedge|45,80,100,35,37,28|F
680|Doublade|59,110,150,45,49,35|F
681|Aegislash|60,50,140,50,140,60|B
682|Spritzee|78,52,60,63,65,23|E
683|Aromatisse|101,72,72,99,89,29|E
684|Swirlix|62,48,66,59,57,49|E
685|Slurpuff|82,80,86,85,75,72|B
686|Inkay|53,54,53,37,46,45|F
687|Malamar|86,92,88,68,75,73|F
688|Binacle|42,52,67,39,56,50|F
689|Barbaracle|72,105,115,54,86,68|F
690|Skrelp|50,60,60,60,60,30|B
691|Dragalge|65,75,90,97,123,44|E
692|Clauncher|50,53,62,58,63,44|B
693|Clawitzer|71,73,88,120,89,59|E
694|Helioptile|44,38,33,61,43,70|E
695|Heliolisk|62,55,52,109,94,109|E
696|Tyrunt|58,89,77,45,45,48|F
697|Tyrantrum|82,121,119,69,59,71|F
698|Amaura|77,59,50,67,63,46|B
699|Aurorus|123,77,72,99,92,58|E
700|Sylveon|95,65,65,110,130,60|E
701|Hawlucha|78,92,75,74,63,118|F
702|Dedenne|67,58,57,81,67,101|E
703|Carbink|50,50,150,50,150,50|B
704|Goomy|45,50,35,55,75,40|B
705|Sliggoo|68,75,53,83,113,60|B
706|Goodra|90,100,70,110,150,80|B
707|Klefki|57,80,91,80,87,75|B
708|Phantump|43,70,48,50,60,38|F
709|Trevenant|85,110,76,65,82,56|F
710|Pumpkaboo|49,66,70,44,55,51|F
711|Gourgeist|65,90,122,58,75,84|F
712|Bergmite|55,69,85,32,35,28|F
713|Avalugg|95,117,184,44,46,28|F
714|Noibat|40,30,35,45,40,55|E
715|Noivern|85,70,80,97,80,123|E
716|Xerneas|126,131,95,131,98,99|B
717|Yveltal|126,131,95,131,98,99|B
718|Zygarde|108,100,121,81,95,95|F
719|Diancie|50,100,150,100,150,50|B
720|Hoopa|80,110,60,150,130,70|E
721|Volcanion|80,110,120,130,90,70|E
722|Rowlet|68,55,55,50,50,42|B
723|Dartrix|78,75,75,70,70,52|B
724|Decidueye|78,107,75,100,100,70|B
725|Litten|45,65,40,60,40,70|B
726|Torracat|65,85,50,80,50,90|B
727|Incineroar|95,115,90,80,90,60|F
728|Popplio|50,54,54,66,56,40|E
729|Brionne|60,69,69,91,81,50|B
730|Primarina|80,74,74,126,116,60|E
731|Pikipek|35,75,30,30,30,65|F
732|Trumbeak|55,85,50,40,50,75|F
733|Toucannon|80,120,75,75,75,60|F
734|Yungoos|48,70,30,30,30,45|F
735|Gumshoos|88,110,60,55,60,45|F
736|Grubbin|47,62,45,55,45,46|B
737|Charjabug|57,82,95,55,75,36|B
738|Vikavolt|77,70,90,145,75,43|E
739|Crabrawler|47,82,57,42,47,63|F
740|Crabominable|97,132,77,62,67,43|F
741|Oricorio|75,70,70,98,70,93|E
742|Cutiefly|40,45,40,55,40,84|E
743|Ribombee|60,55,60,95,70,124|E
744|Rockruff|45,65,40,30,40,60|F
745|Lycanroc|75,115,65,55,65,112|F
746|Wishiwashi|45,20,20,25,25,40|E
747|Mareanie|50,53,62,43,52,45|F
748|Toxapex|50,63,152,53,142,35|F
749|Mudbray|70,100,70,45,55,45|F
750|Mudsdale|100,125,100,55,85,35|F
751|Dewpider|38,40,52,40,72,27|B
752|Araquanid|68,70,92,50,132,42|F
753|Fomantis|40,55,35,50,35,35|B
754|Lurantis|70,105,90,80,90,45|F
755|Morelull|40,35,55,65,75,15|E
756|Shiinotic|60,45,80,90,100,30|E
757|Salandit|48,44,40,71,40,77|E
758|Salazzle|68,64,60,111,60,117|E
759|Stufful|70,75,50,45,50,50|F
760|Bewear|120,125,80,55,60,60|F
761|Bounsweet|42,30,38,30,38,32|B
762|Steenee|52,40,48,40,48,62|B
763|Tsareena|72,120,98,50,98,72|F
764|Comfey|51,52,90,82,110,100|E
765|Oranguru|90,60,80,90,110,60|E
766|Passimian|100,120,90,40,60,80|F
767|Wimpod|25,35,40,20,30,80|F
768|Golisopod|75,125,140,60,90,40|F
769|Sandygast|55,55,80,70,45,15|E
770|Palossand|85,75,110,100,75,35|E
771|Pyukumuku|55,60,130,30,130,5|F
772|Type: Null|95,95,95,95,95,59|B
773|Silvally|95,95,95,95,95,95|B
774|Minior|60,60,100,60,100,60|B
775|Komala|65,115,65,75,95,65|F
776|Turtonator|60,78,135,91,85,36|E
777|Togedemaru|65,98,63,40,73,96|F
778|Mimikyu|55,90,80,50,105,96|F
779|Bruxish|68,105,70,70,70,92|F
780|Drampa|78,60,85,135,91,36|E
781|Dhelmise|70,131,100,86,90,40|F
782|Jangmo-o|45,55,65,45,45,45|F
783|Hakamo-o|55,75,90,65,70,65|B
784|Kommo-o|75,110,125,100,105,85|B
785|Tapu Koko|70,115,85,95,75,130|F
786|Tapu Lele|70,85,75,130,115,95|E
787|Tapu Bulu|70,130,115,85,95,75|F
788|Tapu Fini|70,75,115,95,130,85|E
789|Cosmog|43,29,31,29,31,37|B
790|Cosmoem|43,29,131,29,131,37|B
791|Solgaleo|137,137,107,113,89,97|F
792|Lunala|137,113,89,137,107,97|E
793|Nihilego|109,53,47,127,131,103|E
794|Buzzwole|107,139,139,53,53,79|F
795|Pheromosa|71,137,37,137,37,151|B
796|Xurkitree|83,89,71,173,71,83|E
797|Celesteela|97,101,103,107,101,61|B
798|Kartana|59,181,131,59,31,109|F
799|Guzzlord|223,101,53,97,53,43|B
800|Necrozma|97,107,101,127,89,79|E
801|Magearna|80,95,115,130,115,65|E
802|Marshadow|90,125,80,90,90,125|F
803|Poipole|67,73,67,73,67,73|B
804|Naganadel|73,73,73,127,73,121|E
805|Stakataka|61,131,211,53,101,13|F
806|Blacephalon|53,127,53,151,79,107|E
807|Zeraora|88,112,75,102,80,143|B
808|Meltan|46,65,65,55,35,34|F
809|Melmetal|135,143,143,80,65,34|F
810|Grookey|50,65,50,40,40,65|F
811|Thwackey|70,85,70,55,60,80|F
812|Rillaboom|100,125,90,60,70,85|F
813|Scorbunny|50,71,40,40,40,69|F
814|Raboot|65,86,60,55,60,94|B
815|Cinderace|80,116,75,65,75,119|F
816|Sobble|50,40,40,70,40,70|E
817|Drizzile|65,60,55,95,55,90|E
818|Inteleon|70,85,65,125,65,120|E
819|Skwovet|70,55,55,35,35,25|F
820|Greedent|120,95,95,55,75,20|F
821|Rookidee|38,47,35,33,35,57|F
822|Corvisquire|68,67,55,43,55,77|F
823|Corviknight|98,87,105,53,85,67|F
824|Blipbug|25,20,20,25,45,45|E
825|Dottler|50,35,80,50,90,30|E
826|Orbeetle|60,45,110,80,120,90|E
827|Nickit|40,28,28,47,52,50|E
828|Thievul|70,58,58,87,92,90|E
829|Gossifleur|40,40,60,40,60,10|B
830|Eldegoss|60,50,90,80,120,60|E
831|Wooloo|42,40,55,40,45,48|B
832|Dubwool|72,80,100,60,90,88|F
833|Chewtle|50,64,50,38,38,44|F
834|Drednaw|90,115,90,48,68,74|F
835|Yamper|59,45,50,40,50,26|B
836|Boltund|69,90,60,90,60,121|B
837|Rolycoly|30,40,50,40,50,30|B
838|Carkol|80,60,90,60,70,50|B
839|Coalossal|110,80,120,80,90,30|B
840|Applin|40,40,80,40,40,20|B
841|Flapple|70,110,80,95,60,70|F
842|Appletun|110,85,80,100,80,30|E
843|Silicobra|52,57,75,35,50,46|F
844|Sandaconda|72,107,125,65,70,71|F
845|Cramorant|70,85,55,85,95,85|B
846|Arrokuda|41,63,40,40,30,66|F
847|Barraskewda|61,123,60,60,50,136|F
848|Toxel|40,38,35,54,35,40|E
849|Toxtricity|75,98,70,114,70,75|E
850|Sizzlipede|50,65,45,50,50,45|F
851|Centiskorch|100,115,65,90,90,65|F
852|Clobbopus|50,68,60,50,50,32|F
853|Grapploct|80,118,90,70,80,42|F
854|Sinistea|40,45,45,74,54,50|E
855|Polteageist|60,65,65,134,114,70|E
856|Hatenna|42,30,45,56,53,39|E
857|Hattrem|57,40,65,86,73,49|E
858|Hatterene|57,90,95,136,103,29|E
859|Impidimp|45,45,30,55,40,50|E
860|Morgrem|65,60,45,75,55,70|B
861|Grimmsnarl|95,120,65,95,75,60|F
862|Obstagoon|93,90,101,60,81,95|F
863|Perrserker|70,110,100,50,60,50|F
864|Cursola|60,95,50,145,130,30|E
865|Sirfetch'd|62,135,95,68,82,65|F
866|Mr. Rime|80,85,75,110,100,70|E
867|Runerigus|58,95,145,50,105,30|F
868|Milcery|45,40,40,50,61,34|E
869|Alcremie|65,60,75,110,121,64|E
870|Falinks|65,100,100,70,60,75|F
871|Pincurchin|48,101,95,91,85,15|B
872|Snom|30,25,35,45,30,20|E
873|Frosmoth|70,65,60,125,90,65|E
874|Stonjourner|100,125,135,20,20,70|F
875|Eiscue|75,80,110,65,90,50|F
876|Indeedee|60,65,55,105,95,95|E
877|Morpeko|58,95,58,70,58,97|F
878|Cufant|72,80,49,40,49,40|F
879|Copperajah|122,130,69,80,69,30|F
880|Dracozolt|90,100,90,80,70,75|F
881|Arctozolt|90,100,90,90,80,55|B
882|Dracovish|90,90,100,70,80,75|F
883|Arctovish|90,90,100,80,90,55|B
884|Duraludon|70,95,115,120,50,85|E
885|Dreepy|28,60,30,40,30,82|F
886|Drakloak|68,80,50,60,50,102|F
887|Dragapult|88,120,75,100,75,142|F
888|Zacian|92,120,115,80,115,138|F
889|Zamazenta|92,120,115,80,115,138|F
890|Eternatus|140,85,95,145,95,130|E
891|Kubfu|60,90,60,53,50,72|F
892|Urshifu|100,130,100,63,60,97|F
893|Zarude|105,120,105,70,95,105|F
894|Regieleki|80,100,50,100,50,200|B
895|Regidrago|200,100,50,100,50,80|B
896|Glastrier|100,145,130,65,110,30|F
897|Spectrier|100,65,60,145,80,130|E
898|Calyrex|100,80,80,80,80,80|B
899|Wyrdeer|103,105,72,105,75,65|B
900|Kleavor|70,135,95,45,70,85|F
901|Ursaluna|130,140,105,45,80,50|F
902|Basculegion|120,112,65,80,75,78|F
903|Sneasler|80,130,60,40,80,120|F
904|Overqwil|85,115,95,65,65,85|F
905|Enamorus|74,115,70,135,80,106|E
906|Sprigatito|40,61,54,45,45,65|F
907|Floragato|61,80,63,60,63,83|F
908|Meowscarada|76,110,70,81,70,123|F
909|Fuecoco|67,45,59,63,40,36|E
910|Crocalor|81,55,78,90,58,49|E
911|Skeledirge|104,75,100,110,75,66|E
912|Quaxly|55,65,45,50,45,50|F
913|Quaxwell|70,85,65,65,60,65|F
914|Quaquaval|85,120,80,85,75,85|F
915|Lechonk|54,45,40,35,45,35|F
916|Oinkologne|110,100,75,59,80,65|F
917|Tarountula|35,41,45,29,40,20|F
918|Spidops|60,79,92,52,86,35|F
919|Nymble|33,46,40,21,25,45|F
920|Lokix|71,102,78,52,55,92|F
921|Pawmi|45,50,20,40,25,60|F
922|Pawmo|60,75,40,50,40,85|B
923|Pawmot|70,115,70,70,60,105|F
924|Tandemaus|50,50,45,40,45,75|F
925|Maushold|74,75,70,65,75,111|F
926|Fidough|37,55,70,30,55,65|F
927|Dachsbun|57,80,115,50,80,95|F
928|Smoliv|41,35,45,58,51,30|E
929|Dolliv|52,53,60,78,78,33|B
930|Arboliva|78,69,90,125,109,39|E
931|Squawkabilly|82,96,51,45,51,92|F
932|Nacli|55,55,75,35,35,25|F
933|Naclstack|60,60,100,35,65,35|F
934|Garganacl|100,100,130,45,90,35|F
935|Charcadet|40,50,40,50,40,35|B
936|Armarouge|85,60,100,125,80,75|E
937|Ceruledge|75,125,80,60,100,85|F
938|Tadbulb|61,31,41,59,35,45|E
939|Bellibolt|109,64,91,103,83,45|E
940|Wattrel|40,40,35,55,40,70|E
941|Kilowattrel|70,70,60,105,60,125|E
942|Maschiff|60,78,60,40,51,51|F
943|Mabosstiff|80,120,90,60,70,85|F
944|Shroodle|40,65,35,40,35,75|F
945|Grafaiai|63,95,65,80,72,110|F
946|Bramblin|40,65,30,45,35,60|F
947|Brambleghast|55,115,70,80,70,90|F
948|Toedscool|40,40,35,50,100,70|E
949|Toedscruel|80,70,65,80,120,100|B
950|Klawf|70,100,115,35,55,75|F
951|Capsakid|50,62,40,62,40,50|B
952|Scovillain|65,108,65,108,65,75|B
953|Rellor|41,50,60,31,58,30|F
954|Rabsca|75,50,85,115,100,45|E
955|Flittle|30,35,30,55,30,75|E
956|Espathra|95,60,60,101,60,105|E
957|Tinkatink|50,45,45,35,64,58|F
958|Tinkatuff|65,55,55,45,82,78|B
959|Tinkaton|85,75,77,70,105,94|B
960|Wiglett|10,55,25,35,25,95|F
961|Wugtrio|35,100,50,50,70,120|F
962|Bombirdier|70,103,85,60,85,82|F
963|Finizen|70,45,40,45,40,75|B
964|Palafin|100,70,72,53,62,100|F
965|Varoom|45,70,63,30,45,47|F
966|Revavroom|80,119,90,54,67,90|F
967|Cyclizar|70,95,65,85,65,121|B
968|Orthworm|70,85,145,60,55,65|F
969|Glimmet|48,35,42,105,60,60|E
970|Glimmora|83,55,90,130,81,86|E
971|Greavard|50,61,60,30,55,34|F
972|Houndstone|72,101,100,50,97,68|F
973|Flamigo|82,115,74,75,64,90|F
974|Cetoddle|108,68,45,30,40,43|F
975|Cetitan|170,113,65,45,55,73|F
976|Veluza|90,102,73,78,65,70|F
977|Dondozo|150,100,115,65,65,35|F
978|Tatsugiri|68,50,60,120,95,82|E
979|Annihilape|110,115,80,50,90,90|F
980|Clodsire|130,75,60,45,100,20|F
981|Farigiraf|120,90,70,110,70,60|E
982|Dudunsparce|125,100,80,85,75,55|F
983|Kingambit|100,135,120,60,85,50|F
984|Great Tusk|115,131,131,53,53,87|F
985|Scream Tail|115,65,99,65,115,111|B
986|Brute Bonnet|111,127,99,79,99,55|F
987|Flutter Mane|55,55,55,135,135,135|E
988|Slither Wing|85,135,79,85,105,81|F
989|Sandy Shocks|85,81,97,121,85,101|E
990|Iron Treads|90,112,120,72,70,106|F
991|Iron Bundle|56,80,114,124,60,136|E
992|Iron Hands|154,140,108,50,68,50|F
993|Iron Jugulis|94,80,86,122,80,108|E
994|Iron Moth|80,70,60,140,110,110|E
995|Iron Thorns|100,134,110,70,84,72|F
996|Frigibax|65,75,45,35,45,55|F
997|Arctibax|90,95,66,45,65,62|F
998|Baxcalibur|115,145,92,75,86,87|F
999|Gimmighoul|45,30,70,75,70,10|E
1000|Gholdengo|87,60,95,133,91,84|E
1001|Wo-Chien|85,85,100,95,135,70|B
1002|Chien-Pao|80,120,80,90,65,135|F
1003|Ting-Lu|155,110,125,55,80,45|F
1004|Chi-Yu|55,80,80,135,120,100|E
1005|Roaring Moon|105,139,71,55,101,119|F
1006|Iron Valiant|74,130,90,120,60,116|B
1007|Koraidon|100,135,115,85,100,135|F
1008|Miraidon|100,85,100,135,115,135|E
1009|Walking Wake|99,83,91,125,83,109|E
1010|Iron Leaves|90,130,88,70,108,104|F
1011|Dipplin|80,80,110,95,80,40|E
1012|Poltchageist|40,45,45,74,54,50|E
1013|Sinistcha|71,60,106,121,80,70|E
1014|Okidogi|88,128,115,58,86,80|F
1015|Munkidori|88,75,66,130,90,106|E
1016|Fezandipiti|88,91,82,70,125,99|F
1017|Ogerpon|80,120,84,60,96,110|F
1018|Archaludon|90,105,130,125,65,85|E
1019|Hydrapple|106,80,110,120,80,44|E
1020|Gouging Fire|105,115,121,65,93,91|F
1021|Raging Bolt|125,73,91,137,89,75|E
1022|Iron Boulder|90,120,80,68,108,124|F
1023|Iron Crown|90,72,100,122,108,98|E
1024|Terapagos|90,65,85,65,85,60|B
1025|Pecharunt|88,88,160,88,88,88|B
1479|Mow Rotom|50,65,107,105,107,86|E
2001|Brave Blastoise|79,83,100,85,105,78|B
2002|Tribal Feraligatr|85,105,100,79,83,78|F
2003|Ancient Meganium|80,82,100,83,100,80|B
2004|Brave Venusaur|80,82,83,100,100,80|E
2005|War Heracross|80,125,75,40,95,85|F
2006|Furious Scyther|70,110,80,55,80,105|F
2007|Enigmatic Girafarig|70,80,65,90,65,85|B
2008|Charged Raichu|60,90,55,90,80,110|B
2009|Furious Ampharos|90,75,85,115,90,55|E
2010|Magnetic Electabuzz|65,83,57,95,85,105|B
2011|Ancient Dragonair|61,84,65,70,70,70|B
2012|Evil Cloyster|50,95,180,85,45,70|B
2013|Freezing Dewgong|90,70,80,70,95,70|B
2014|Psy Jynx|65,50,35,115,95,95|E
2015|Heavy Piloswine|100,100,80,60,60,50|B
2016|Milch-Miltank|95,80,105,40,70,100|F
2017|Roll Donphan|90,120,120,60,60,50|F
2018|Furious Sandslash|75,100,110,45,55,65|F
2019|Hard Golem|80,120,130,55,65,45|F
2020|Brute Rhydon|105,130,120,45,45,40|F
2021|Brave Charizard|78,84,78,109,85,100|E
2022|Enraged Typhlosion|78,84,78,109,85,100|E
2023|Brave Nidoking|81,102,77,85,75,85|F
2024|Brave Nidoqueen|90,92,87,75,85,76|F
2025|Dark Crobat|85,90,80,70,80,130|F
2026|Trickmaster Gengar|60,65,60,130,75,110|E
2027|Banshee Misdreavus|60,60,60,85,85,85|E
2028|Taekwondo Hitmonchan|50,105,79,35,110,76|F
2029|Taekwondo Hitmonlee|50,120,53,35,110,87|F
2030|Taekwondo Hitmontop|50,95,95,35,110,70|F
2031|Brave Arcanine|90,110,80,100,80,95|B
2032|Furious Magmar|65,95,57,100,85,93|B
2033|Ancient Pupitar|70,84,70,65,70,51|F
2034|Brave Steelix|75,85,200,55,65,30|F
2035|Furious Wigglytuff|140,70,45,85,50,45|E
2036|Ancient Xatu|65,75,70,95,70,95|E
2037|Brave Alakazam|55,50,45,135,95,120|E
2038|Ancient Hypno|85,73,70,73,115,67|B
2039|Furious Gyarados|95,125,79,60,100,81|F
2040|Brave Mantine|85,40,70,80,140,70|E
2041|Ancient Pinsir|65,125,100,55,70,85|F
2042|Brave Clefable|95,70,73,95,90,60|E
2043|Ancient Granbull|90,120,75,60,60,45|F
2044|Furious Skarmory|65,80,140,40,70,70|F
2045|Brave Noctowl|100,50,50,86,96,70|E
2046|Furious Pidgeot|83,80,75,70,70,101|B
2047|Ancient Marowak|60,80,110,50,80,45|F
2048|Brave Tyranitar|100,134,110,95,100,61|F
2049|Brave Aerodactyl|80,105,65,60,75,130|F
2050|Furious Scizor|70,130,100,55,80,65|F
2051|Ancient Dragonite|91,134,95,100,100,80|F
2052|Furious Whimsicott|60,67,85,77,75,116|B
2053|Magma Magcargo|60,50,120,90,80,30|E
2054|Toxic Toxicroak|83,106,65,86,65,85|F
2055|Psy Exeggutor|95,95,85,125,75,55|E
2056|Banshee Mismagius|60,60,60,105,105,105|E
2057|Freezing Aurorus|123,77,72,99,92,58|E
2058|War Scrafty|65,90,115,45,115,58|F
3003|Mega Venusaur|80,100,123,122,120,80|E
3006|Mega Charizard Y|78,104,78,159,115,100|E
3009|Mega Blastoise|79,103,120,135,115,78|E
3015|Mega Beedrill|65,150,40,15,80,145|F
3018|Mega Pidgeot|83,80,80,135,80,121|E
3026|Mega Raichu Y|60,100,55,160,80,130|E
3036|Mega Clefable|95,80,93,135,110,70|E
3065|Mega Alakazam|55,50,65,175,105,150|E
3071|Mega Victreebel|80,125,85,135,95,70|B
3080|Mega Slowbro|95,75,180,130,80,30|E
3094|Mega Gengar|60,65,80,170,95,130|E
3115|Mega Kangaskhan|105,125,100,60,100,100|F
3121|Mega Starmie|60,140,105,130,105,120|B
3127|Mega Pinsir|65,155,120,65,90,105|F
3130|Mega Gyarados|95,155,109,70,130,81|F
3142|Mega Aerodactyl|80,135,85,70,95,150|F
3149|Mega Dragonite|91,124,115,145,125,100|B
3150|Mega Mewtwo Y|106,150,70,194,120,140|E
3154|Mega Meganium|80,92,115,143,115,80|E
3160|Mega Feraligatr|85,160,125,89,93,78|F
3181|Mega Ampharos|90,95,105,165,110,45|E
3208|Mega Steelix|75,125,230,55,95,30|F
3212|Mega Scizor|70,150,140,65,100,75|F
3214|Mega Heracross|80,185,115,40,105,75|F
3227|Mega Skarmory|65,140,110,40,100,110|F
3229|Mega Houndoom|75,90,90,140,90,115|E
3248|Mega Tyranitar|100,164,150,95,120,71|F
3254|Mega Sceptile|70,110,75,145,85,145|E
3257|Mega Blaziken|80,160,80,130,80,100|F
3260|Mega Swampert|100,150,110,95,110,70|F
3282|Mega Gardevoir|68,85,65,165,135,100|E
3302|Mega Sableye|50,85,125,85,115,20|B
3303|Mega Mawile|50,105,125,55,95,50|F
3306|Mega Aggron|70,140,230,60,80,50|F
3308|Mega Medicham|60,100,85,80,85,100|F
3310|Mega Manectric|70,75,80,135,80,135|E
3319|Mega Sharpedo|70,140,70,110,65,105|F
3323|Mega Camerupt|70,120,100,145,105,20|E
3334|Mega Altaria|75,110,110,110,105,80|B
3354|Mega Banette|64,165,75,93,83,75|F
3358|Mega Chimecho|75,50,110,135,120,65|E
3359|Mega Absol|65,150,60,115,60,115|F
3362|Mega Glalie|80,120,80,120,80,100|B
3373|Mega Salamence|95,145,130,120,90,120|F
3376|Mega Metagross|80,145,150,105,110,110|F
3380|Mega Latias|80,100,120,140,150,110|E
3381|Mega Latios|80,130,100,160,120,110|E
3382|Primal Kyogre|100,150,90,180,160,90|E
3383|Primal Groudon|100,180,160,150,90,90|F
3384|Mega Rayquaza|105,180,100,180,100,115|B
3398|Mega Staraptor|85,140,100,60,90,110|F
3428|Mega Lopunny|65,136,94,54,96,135|F
3445|Mega Garchomp|108,170,115,120,95,92|F
3448|Mega Lucario|70,145,88,140,70,112|F
3460|Mega Abomasnow|90,132,105,132,105,30|B
3475|Mega Gallade|68,165,95,65,115,110|F
3478|Mega Froslass|70,80,70,140,100,120|E
3485|Mega Heatran|91,120,106,175,141,67|E
3491|Mega Darkrai|70,120,130,165,130,85|E
3500|Mega Emboar|110,148,75,110,110,75|F
3530|Mega Excadrill|110,165,100,65,65,103|F
3531|Mega Audino|103,60,126,80,126,50|E
3545|Mega Scolipede|60,140,149,75,99,62|F
3560|Mega Scrafty|65,130,135,55,135,68|F
3604|Mega Eelektross|85,145,80,135,90,80|B
3609|Mega Chandelure|60,75,110,175,110,90|E
3623|Mega Golurk|89,159,105,70,105,55|F
3652|Mega Chesnaught|88,137,172,74,115,44|F
3655|Mega Delphox|75,69,72,159,125,134|E
3658|Mega Greninja|72,125,77,133,81,142|B
3668|Mega Pyroar|86,88,92,129,86,126|E
3670|Mega Floette|74,85,87,155,148,102|E
3678|Mega Meowstic|74,48,76,143,101,124|E
3687|Mega Malamar|86,102,88,98,120,88|B
3689|Mega Barbaracle|72,140,130,64,106,88|F
3691|Mega Dragalge|65,85,105,132,163,44|E
3701|Mega Hawlucha|78,137,100,74,93,118|F
3718|Mega Zygarde|216,70,91,216,85,100|E
3719|Mega Diancie|50,160,110,160,110,110|B
3740|Mega Crabominable|97,157,122,62,107,33|F
3768|Mega Golisopod|75,150,175,70,120,40|F
3780|Mega Drampa|78,85,110,160,116,36|E
3801|Mega Magearna|80,125,115,170,115,95|E
3807|Mega Zeraora|88,157,75,147,80,153|B
3870|Mega Falinks|65,135,135,70,65,100|F
3952|Mega Scovillain|65,138,85,138,85,75|B
3970|Mega Glimmora|83,90,105,150,96,101|E
3978|Mega Tatsugiri|68,65,90,135,125,92|E
3998|Mega Baxcalibur|115,175,117,105,101,87|F
4019|Alolan Rattata|30,56,35,25,35,72|F
4020|Alolan Raticate|75,71,70,40,80,77|F
4026|Alolan Raichu|60,85,50,95,85,110|B
4027|Alolan Sandshrew|50,75,90,10,35,40|F
4028|Alolan Sandslash|75,100,120,25,65,65|F
4037|Alolan Vulpix|38,41,40,50,65,65|E
4038|Alolan Ninetales|73,67,75,81,100,109|E
4050|Alolan Diglett|10,55,30,35,45,90|F
4051|Alolan Dugtrio|35,100,60,50,70,110|F
4052|Alolan Meowth|40,35,35,50,40,90|E
4053|Alolan Persian|65,60,60,75,65,115|E
4074|Alolan Geodude|40,80,100,30,30,20|F
4075|Alolan Graveler|55,95,115,45,45,35|F
4076|Alolan Golem|80,120,130,55,65,45|F
4088|Alolan Grimer|80,80,50,40,50,25|F
4089|Alolan Muk|105,105,75,65,100,50|F
4103|Alolan Exeggutor|95,105,85,125,75,45|E
4105|Alolan Marowak|60,80,110,50,80,45|F
5052|Galarian Meowth|50,65,55,40,40,40|F
5077|Galarian Ponyta|50,85,55,65,65,90|F
5078|Galarian Rapidash|65,100,70,80,80,105|F
5079|Galarian Slowpoke|90,65,65,40,40,15|F
5080|Galarian Slowbro|95,100,95,100,70,30|B
5083|Galarian Farfetch'd|52,95,55,58,62,55|F
5110|Galarian Weezing|65,90,120,85,70,60|B
5122|Galarian Mr. Mime|50,65,65,90,90,100|E
5144|Galarian Articuno|90,85,85,125,100,95|E
5145|Galarian Zapdos|90,125,90,85,90,100|F
5146|Galarian Moltres|90,85,90,100,125,90|E
5199|Galarian Slowking|95,65,80,110,110,30|E
5222|Galarian Corsola|60,55,100,65,100,30|E
5263|Galarian Zigzagoon|38,30,41,30,41,60|B
5264|Galarian Linoone|78,70,61,50,61,100|F
5554|Galarian Darumaka|70,90,45,15,45,50|F
5555|Galarian Darmanitan|105,140,55,30,55,95|F
5562|Galarian Yamask|38,55,85,30,65,30|F
5618|Galarian Stunfisk|109,81,99,66,84,32|F
6058|Hisuian Growlithe|60,75,45,65,50,55|F
6059|Hisuian Arcanine|95,115,80,95,80,90|F
6100|Hisuian Voltorb|40,30,50,55,55,100|E
6101|Hisuian Electrode|60,50,70,80,80,150|E
6157|Hisuian Typhlosion|73,84,78,119,85,95|E
6211|Hisuian Qwilfish|65,95,85,55,55,85|F
6215|Hisuian Sneasel|55,95,55,35,75,115|F
6503|Hisuian Samurott|90,108,80,100,65,85|B
6549|Hisuian Lilligant|70,105,75,50,75,105|F
6570|Hisuian Zorua|35,60,40,85,40,70|E
6571|Hisuian Zoroark|55,100,60,125,60,110|E
6628|Hisuian Braviary|110,83,70,112,70,65|E
6705|Hisuian Sliggoo|58,75,83,83,113,40|B
6706|Hisuian Goodra|80,100,100,110,150,60|B
6713|Hisuian Avalugg|95,127,184,34,36,38|F
6724|Hisuian Decidueye|88,112,80,95,95,60|F
7128|Paldean Tauros|75,110,105,30,70,100|F
7194|Paldean Wooper|55,45,45,25,25,15|F
8017|Ogerpon Hearthflame|80,120,84,60,96,110|F
8128|Paldean Tauros Blaze|75,110,105,30,70,100|F
8351|Castform Rainy|70,70,70,70,70,70|B
8386|Deoxys Attack|50,180,20,180,20,150|B
8413|Wormadam Sandy|60,79,105,59,85,36|F
8479|Heat Rotom|50,65,107,105,107,86|E
8483|Dialga Origin|100,100,120,150,120,90|E
8484|Palkia Origin|90,100,100,150,120,120|E
8487|Giratina Origin|150,120,100,120,100,90|B
8492|Shaymin Sky|100,103,75,120,75,127|E
8555|Darmanitan Zen|105,30,105,140,105,55|E
8641|Tornadus Therian|79,100,80,110,90,121|B
8642|Thundurus Therian|79,105,70,145,80,101|E
8645|Landorus Therian|89,145,90,105,80,91|F
8646|White Kyurem|125,120,90,170,100,95|E
8647|Keldeo Resolute|91,72,90,129,90,108|E
8648|Meloetta Pirouette|100,128,90,77,77,128|F
8681|Aegislash Blade|60,140,50,140,50,60|B
8718|Zygarde 10%|54,100,71,61,85,115|F
8720|Hoopa Unbound|80,160,60,170,130,80|B
8741|Oricorio Pom-Pom|75,70,70,98,70,93|E
8745|Lycanroc Midnight|85,115,75,55,75,82|F
8746|Wishiwashi School|45,140,130,140,135,30|B
8774|Minior Core|60,100,60,100,60,120|B
8800|Necrozma Dawn Wings|97,113,109,157,127,77|E
8888|Zacian Crowned|92,150,115,80,115,148|F
8889|Zamazenta Crowned|92,120,140,80,140,128|F
8898|Calyrex Ice Rider|100,165,150,85,130,50|F
8901|Bloodmoon Ursaluna|113,70,120,135,65,52|E
8902|Basculegion Female|120,92,65,100,75,78|B
8905|Enamorus Therian|74,115,110,135,100,46|E
8964|Palafin Hero|100,160,97,106,87,100|F
9006|Mega Charizard X|78,130,111,130,85,100|B
9017|Ogerpon Wellspring|80,120,84,60,96,110|F
9026|Mega Raichu X|60,135,95,90,95,110|F
9128|Paldean Tauros Aqua|75,110,105,30,70,100|F
9150|Mega Mewtwo X|106,190,100,154,100,130|F
9351|Castform Snowy|70,70,70,70,70,70|B
9359|Mega Absol Z|65,154,60,75,60,151|F
9386|Deoxys Defense|50,70,160,70,160,90|B
9413|Wormadam Trash|60,69,95,69,95,36|B
9445|Mega Garchomp Z|108,130,85,141,85,151|B
9448|Mega Lucario Z|70,100,70,164,70,151|E
9479|Wash Rotom|50,65,107,105,107,86|E
9555|Galarian Darmanitan Zen|105,160,55,30,55,135|F
9646|Black Kyurem|125,170,100,120,90,95|F
9718|Zygarde Complete|216,100,121,91,95,85|B
9741|Oricorio Pa'u|75,70,70,98,70,93|E
9745|Lycanroc Dusk|75,117,65,55,65,110|F
9800|Necrozma Dusk Mane|97,157,127,113,109,77|F
9898|Calyrex Shadow Rider|100,85,80,165,100,150|E
11351|Castform Sunny|70,70,70,70,70,70|B
11386|Deoxys Speed|50,95,90,95,90,180|B
11479|Frost Rotom|50,65,107,105,107,86|E
11741|Oricorio Sensu|75,70,70,98,70,93|E
12017|Ogerpon Cornerstone|80,120,84,60,96,110|F
12479|Fan Rotom|50,65,107,105,107,86|E`;
  // ==POKEDEX-END==

  // Pokedex do jogo (stats base + pool de golpes por especie), indexada por dex e por nome.
  const POKEDEX = new Map();
  const POKEDEX_BY_NAME = new Map();
  for (const line of POKEDEX_RAW.split('\n')) {
    const p = line.split('|');
    if (p.length < 4) continue;
    const st = p[2].split(',').map(Number);
    const e = { dex: Number(p[0]), nome: p[1], hp: st[0], atk: st[1], def: st[2], spa: st[3], sdf: st[4], spe: st[5], pool: p[3] };
    // TANK: ataque base baixo frente a HP/DEF/SP.DEF e bulk alto (ex.: Chansey, Toxapex, Skarmory).
    // Nesses o IV de ataque quase nao importa; valem os IVs defensivos.
    const off = e.pool === 'F' ? e.atk : e.pool === 'E' ? e.spa : Math.max(e.atk, e.spa);
    const bulk = (e.hp + e.def + e.sdf) / 3;
    e.tank = bulk >= TANK_MIN_BULK && off / bulk <= TANK_MAX_OFF_RATIO;
    POKEDEX.set(e.dex, e);
    POKEDEX_BY_NAME.set(e.nome.toLowerCase(), e);
  }
  const dexMiss = new Set();
  // Busca por speciesId e confirma pelo nome (evita usar stats de outra especie se o id nao for o dex)
  function dexInfo(f) {
    const nm = (f.nome || '').toLowerCase();
    const byId = POKEDEX.get(Number(f.speciesId));
    if (byId && (!nm || byId.nome.toLowerCase() === nm)) return byId;
    const byName = nm ? POKEDEX_BY_NAME.get(nm) : null;
    if (byName) return byName;
    const key = f.speciesId + '/' + f.nome;
    if (!dexMiss.has(key)) {
      dexMiss.add(key);
      console.log('[PI] pokedex: sem correspondencia para', key, '(usando inferencia pelos stats)');
    }
    return null;
  }

  // Perfil de ataque: pela pokedex quando a especie e conhecida; senao inferido pela BASE desfazendo a formula.
  const POT_MULT = { 1: 1, 2: 1.05, 3: 1.1, 4: 1.25, 5: 2 };
  const MISTO_BASE_RATIO = 0.8; // base menor/base maior >= isso => misto

  // Recupera a base (+refino) de ATK e SP.ATK desfazendo a formula do jogo:
  // stat = (base + 2*IV) * (nivel/100) * qualidade^0.8 * potencia * shiny
  // Assim o IV nao contamina a classificacao (ex.: Venomoth shiny tem ATK ~ SP.ATK so porque o IV de ATK e alto).
  function inferBaseAtk(f) {
    if (!f.ivs || !f.stats) return null;
    const m =
      ((f.level || 0) / 100) *
      Math.pow(f.quality || 1, 0.8) *
      (POT_MULT[f.potencia] || 1) *
      (f.shiny ? 3 : 1) *
      (isLegendary(f) ? 4 : 1);
    if (!(m > 0)) return null;
    // refino soma na base antes dos multiplicadores; se o payload trouxer por stat, desconta
    const rf = f.refino && typeof f.refino === 'object' ? f.refino : {};
    const a = (f.stats.atk || 0) / m - 2 * (f.ivs.atk || 0) - (Number(rf.atk) || 0);
    const s = (f.stats.spAtk || 0) / m - 2 * (f.ivs.spAtk || 0) - (Number(rf.spAtk) || 0);
    if (a <= 0 || s <= 0) return null; // ex.: lendario (x4) ou dado estranho -> cai no fallback
    return { a, s };
  }

  function getAttackProfile(f) {
    const known = !!(f.ivs && f.stats);
    const atkStat = (f.stats && f.stats.atk) || 0;
    const spAtkStat = (f.stats && f.stats.spAtk) || 0;
    const atkIv = (f.ivs && f.ivs.atk) || 0;
    const spAtkIv = (f.ivs && f.ivs.spAtk) || 0;
    const dx = dexInfo(f);
    const base = { atkIv, spAtkIv, known, tank: !!(dx && dx.tank), dex: dx };

    if (dx) {
      // Pool de golpes define o modo; so decide pela base quando a especie tem golpes fisicos E especiais
      if (dx.pool === 'F') return Object.assign({ mode: 'FISICO', src: 'dex' }, base);
      if (dx.pool === 'E') return Object.assign({ mode: 'ESPECIAL', src: 'dex' }, base);
      const r = Math.min(dx.atk, dx.spa) / Math.max(dx.atk, dx.spa);
      if (r >= MISTO_BASE_RATIO) return Object.assign({ mode: 'MISTO', src: 'dex' }, base);
      return Object.assign({ mode: dx.atk >= dx.spa ? 'FISICO' : 'ESPECIAL', src: 'dex' }, base);
    }

    const b = inferBaseAtk(f);
    if (b) {
      const r = Math.min(b.a, b.s) / Math.max(b.a, b.s);
      if (r >= MISTO_BASE_RATIO) return Object.assign({ mode: 'MISTO', src: 'base' }, base);
      return Object.assign({ mode: b.a >= b.s ? 'FISICO' : 'ESPECIAL', src: 'base' }, base);
    }

    // Fallback: razao dos stats atuais (menos confiavel, o IV influencia)
    const ratio =
      Math.max(atkStat, spAtkStat) > 0
        ? Math.min(atkStat, spAtkStat) / Math.max(atkStat, spAtkStat)
        : 0;
    if (ratio >= 0.85) return Object.assign({ mode: 'MISTO', src: 'stats' }, base);
    if (atkStat >= spAtkStat) return Object.assign({ mode: 'FISICO', src: 'stats' }, base);
    return Object.assign({ mode: 'ESPECIAL', src: 'stats' }, base);
  }

  // ---- Regras do jogo (documentacao oficial) usadas para fatos calculados e avisos ----
  const CONF_STRONG = 65; // abaixo disso (e >= 40) o veredito de preco exige desvio maior
  const IV_HOLE = 5; // IV de HP/DEF/SP.DEF <= isso = buraco defensivo
  const IV_LOW = 12; // IV sorteado uniforme 1-32: abaixo de 12 = ~34% mais baixos

  // [min, max, chance %, rotulo] — tabela de qualidade do jogo (a faixa 1.6-1.7 nao existe no sorteio)
  const QUALITY_BANDS = [
    [0.8, 0.9, 5, 'Fraca'],
    [0.9, 1.0, 5, 'Fraca'],
    [1.0, 1.1, 34, 'Comum'],
    [1.1, 1.2, 20, 'Incomum'],
    [1.2, 1.3, 10, 'Incomum'],
    [1.3, 1.4, 10, 'Rara'],
    [1.4, 1.5, 10, 'Rara'],
    [1.5, 1.6, 5, 'Epica'],
    [1.7, 1.8, 0.67, 'Lendaria'],
  ];

  // Rotulo da faixa e percentil (% de nascimentos piores). Ex.: 1.042 => Comum, 24%
  function qualityInfo(q) {
    if (!(q > 0)) return null;
    let cum = 0;
    let label = 'Fraca';
    for (const [lo, hi, pct, lab] of QUALITY_BANDS) {
      if (q >= hi) {
        cum += pct;
        label = lab;
      } else if (q >= lo) {
        return { pct: cum + (pct * (q - lo)) / (hi - lo), label: lab };
      } else {
        break; // caiu na faixa vazia 1.6-1.7
      }
    }
    return { pct: Math.min(cum, 99.7), label };
  }

  // Efeito do Speed (regras do jogo): o NUMERO do stat SPD nao entra no dano, mas
  //  - Investida: 2,0 s - 0,01 s por ponto de IV de SPD (piso 0,4 s)
  //  - recarga dos golpes: potencial(Speed base) x IV/32, com potencial = base/20 (ate 120) ou 6 + (base-120)/40 (teto 7%)
  // O Speed base e recuperado desfazendo a formula (SPD usa qualidade^0.95; SPD nao refina).
  function speedInfo(f) {
    const iv = f.ivs && f.ivs.speed;
    if (iv == null) return null;
    const out = { iv, investida: Math.max(0.4, 2 - 0.01 * iv) };
    const stat = f.stats && f.stats.speed;
    const dx = dexInfo(f);
    if (dx && dx.spe > 0) {
      // Speed base exato da pokedex
      const pot = dx.spe <= 120 ? dx.spe / 20 : Math.min(7, 6 + (dx.spe - 120) / 40);
      out.base = dx.spe;
      out.pot = pot;
      out.desc = (pot * iv) / 32;
    } else if (stat != null) {
      const m =
        ((f.level || 0) / 100) *
        Math.pow(f.quality || 1, 0.95) *
        (POT_MULT[f.potencia] || 1) *
        (f.shiny ? 3 : 1) *
        (isLegendary(f) ? 4 : 1);
      const base = m > 0 ? stat / m - 2 * iv : 0;
      if (base > 0 && base < 300) {
        const pot = base <= 120 ? base / 20 : Math.min(7, 6 + (base - 120) / 40);
        out.base = Math.round(base);
        out.pot = pot;
        out.desc = (pot * iv) / 32;
      }
    }
    return out;
  }

  // Resumo objetivo dos IVs que realmente pesam: ataque principal (peso 2) + HP, DEF, SP.DEF e SPD (peso 1).
  // Media de IV uniforme 1-32 e 16,5, entao: >=22 otimo, >=19 bom, >=14 medio, abaixo fraco.
  function ivSummary(f, prof) {
    if (!f.ivs || !prof || !prof.known) return null;
    const iv = (k) => (f.ivs[k] != null ? Number(f.ivs[k]) : null);
    const mainAtk =
      prof.mode === 'MISTO'
        ? Math.max(prof.atkIv, prof.spAtkIv)
        : prof.mode === 'ESPECIAL'
        ? prof.spAtkIv
        : prof.atkIv;
    // Tank: o IV de ataque nao conta; pesam HP e as defesas
    const parts = (prof.tank
      ? [[iv('hp'), 2], [iv('def'), 1.5], [iv('spDef'), 1.5], [iv('speed'), 1]]
      : [[mainAtk, 2], [iv('hp'), 1], [iv('def'), 1], [iv('spDef'), 1], [iv('speed'), 1]]
    ).filter(([v]) => v != null && isFinite(v));
    if (!parts.length) return null;
    const wsum = parts.reduce((a, p) => a + p[1], 0);
    const avg = parts.reduce((a, p) => a + p[0] * p[1], 0) / wsum;
    const label = avg >= 22 ? 'OTIMO' : avg >= 19 ? 'BOM' : avg >= 14 ? 'MEDIO' : 'FRACO';
    return { avg, label, mainAtk };
  }

  function ivSum(f) {
    if (!f.ivs) return null;
    const v = Object.values(f.ivs).map(Number).filter((x) => isFinite(x));
    return v.length === 6 ? v.reduce((a, b) => a + b, 0) : null;
  }

  function normCdf(z) {
    const t = 1 / (1 + 0.2316419 * Math.abs(z));
    const d = 0.3989423 * Math.exp((-z * z) / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return z > 0 ? 1 - p : p;
  }

  // Percentil da soma de 6 IVs uniformes 1-32 (media 99, desvio 22,6).
  // Shiny rerola ate a soma passar de 110, entao o percentil e condicional a soma > 110.
  function ivSumPercentile(sum, shiny) {
    const cdf = (x) => normCdf((x + 0.5 - 99) / 22.6);
    let p = cdf(sum);
    if (shiny) {
      const base = cdf(110);
      p = (p - base) / (1 - base);
    }
    return Math.max(0, Math.min(1, p)) * 100;
  }

  // ---- Paleta do jogo: le as variaveis CSS da propria pagina (acompanha o modo noturno) ----
  // Fallback = valores do modo dia do jogo. Retorna sempre #rrggbb (para poder somar alfa: cor + '1a').
  const FONT = 'var(--ch-fonte, "Barlow", Tahoma, Verdana, sans-serif)';
  function gc(name, fallback) {
    try {
      let v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      if (/^#[0-9a-f]{3}$/i.test(v)) v = '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
      if (/^#[0-9a-f]{6}$/i.test(v)) return v;
    } catch (e) {}
    return fallback;
  }

  function evaluateListing(item) {
    const f = item.ficha;
    if (item.preco >= 1e12) {
      return { label: 'VITRINE', color: gc('--desm', '#5f4f70'), diff: 999, warn: '', ref: null };
    }

    const ref = getReferencePrice(item);
    const prof = getAttackProfile(f);

    // Avisos (so o que de fato pesa): qualidade FRACA (<1.0) vale tambem para shiny/P5, pois escala todos os stats.
    // IV de SPD conta: encurta a Investida, o intervalo entre golpes e a recarga dos golpes.
    // Ordem dos avisos: IVs primeiro (pesam mais), qualidade por ultimo.
    const warns = [];
    let attackDefect = false; // IV do ataque principal baixo: o preco baixo e explicado pelo defeito
    // Tank (pokedex): IV de ataque nao e avisado; o que define o defeito sao HP/DEF/SP.DEF (abaixo)
    if (prof.known && !prof.tank) {
      if (prof.mode === 'FISICO' && prof.atkIv < IV_LOW) {
        warns.push('ATK:' + prof.atkIv);
        attackDefect = true;
      }
      if (prof.mode === 'ESPECIAL' && prof.spAtkIv < IV_LOW) {
        warns.push('SPA:' + prof.spAtkIv);
        attackDefect = true;
      }
      if (prof.mode === 'MISTO' && Math.max(prof.atkIv, prof.spAtkIv) < IV_LOW) {
        warns.push('ATK/SPA baixo');
        attackDefect = true;
      }
    }
    if (f.ivs && f.ivs.speed != null && f.ivs.speed < IV_LOW) warns.push('SPD:' + f.ivs.speed);
    // Defesas: buraco (IV <= 5 de 32, ~16% dos sorteios) avisa sempre; em TANK qualquer IV < 12 ja e defeito
    if (f.ivs) {
      const lim = prof.tank ? IV_LOW - 1 : IV_HOLE;
      for (const [k, lab] of [['hp', 'HP'], ['def', 'DEF'], ['spDef', 'SP.DEF']]) {
        const v = f.ivs[k];
        if (v != null && v <= lim) {
          warns.push(lab + ':' + v);
          if (prof.tank) attackDefect = true;
        }
      }
    }
    if (f.quality < 1.0) warns.push('Q fraca:' + f.quality);

    // Confianca baixa ou sem dados em peca unica
    if (!ref.ok || ref.conf < 40) {
      if (isEndgameTrophy(f) || ref.extras >= UNIQUE_EXTRAS_MIN) {
        return {
          label: 'PECA UNICA',
          color: gc('--rar-mitica', '#be66ff'),
          diff: 0,
          warn: warns.join(' '),
          ref,
          isUnique: true,
        };
      }
      return { label: 'SEM COMP.', color: gc('--vao-dim', '#c9a9b4'), diff: 0, warn: warns.join(' '), ref };
    }

    const diffPct = Math.round(((item.preco - ref.p50) / ref.p50) * 100);
    let label = 'JUSTO';
    let color = gc('--rar-rara', '#1fa5f5');

    // Limites simetricos (0.8 / 1.25). Com confianca media (poucas vendas, ~Aprox) a estimativa e
    // imprecisa demais para chamar +33% de CARO: so veredito forte com desvio grande (0.6 / 1.5).
    const strong = ref.conf >= CONF_STRONG;
    const cheapLim = strong ? 0.8 : 0.6;
    const dearLim = strong ? 1.25 : 1.5;
    if ((strong && item.preco <= ref.p25) || item.preco <= ref.p50 * cheapLim) {
      if (attackDefect) {
        // barato porque o ataque principal e fraco (a nota/KNN nao enxerga isso): nao e oportunidade
        label = 'BARATO (DEFEITO)';
        color = gc('--laranja', '#f0a03c');
      } else {
        label = 'COMPRA FORTE';
        color = gc('--verde', '#6fd08a');
      }
    } else if (item.preco > ref.p50 * dearLim) {
      label = 'CARO';
      color = gc('--vermelho', '#d8574a');
    }

    return { label, color, diff: diffPct, warn: warns.join(' '), ref };
  }

  function fmtPrice(val, moeda) {
    if (moeda === 'gold') {
      if (val >= 1e9) return (val / 1e9).toFixed(1) + 'B';
      if (val >= 1e6) return (val / 1e6).toFixed(0) + 'M';
      return val.toLocaleString('pt-BR');
    }
    if (val >= 10000) return (val / 1000).toFixed(1) + 'K gemas';
    return Math.round(val) + ' gemas';
  }

  // 5. IA Auditora (Gemini)
  function getApiKey() {
    let key = GM_getValue(API_KEY_STORAGE, '');
    if (!key) {
      // migra chave antiga do localStorage do site para o armazenamento do Tampermonkey
      try {
        const legacy = localStorage.getItem(API_KEY_STORAGE);
        if (legacy) {
          key = legacy;
          GM_setValue(API_KEY_STORAGE, key);
          localStorage.removeItem(API_KEY_STORAGE);
        }
      } catch (e) {}
    }
    return key || '';
  }

  // Monta o prompt da auditoria (usado pela chamada ao Gemini e pelo "Copiar", que dispensa API Key)
  function buildAiPrompt(item) {
    const f = item.ficha;
    const prof = getAttackProfile(f);
    const ivK = (k) => (f.ivs && f.ivs[k] != null ? f.ivs[k] + '/32' : 'n/d');
    const ref = getReferencePrice(item);

    // Fatos calculados pelo script (a IA nao precisa "adivinhar" raridade)
    const lend = isLegendary(f);
    const qi = qualityInfo(f.quality);
    const qTxt = qi
      ? f.quality + ' (' + qi.label + ', melhor que ' + Math.round(qi.pct) + '% dos nascimentos)'
      : String(f.quality);
    const sum = ivSum(f);
    const sumTxt =
      sum == null
        ? 'n/d'
        : sum + '/192 (melhor que ' + Math.round(ivSumPercentile(sum, !!f.shiny)) + '% ' +
          (f.shiny ? 'dos shinies' : 'dos nascimentos') + ')';
    const notaTxt = lend ? 'sem nota (lendario/mitico, x4)' : String(f.nota);
    const ivs = ivSummary(f, prof);
    const ivsTxt = ivs
      ? 'media ' + ivs.avg.toFixed(1) + '/32 => ' + ivs.label +
        (prof.tank ? ' (TANK: HP x2, DEF e SP.DEF x1,5, SPD; ataque ignorado)' : ' (ataque principal x2, HP, DEF, SP.DEF, SPD)')
      : 'n/d';
    const sp = speedInfo(f);
    const spdTxt = sp
      ? 'IV ' + sp.iv + '/32 | Investida ' + sp.investida.toFixed(2) + 's (IV 32: 1,68s)' +
        (sp.base
          ? ' | Speed base da especie ~' + sp.base + ' (potencial ' + sp.pot.toFixed(1) +
            '%) => recarga dos golpes -' + sp.desc.toFixed(1) + '% (IV 32 daria -' + sp.pot.toFixed(1) + '%)'
          : '')
      : 'n/d';

    let atkRule = '';
    let atkInfo = '';
    if (!prof.known) {
      atkRule = '- IVs indisponiveis nesta ficha. NAO avalie IVs; julgue por qualidade, potencia, nota e extras.';
      atkInfo = 'IVs indisponiveis';
    } else if (prof.tank) {
      atkRule =
        '- Esta especie e TANK (base de ataque baixa frente a HP/DEF/SP.DEF; usada como tank no PvP). IGNORE os IVs de ATK e SP.ATK: nao os cite como defeito nem como qualidade. A prioridade de IV aqui e HP, DEF e SP.DEF (depois SPD).';
      atkInfo = 'TANK (IV de ataque ignorado)';
    } else if (prof.mode === 'MISTO') {
      atkRule = '- Este pokemon e MISTO (usa ATK e SP.ATK). Avalie ambos os IVs ofensivos.';
      atkInfo = 'IV ATK: ' + prof.atkIv + '/32 | IV SP.ATK: ' + prof.spAtkIv + '/32';
    } else if (prof.mode === 'FISICO') {
      atkRule = '- Este pokemon e FISICO (ATK). IGNORE completamente o SP.ATK.';
      atkInfo = 'IV ATK (Fisico): ' + prof.atkIv + '/32';
    } else {
      atkRule = '- Este pokemon e ESPECIAL (SP.ATK; perfil pela base da especie). Avalie o IV de SP.ATK. O ATK so afeta a Investida (ataque basico fisico): IV de ATK alto e bonus pequeno e NAO compensa SP.ATK baixo.';
      atkInfo = 'IV SP.ATK (Especial): ' + prof.spAtkIv + '/32';
    }

    // Mesma moeda, shiny e CATEGORIA (normal/outland/mega), ordenadas pela mesma distancia do KNN
    const cat = catTier(f.nome, f.speciesId, lend);
    const comps = Array.from(salesMap.values())
      .filter(
        (s) =>
          s.moeda === item.moeda &&
          s.shiny === !!f.shiny &&
          catTier(s.nome, s.speciesId, s.lend) === cat
      )
      .map((s) => ({ s, d: calcDist(f, s) }))
      .filter((x) => x.d <= AI_MAX_DIST)
      .sort((a, b) => a.d - b.d)
      .slice(0, 8)
      .map(({ s, d }) => {
        const tag = d <= 1.2 ? ' [MUITO PARECIDA]' : d <= 2.2 ? ' [parecida]' : ' [DISTANTE: referencia fraca]';
        const ms = toMs(s.em);
        const age = ms ? ' (ha ' + Math.max(0, Math.round((Date.now() - ms) / 86400000)) + 'd)' : '';
        return (
          s.nome + ' Lv' + s.level + ' P' + s.potencia + ' Q' + s.quality +
          ' N' + s.nota + (s.tmAoe ? ' AoE' : '') + (s.refino ? ' +' + s.refino : '') +
          ' -> ' + fmtPrice(s.preco, s.moeda) + age + tag
        );
      });

    // Mesmo criterio do HUD: com conf >= 40 existe estimativa e a IA deve usa-la (e nao contradize-la as cegas)
    const ev = evaluateListing(item);
    const hasRef = ref.ok && ref.conf >= 40;
    const confTxt = ref.conf >= 65 ? 'alta' : 'media, valor aproximado';
    const refLine = hasRef
      ? ' | Estimativa KNN (confianca ' + confTxt + '): ' + fmtPrice(ref.p50, item.moeda) +
        ' (Pokemon ' + fmtPrice(ref.pokeP50, item.moeda) +
        ' + Extras ' + fmtPrice(ref.extras, item.moeda) +
        ', ' + ref.n + ' vendas, Conf ' + ref.conf + '%)' +
        ' | Veredito do HUD: ' + ev.label + ' (' + (ev.diff > 0 ? '+' : '') + ev.diff + '% vs estimativa)'
      : ' | Amostra fraca (' + (ref.n || 0) + ' vendas, Conf ' + (ref.conf || 0) +
        '%). NAO se ancore em mediana local; julgue pela ficha e pelas vendas abaixo.';

    const promptTxt =
      'Atue como auditor de ficha do PokeIdle.io. Responda em no maximo 2 frases curtas em PT-BR.\n' +
      'REGRAS ESTRITAS:\n' +
      '- Use as regras DESTE jogo, nao as dos jogos oficiais. Os percentuais abaixo (qualidade, IV) ja foram calculados: confie neles.\n' +
      '- IV: sorteio uniforme de 1 a 32 por stat (media 16,5; soma media 99/192): ate 11 baixo, 12-19 medio, 20-26 bom, 27+ otimo.\n' +
      '- PRIORIDADE DE JULGAMENTO: os IVs pesam MAIS que a qualidade, porque sao eles que realmente elevam o dano e a resistencia. Ordem: (1) IV do ataque principal, (2) IVs de HP, DEF, SP.DEF e SPD, (3) qualidade, so como desempate. Qualidade alta NAO justifica IVs ruins, e qualidade comum NAO derruba IVs bons.\n' +
      '- Qualidade (0.8-1.8) escala todos os stats, inclusive em shiny e P5: abaixo de 1.0 FRACA (10% dos nascimentos), 1.0-1.1 COMUM (34%, nao e baixa), 1.1-1.3 incomum, 1.3-1.5 RARA, 1.5+ EPICA ou melhor. Qualidade abaixo de 1.3 (comum/incomum, perto da mediana) NUNCA e "boa" nem "otima": descreva como "mediana" ou "comum"; so 1.3+ pode ser elogiada.\n' +
      '- Potencia se multiplica com shiny e lendario: P2 x1,05; P3 x1,1; P4 x1,25; P5 x2 (0,005% dos nascimentos); shiny x3; lendario x4. Shiny tem soma de IV garantida acima de 110 (IV medio ~20 por stat).\n' +
      '- Nivel e facil de subir; potencia, qualidade e IV nao. Nao trate nivel alto como prova de ficha boa, nem nivel baixo como defeito.\n' +
      '- Speed: o NUMERO do stat SPD nao entra no dano, mas o IV de SPD importa: encurta a Investida (-10 ms por ponto: 2,0 s vira 1,68 s no IV 32), encurta o intervalo entre golpes e define quanto do desconto de recarga dos golpes (ate 7%, conforme o Speed base da especie) o pokemon aproveita. Avalie o IV de SPD como relevante (conta junto com os demais IVs, acima da qualidade), porem abaixo do IV do ataque principal; em especie de Speed base baixo o ganho nos golpes e pequeno, mas o da Investida vale para todos.\n' +
      '- Importam: HP, DEF, SP.DEF (aguentar) e o atributo de ataque principal. Golpes fisicos usam ATK/DEF e especiais usam SP.ATK/SP.DEF; a Investida (ataque basico, power 30, so fisica) usa SEMPRE ATK.\n' +
      '- Nota (0-10) e DENTRO da especie (0 = pior nascimento, 10 = P5 + shiny + IV maximo): nao compare notas entre especies; nao depende do nivel; sobe com refino. Lendario/mitico nao tem nota.\n' +
      '- Refino +1 custa 500 pedras e o custo e cubico por stat (+5 = 62.500 pedras): +1 ou +2 e pouco, so refino alto pesa. TM AoE custa ~5.500 gemas e NAO deve ser cobrado em pokemon barato.\n' +
      atkRule + '\n' +
      (f.shiny
        ? '- Este pokemon e SHINY: compare apenas com vendas shiny; se forem poucas ou de especies/niveis bem diferentes, diga que a comparacao e fraca em vez de afirmar JUSTO.\n'
        : '') +
      '- Se houver Estimativa KNN, use-a como ancora: use o MESMO vocabulario do HUD (COMPRA FORTE, JUSTO, CARO ou BARATO (DEFEITO)) com faixa estimada e 1 motivo tecnico (se a confianca for media, avise que e aproximado). Seu veredito de preco deve coincidir com o Veredito do HUD; so discorde se a ficha justificar claramente, e explique por que em uma frase.\n' +
      '- Compare SOMENTE com as vendas listadas abaixo (ja filtradas pela mesma categoria). NAO invente precos de outras unidades que nao estejam na lista.\n' +
      '- Se o Veredito do HUD for BARATO (DEFEITO), o preco e baixo porque o IV do ataque principal e fraco: diga que NAO e boa compra para dano e cite o IV.\n' +
      '- Sem Estimativa KNN (o HUD mostra SEM COMP.), NAO classifique o preco como COMPRA FORTE, BARATO, JUSTO ou CARO: diga que nao ha comparaveis suficientes e avalie so a ficha. Com menos de 3 vendas parecidas, cite-as apenas como referencia fraca. Vendas marcadas DISTANTE nunca bastam para afirmar que o preco e justo.\n' +
      '- O "Resumo dos IVs relevantes" e o veredito-base da ficha: so diga "excelente" se for OTIMO, "boa" se BOM, "mediana" se MEDIO e "fraca" se FRACO. NAO use qualidade ou potencia para "compensar" IVs fracos: cite-as a parte, como multiplicadores.\n\n' +
      'ANUNCIO: ' + f.nome + ' (' + cat + ') | Shiny:' + !!f.shiny + ' | Lv:' + f.level + ' | P' + f.potencia +
      ' | IV soma: ' + sumTxt + ' | IVs relevantes: ' + ivsTxt + ' | Q: ' + qTxt + ' | Nota: ' + notaTxt + ' | Refino:+' + (f.refinoTotal || 0) +
      ' | AoE:' + !!f.tmAoe + ' | Z-Move:' + (f.tmElemental || 'nao') +
      ' | ' + atkInfo + ' | IV HP: ' + ivK('hp') + ' | IV DEF: ' + ivK('def') + ' | IV SP.DEF: ' + ivK('spDef') +
      ' | Speed: ' + spdTxt +
      ' | Preco: ' + fmtPrice(item.preco, item.moeda) + refLine + '\n\n' +
      'VENDAS MAIS PARECIDAS (mesma categoria):\n' + (comps.join('\n') || 'Nenhuma venda comparavel no cache.');
    return promptTxt;
  }

  // Plano B gratuito: copia o prompt para colar em qualquer chat de IA
  // Onde o usuario cadastra a chave e como abrir a ajuda (o build da extensao troca estes dois)
  const KEY_WHERE = 'Depois clique na botao Market Evaluator (barra do Mercado, ao lado do Refresh) e cole no campo API Key.';
  // Abre um link numa aba nova. GM_openInTab (Tampermonkey) nao e afetado pelo jogo nem por bloqueador de pop-up;
  // sem ele, usa um <a target=_blank> clicado dentro do gesto do usuario.
  function openUrl(url) {
    if (typeof GM_openInTab === 'function') {
      GM_openInTab(url, { active: true, insert: true });
      return;
    }
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  function openKeyHelp() {
    openUrl('https://aistudio.google.com/apikey');
  }

  // Bloco que destaca a opcao de API Key (mostrado quando o usuario ainda nao tem chave)
  function keyCallout() {
    const box = document.createElement('div');
    box.style.cssText =
      'margin-top:5px;padding:5px 6px;border-radius:5px;border:1px solid var(--ouro, #e2a93f);' +
      'background:color-mix(in srgb, var(--ouro, #e2a93f) 14%, transparent);color:var(--sobre-mad, #fff6ef);';
    const t = document.createElement('div');
    t.style.cssText = 'font-weight:700;color:var(--ouro-luz, #ffe9a3);';
    t.textContent = '\u{1F511} Quer a analise aqui no card?';
    const p = document.createElement('div');
    p.style.cssText = 'margin-top:2px;';
    p.textContent =
      'Cadastre uma API Key do Google AI Studio (tem cota gratuita). Com ela, este botao responde aqui mesmo: ' +
      'veredito da ficha, dos IVs e do preco. ' + KEY_WHERE;
    const b = document.createElement('button');
    b.textContent = 'Como pegar a chave';
    b.style.cssText =
      'margin-top:4px;width:100%;cursor:pointer;border:none;border-radius:5px;padding:3px 4px;font-family:inherit;' +
      'font-size:11px;font-weight:700;background:var(--ouro, #e2a93f);color:var(--ouro-esc, #7d5313);';
    b.onclick = (e) => {
      e.stopPropagation();
      openKeyHelp();
    };
    box.append(t, p, b);
    return box;
  }

  function copyAiPrompt(item, outEl, showKeyCallout) {
    const txt = buildAiPrompt(item);
    const done = (ok) => {
      outEl.style.display = 'block';
      outEl.style.color = ok ? gc('--verde', '#6fd08a') : gc('--vm-clr', '#ef7b62');
      outEl.textContent = ok
        ? '✓ Prompt copiado. Cole no Gemini, ChatGPT ou Claude.'
        : 'Nao consegui copiar (permissao da area de transferencia).';
      if (showKeyCallout) outEl.appendChild(keyCallout());
    };
    try {
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(txt, 'text');
        done(true);
      } else {
        navigator.clipboard.writeText(txt).then(() => done(true), () => done(false));
      }
    } catch (e) {
      done(false);
    }
  }

  function askGemini(item, outEl) {
    const key = getApiKey();
    if (!key) {
      copyAiPrompt(item, outEl, true);
      return;
    }
    const promptTxt = buildAiPrompt(item);

    outEl.style.display = 'block';
    outEl.style.color = gc('--seta', '#ffd166');
    outEl.textContent = 'Auditando com IA...';

    GM_xmlhttpRequest({
      method: 'POST',
      url: 'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      data: JSON.stringify({
        contents: [{ parts: [{ text: promptTxt }] }],
        generationConfig: { temperature: 0.1 },
      }),
      onload: (res) => {
        try {
          const data = JSON.parse(res.responseText);
          const cand = data.candidates && data.candidates[0];
          const parts = cand && cand.content && cand.content.parts;
          const text = parts && parts[0] && parts[0].text;
          if (text) {
            const clean = text.replace(/\*/g, '').trim();
            aiResults.set(item.id, clean);
            outEl.style.color = gc('--sobre-mad', '#fff6ef');
            outEl.textContent = clean;
          } else {
            let why = data.error ? data.error.message : 'HTTP ' + res.status;
            if (!data.error && cand && cand.finishReason) why = 'sem texto (' + cand.finishReason + ')';
            if (!data.error && data.promptFeedback && data.promptFeedback.blockReason) {
              why = 'bloqueado (' + data.promptFeedback.blockReason + ')';
            }
            outEl.style.color = gc('--vm-clr', '#ef7b62');
            outEl.textContent = 'Erro API: ' + why;
            // 400/401/403 quase sempre e chave invalida ou sem permissao
            if ([400, 401, 403].includes(res.status)) outEl.textContent += ' Confira a API Key: ' + KEY_WHERE;
          }
        } catch (e) {
          outEl.style.color = gc('--vm-clr', '#ef7b62');
          outEl.textContent = 'Erro ao ler resposta da IA.';
        }
      },
      onerror: () => {
        outEl.style.color = gc('--vm-clr', '#ef7b62');
        outEl.textContent = 'Falha de rede ao chamar Gemini.';
      },
    });
  }

  // 6. HUD nos Cards (Contorno + Badge 2 linhas + Botao IA)
  let paintTimer = null;
  function schedulePaint() {
    clearTimeout(paintTimer);
    paintTimer = setTimeout(paintCards, 180);
  }

  function findCard(btn) {
    // layout atual do jogo: cada anuncio e um div.cm-card
    const cm = btn.closest && btn.closest('.cm-card');
    if (cm) return cm;
    let card = btn.parentElement;
    for (let i = 0; i < 6 && card && card.parentElement; i++) {
      if (card.querySelector('img')) break;
      card = card.parentElement;
    }
    return card;
  }

  // Texto do card sem o nosso proprio HUD (que tambem contem nomes)
  function cardText(card) {
    const clone = card.cloneNode(true);
    clone.querySelectorAll('.pi-eval-wrap').forEach((n) => n.remove());
    return (clone.textContent || '').toLowerCase();
  }

  // Nome e nivel lidos dos campos do proprio card (span.cm-nome-txt e div.cm-sub "Nv 5.343"), quando existem
  function cardInfo(card) {
    const n = card.querySelector('.cm-nome-txt');
    const sub = card.querySelector('.cm-sub');
    if (!n) return null;
    const m = sub && /nv\.?\s*([\d.,]+)/i.exec(sub.textContent || '');
    return {
      name: (n.textContent || '').trim().toLowerCase(),
      level: m ? Number(m[1].replace(/[.,]/g, '')) : null,
    };
  }

  // Casa o card do DOM com o anuncio certo (nome + level), em vez de confiar so no indice
  function matchItem(text, idx, used, info) {
    if (info && info.name) {
      // caminho exato: nome e nivel dos campos do card (o texto solto inclui nick do vendedor etc.)
      const ok = (it) =>
        !used.has(it.id) &&
        (it.ficha.nome || '').trim().toLowerCase() === info.name &&
        (info.level == null || Number(it.ficha.level) === info.level);
      const d = lastVitrine[idx];
      const exact = d && ok(d) ? d : lastVitrine.find(ok) || null;
      if (exact) {
        used.add(exact.id);
        return exact;
      }
    }
    // aceita nome truncado com reticencias no DOM ("mega tyran..." -> "mega tyranitar")
    const cuts = [];
    text.replace(/\.\.\.|…/g, (m, i) => {
      cuts.push(text.slice(0, i).trimEnd());
      return m;
    });
    const nameOk = (it) => {
      if (used.has(it.id)) return false;
      const full = (it.ficha.nome || '').toLowerCase();
      if (!full) return false;
      if (text.includes(full)) return true;
      // o texto antes das reticencias deve terminar com um prefixo (>=5 chars) do nome completo
      return cuts.some((before) => {
        for (let k = Math.min(full.length - 1, before.length); k >= 5; k--) {
          if (before.endsWith(full.slice(0, k))) return true;
        }
        return false;
      });
    };
    const lvlOk = (it) => {
      const l = it.ficha.level;
      return (
        text.includes(String(l)) ||
        text.includes(Number(l).toLocaleString('pt-BR')) ||
        text.includes(Number(l).toLocaleString('en-US'))
      );
    };
    const direct = lastVitrine[idx];
    let pick = null;
    if (direct && nameOk(direct) && lvlOk(direct)) pick = direct;
    if (!pick) pick = lastVitrine.find((it) => nameOk(it) && lvlOk(it)) || null;
    if (!pick && direct && nameOk(direct)) pick = direct;
    if (pick) used.add(pick.id);
    return pick;
  }

  function clearCard(card) {
    card.style.outline = '';
    card.style.boxShadow = '';
    const w = card.querySelector('.pi-eval-wrap');
    if (w) w.style.display = 'none';
  }

  function paintCards() {
    let buttons = Array.from(document.querySelectorAll('.cm-card button.cm-ficha'));
    if (!buttons.length) {
      buttons = Array.from(document.querySelectorAll('button')).filter(
        (b) => (b.textContent || '').trim().toLowerCase() === 'ver ficha'
      );
    }
    if (!buttons.length) return;

    const cards = buttons.map(findCard);

    // Mapeamento card -> anuncio
    const used = new Set();
    let items = cards.map((card, idx) => (card && lastVitrine.length ? matchItem(cardText(card), idx, used, cardInfo(card)) : null));
    // Se nenhum card casou por nome (layout sem o nome no texto), cai no mapeamento por indice
    if (!items.some(Boolean) && buttons.length === lastVitrine.length) {
      items = lastVitrine.slice();
    }

    buttons.forEach((btn, idx) => {
      const card = cards[idx];
      if (!card) return;
      const item = items[idx];

      if (!hudEnabled || !item) {
        clearCard(card);
        return;
      }

      const ev = evaluateListing(item);
      card.style.outline = '2px solid ' + ev.color;
      card.style.outlineOffset = '-2px';
      card.style.boxShadow = '0 0 10px ' + ev.color + '44';

      let wrap = card.querySelector('.pi-eval-wrap');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.className = 'pi-eval-wrap';
        wrap.style.margin = '4px 0';
        btn.parentElement.insertBefore(wrap, btn);
      }
      wrap.style.display = 'block';

      const conf = ev.ref ? ev.ref.conf : 0;
      const cachedAi = aiResults.get(item.id) || '';

      // So re-renderiza se algo mudou (evita loop com o MutationObserver e preserva o botao/IA)
      const sig = [item.id, ev.label, ev.diff, conf, ev.warn, ev.ref ? ev.ref.p50 : '', cachedAi].join('|');
      if (wrap.dataset.sig === sig) return;
      wrap.dataset.sig = sig;

      const dotColor = conf >= 70 ? gc('--verde', '#6fd08a') : conf >= 40 ? gc('--seta', '#ffd166') : gc('--rar-mitica', '#be66ff');
      const approxTag = conf >= 40 && conf < 70 ? ' ~Aprox' : '';

      let line1 = ev.label;
      let line2 = '';

      if (ev.isUnique) {
        line1 = 'PECA UNICA';
        line2 =
          ev.ref && ev.ref.extras > 0
            ? 'Piso Extras: ~' + fmtPrice(ev.ref.extras, item.moeda) + ' + Pokemon'
            : 'Sem comparavel proximo';
      } else if (ev.ref && ev.ref.ok && conf >= 40) {
        const pct = (ev.diff > 0 ? '+' : '') + ev.diff + '%';
        line1 = ev.label + ' ' + pct + approxTag;
        if (ev.ref.extras > 0) {
          line2 =
            'Justo ' + fmtPrice(ev.ref.p50, item.moeda) +
            ' (Pokemon ' + fmtPrice(ev.ref.pokeP50, item.moeda) +
            ' + Extras ' + fmtPrice(ev.ref.extras, item.moeda) + ')';
        } else {
          line2 = 'Justo ' + fmtPrice(ev.ref.p50, item.moeda) + ' | Conf ' + conf + '% (' + ev.ref.n + ')';
        }
      } else {
        const nn = (ev.ref && ev.ref.n) || 0;
        line2 = nn > 0 ? 'So ' + nn + ' venda(s) proxima(s): clique +10 pags' : 'Sem comparavel: clique +10 pags';
      }

      // Monta o quadro criando elementos (nada de HTML em string): textos entram como texto puro, cores como estilo
      const mk = (tag, css, cls, text) => {
        const n = document.createElement(tag);
        if (css) n.style.cssText = css;
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      };
      const box = mk('div', 'font-family:' + FONT + ';padding:4px 5px;border-radius:5px;');
      box.style.background = ev.color + '1a';
      box.style.border = '1px solid ' + ev.color;
      const head = mk(
        'div',
        'display:flex;align-items:center;justify-content:center;gap:5px;font-size:12px;font-weight:700;letter-spacing:.2px;'
      );
      head.style.color = ev.color;
      const dot = mk('span', 'width:7px;height:7px;border-radius:50%;display:inline-block;');
      dot.style.background = dotColor;
      head.append(dot, mk('span', '', 'pi-l1', line1));
      box.append(
        head,
        mk('div', 'font-size:11px;color:var(--sobre-mad-dim, #f5cdb9);text-align:center;margin-top:2px;', 'pi-l2', line2)
      );
      if (ev.warn) {
        box.append(
          mk('div', 'margin-top:2px;color:var(--laranja, #f0a03c);font-size:11px;font-weight:600;text-align:center;', '', '! ' + ev.warn)
        );
      }
      const row = mk('div', 'display:flex;gap:3px;margin-top:3px;');
      const aiBtn = mk(
        'button',
        'flex:1;cursor:pointer;background:var(--rx-esc, #8d49b8);color:var(--rx-luz, #ffdef0);border:1px solid var(--rx, #ba5ad1);' +
          'border-radius:5px;padding:3px 4px;font-family:' + FONT + ';font-size:11px;font-weight:700;',
        'pi-ai-btn',
        'Auditar Ficha (IA)'
      );
      const copyBtn = mk(
        'button',
        'cursor:pointer;background:var(--vao2, #462b39);color:var(--sobre-mad-dim, #f5cdb9);border:1px solid var(--vao-luz, #5c3948);' +
          'border-radius:5px;padding:3px 5px;font-family:' + FONT + ';font-size:11px;font-weight:600;',
        'pi-ai-copy',
        'Copiar'
      );
      copyBtn.title = 'Copiar o prompt para colar em qualquer IA (nao precisa de API Key)';
      aiBtn.type = copyBtn.type = 'button';
      row.append(aiBtn, copyBtn);
      const aiOut = mk(
        'div',
        'margin-top:3px;padding:4px 5px;border-radius:4px;background:var(--vao, #33202b);border:1px solid var(--vao-luz, #5c3948);' +
          'color:var(--sobre-mad, #fff6ef);font-family:' + FONT + ';font-size:11px;line-height:1.35;',
        'pi-ai-out',
        cachedAi
      );
      aiOut.style.display = cachedAi ? 'block' : 'none';
      wrap.replaceChildren(box, row, aiOut);

      aiBtn.onclick = (e) => {
        e.stopPropagation();
        askGemini(item, aiOut);
      };
      copyBtn.onclick = (e) => {
        e.stopPropagation();
        copyAiPrompt(item, aiOut);
      };
    });
  }

  // Ignora mutacoes causadas pelo proprio HUD/barra
  function isOwn(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    return !!el.closest('.pi-eval-wrap') || (barEl && barEl.contains(el)) || (barUi && barUi.menu.contains(el));
  }

  const observer = new MutationObserver((muts) => {
    ensureDockSoon();
    if (!lastVitrine.length) return;
    for (const m of muts) {
      if (isOwn(m.target)) continue;
      const nodes = Array.from(m.addedNodes).concat(Array.from(m.removedNodes));
      if (nodes.length && nodes.every(isOwn)) continue;
      schedulePaint();
      return;
    }
  });

  // 7. Barra compacta (pilula arrastavel no canto)
  let barEl = null;

  // Exporta/importa a base de vendas (resolve a base zerada de uma instalacao nova)
  function exportSales() {
    const data = JSON.stringify({ formato: STORAGE_KEY, exportadoEm: Date.now(), vendas: Array.from(salesMap.values()) });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    a.download = 'pokeidle-vendas-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
    updateBar('Exportadas ' + salesMap.size);
  }

  // Valida um registro importado: so aceita o formato salvo pelo proprio script, com tipos simples
  function cleanImported(s) {
    if (!s || typeof s !== 'object') return null;
    const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
    if (typeof s.id !== 'string' && typeof s.id !== 'number') return null;
    if (typeof s.moeda !== 'string' || !(num(s.preco) > 0) || num(s.level) == null) return null;
    return {
      id: s.id,
      moeda: s.moeda,
      preco: s.preco,
      em: typeof s.em === 'number' || typeof s.em === 'string' ? s.em : null,
      speciesId: num(s.speciesId),
      nome: typeof s.nome === 'string' ? s.nome.slice(0, 60) : '',
      level: s.level,
      nota: num(s.nota) || 0,
      lend: !!s.lend,
      potencia: num(s.potencia),
      quality: num(s.quality),
      shiny: !!s.shiny,
      tmAoe: !!s.tmAoe,
      hasTmEl: !!s.hasTmEl,
      refino: num(s.refino) || 0,
      refinoObj: s.refinoObj && typeof s.refinoObj === 'object' ? s.refinoObj : null,
    };
  }

  function importSales() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json,application/json';
    inp.onchange = () => {
      const file = inp.files && inp.files[0];
      if (!file) return;
      file.text().then((txt) => {
        let arr = null;
        try {
          const j = JSON.parse(txt);
          arr = Array.isArray(j) ? j : j && j.vendas;
        } catch (e) {}
        if (!Array.isArray(arr)) {
          updateBar('Arquivo invalido');
          return;
        }
        let added = 0;
        for (const raw of arr) {
          const s = cleanImported(raw);
          if (!s || salesMap.has(s.id)) continue;
          salesMap.set(s.id, s);
          added++;
        }
        if (added) {
          const all = Array.from(salesMap.values())
            .sort((a, b) => toMs(b.em) - toMs(a.em))
            .slice(0, MAX_SALES);
          salesMap = new Map(all.map((x) => [x.id, x]));
          salesVersion++;
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
          } catch (e) {}
        }
        updateBar('Importadas ' + added);
        schedulePaint();
      });
    };
    inp.click();
  }

  // Barra compacta: uma pilula pequena (arrastavel) que abre um menu. Posicao e estado ficam salvos.
  // O DOM e montado uma vez; updateBar so troca textos (nao apaga o campo da chave enquanto digita).
  let barUi = null;
  let barStatusTimer = null;
  let barDocked = false;
  let dockRaf = 0;

  // Encaixa a pilula na barra de filtros do Mercado (div.cm-barra, antes do Refresh).
  // Sem a barra do Mercado na tela: flutua so se houver cards do mercado (layout mudou); senao some.
  function ensureDock() {
    dockRaf = 0;
    if (!barEl || !barUi) return;
    const host = document.querySelector('.cm-barra');
    if (host) {
      if (barEl.parentElement !== host) {
        const ref = host.querySelector('#cm-atualizar');
        host.insertBefore(barEl, ref && ref.parentElement === host ? ref : null);
      }
      if (!barDocked) {
        barDocked = true;
        Object.assign(barEl.style, {
          position: 'relative', left: 'auto', top: 'auto', right: 'auto', bottom: 'auto',
          display: 'block', margin: '0 6px 0 auto', alignSelf: 'center',
        });
      }
    } else {
      if (barEl.parentElement !== document.body) document.body.appendChild(barEl);
      if (barDocked) {
        barDocked = false;
        Object.assign(barEl.style, { position: 'fixed', margin: '0', alignSelf: '' });
      }
      const show = !!document.querySelector('.cm-card, .pi-eval-wrap');
      barEl.style.display = show ? 'block' : 'none';
      if (!show) setBarOpen(false, true);
      else placeBar();
    }
    if (barUi.menu.style.display !== 'none') placeMenu();
  }
  function ensureDockSoon() {
    if (dockRaf) return;
    dockRaf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(ensureDock) : setTimeout(ensureDock, 16);
  }

  // Menu fica no body (nao e cortado pela janela do Mercado), posicionado junto da pilula
  function placeMenu() {
    if (!barUi) return;
    const r = barUi.pill.getBoundingClientRect();
    const up = r.top > window.innerHeight / 2;
    const right = r.left > window.innerWidth / 2;
    Object.assign(barUi.menu.style, {
      top: up ? 'auto' : Math.round(r.bottom + 6) + 'px',
      bottom: up ? Math.round(window.innerHeight - r.top + 6) + 'px' : 'auto',
      left: right ? 'auto' : Math.round(r.left) + 'px',
      right: right ? Math.round(window.innerWidth - r.right) + 'px' : 'auto',
    });
  }

  function barBtn(label, bg, fg, title) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (title) b.title = title;
    b.style.cssText =
      'cursor:pointer;font-family:inherit;font-size:12px;font-weight:600;border:none;border-radius:5px;padding:4px 6px;' +
      'background:' + bg + ';color:' + fg + ';';
    return b;
  }

  function clampBarPos(x, y) {
    const w = barUi ? barUi.pill.offsetWidth || 90 : 90;
    const h = barUi ? barUi.pill.offsetHeight || 24 : 24;
    return {
      x: Math.max(4, Math.min(window.innerWidth - w - 4, x)),
      y: Math.max(4, Math.min(window.innerHeight - h - 4, y)),
    };
  }

  function placeBar() {
    if (!barUi || barDocked) return;
    const saved = GM_getValue('pi_bar_pos', null);
    if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
      const p = clampBarPos(saved.x, saved.y);
      Object.assign(barEl.style, { left: p.x + 'px', top: p.y + 'px', right: 'auto', bottom: 'auto' });
    } else {
      // padrao: canto inferior ESQUERDO (o chat do jogo fica no direito)
      Object.assign(barEl.style, { left: '10px', bottom: '10px', right: 'auto', top: 'auto' });
    }
  }

  function setBarOpen(open, keepSaved) {
    if (!barUi) return;
    barUi.menu.style.display = open ? 'flex' : 'none';
    barUi.caret.textContent = open ? '▾' : '▸';
    if (!keepSaved) GM_setValue('pi_bar_open', !!open);
    if (open) placeMenu();
  }

  function mountBar() {
    if (barEl || !document.body) return;
    barEl = document.createElement('div');
    barEl.className = 'pi-bar';
    Object.assign(barEl.style, {
      position: 'fixed',
      zIndex: '999999',
      fontFamily: FONT,
      fontSize: '12px',
      color: 'var(--sobre-mad, #fff6ef)',
      userSelect: 'none',
    });

    // Pilula: bolinha de status + contagem. Clique abre o menu; arrastar move.
    const pill = document.createElement('div');
    pill.title = 'Market Evaluator: clique para abrir, arraste para mover';
    pill.style.cssText =
      'display:flex;align-items:center;gap:5px;cursor:pointer;padding:3px 9px;border-radius:999px;touch-action:none;' +
      'background:var(--vao2, #462b39);border:1px solid var(--vao-luz, #5c3948);box-shadow:0 2px 8px rgba(0,0,0,.4);' +
      'font-weight:700;white-space:nowrap;opacity:.92;';
    const dot = document.createElement('span');
    dot.style.cssText = 'width:7px;height:7px;border-radius:50%;display:inline-block;';
    const tag = document.createElement('span');
    tag.textContent = 'Market Evaluator';
    tag.style.color = 'var(--ouro, #e2a93f)';
    const count = document.createElement('div'); // contagem da base: fica no menu, nao na pilula
    count.style.cssText = 'font-size:11px;color:var(--sobre-mad-dim, #f5cdb9);';
    const caret = document.createElement('span');
    caret.style.cssText = 'color:var(--vao-dim, #c9a9b4);font-size:10px;';
    pill.append(dot, tag, caret);

    // Menu
    const menu = document.createElement('div');
    menu.style.cssText =
      'position:fixed;z-index:1000000;display:none;flex-direction:column;gap:6px;width:230px;padding:8px;border-radius:8px;' +
      'background:var(--vao, #33202b);border:1px solid var(--vao-luz, #5c3948);box-shadow:0 6px 18px rgba(0,0,0,.5);';
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;align-items:baseline;gap:6px;';
    const title = document.createElement('b');
    title.textContent = 'Market Evaluator v' + VERSION;
    title.style.color = 'var(--ouro, #e2a93f)';
    const status = document.createElement('span');
    status.style.cssText = 'font-size:11px;color:var(--vao-dim, #c9a9b4);text-align:right;';
    head.append(title, status);

    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:4px;';
    const bPull = barBtn('+10 pags', 'var(--rar-rara-esc, #0a5496)', 'var(--rar-rara-luz, #b6e6ff)', 'Puxa as 10 paginas mais recentes do Historico Global');
    const bHud = barBtn('', '', '#fff', 'Liga/desliga as marcacoes nos cards');
    const bAuto = barBtn('', '', '#fff', 'Auto-busca por especie. ON: manda buscas extras ao servidor. OFF: so le o que voce navega');
    const bExp = barBtn('Exportar', 'var(--vao-luz, #5c3948)', 'var(--sobre-mad, #fff6ef)', 'Exportar a base de vendas (.json)');
    const bImp = barBtn('Importar', 'var(--vao-luz, #5c3948)', 'var(--sobre-mad, #fff6ef)', 'Importar uma base de vendas (.json), somando a atual');
    const bClear = barBtn('Zerar base', 'var(--vm-esc, #9c3229)', 'var(--vm-luz, #ffe0d6)', 'Apaga todas as vendas guardadas');
    grid.append(bPull, bHud, bAuto, bExp, bImp, bClear);

    // API Key direto na barra (funciona tambem onde a extensao nao tem popup, ex.: Hubzy)
    const keyBox = document.createElement('div');
    keyBox.style.cssText = 'display:flex;flex-direction:column;gap:3px;padding-top:6px;border-top:1px solid var(--vao-luz, #5c3948);';
    const keyLbl = document.createElement('div');
    keyLbl.style.cssText = 'font-size:11px;color:var(--sobre-mad-dim, #f5cdb9);';
    const keyRow = document.createElement('div');
    keyRow.style.cssText = 'display:flex;gap:4px;';
    const keyIn = document.createElement('input');
    keyIn.type = 'password';
    keyIn.placeholder = 'cole a API Key do Gemini';
    keyIn.autocomplete = 'off';
    keyIn.spellcheck = false;
    keyIn.style.cssText =
      'flex:1;min-width:0;font-family:inherit;font-size:12px;padding:3px 5px;border-radius:5px;' +
      'background:var(--vao2, #462b39);color:var(--sobre-mad, #fff6ef);border:1px solid var(--vao-luz, #5c3948);';
    const keySave = barBtn('Salvar', 'var(--rx-esc, #8d49b8)', 'var(--rx-luz, #ffdef0)');
    keyRow.append(keyIn, keySave);
    const keyHelp = document.createElement('a');
    keyHelp.href = '#';
    keyHelp.textContent = 'Como pegar a chave (gratis)';
    keyHelp.style.cssText = 'font-size:11px;color:var(--ouro-luz, #ffe9a3);';
    keyBox.append(keyLbl, keyRow, keyHelp);

    menu.append(head, count, grid, keyBox);
    menu.style.fontFamily = FONT;
    menu.style.fontSize = '12px';
    menu.style.color = 'var(--sobre-mad, #fff6ef)';
    barEl.append(pill);
    barUi = { pill, dot, count, caret, menu, status, bHud, bAuto, bClear, keyLbl, keyIn };
    document.body.appendChild(barEl);
    document.body.appendChild(menu);

    // ---- acoes ----
    let dragging = null;
    pill.addEventListener('pointerdown', (e) => {
      if (barDocked) {
        dragging = { moved: false, docked: true };
        return;
      }
      const r = barEl.getBoundingClientRect();
      dragging = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false };
      pill.setPointerCapture(e.pointerId);
    });
    pill.addEventListener('pointermove', (e) => {
      if (!dragging || dragging.docked) return;
      const dx = e.clientX - dragging.sx;
      const dy = e.clientY - dragging.sy;
      if (!dragging.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
      dragging.moved = true;
      const p = clampBarPos(dragging.ox + dx, dragging.oy + dy);
      Object.assign(barEl.style, { left: p.x + 'px', top: p.y + 'px', right: 'auto', bottom: 'auto' });
    });
    pill.addEventListener('pointerup', () => {
      if (!dragging) return;
      const d = dragging;
      dragging = null;
      if (d.moved) {
        const r = barEl.getBoundingClientRect();
        GM_setValue('pi_bar_pos', { x: Math.round(r.left), y: Math.round(r.top) });
        placeBar();
      } else {
        setBarOpen(barUi.menu.style.display === 'none');
      }
    });
    window.addEventListener('resize', () => {
      placeBar();
      if (barUi.menu.style.display !== 'none') placeMenu();
    });
    window.addEventListener('scroll', () => {
      if (barUi.menu.style.display !== 'none') placeMenu();
    }, true);
    // clique fora fecha o menu
    document.addEventListener('pointerdown', (e) => {
      if (barUi.menu.style.display === 'none') return;
      if (barEl.contains(e.target) || barUi.menu.contains(e.target)) return;
      setBarOpen(false);
    }, true);

    bPull.onclick = () => pullGlobalPages(10);
    bHud.onclick = () => {
      hudEnabled = !hudEnabled;
      updateBar();
      paintCards();
    };
    bAuto.onclick = () => {
      autoSearch = !autoSearch;
      GM_setValue('pi_auto_search', autoSearch);
      if (!autoSearch) {
        fetchQueue = [];
        queuedSet.clear();
      }
      updateBar();
    };
    bExp.onclick = exportSales;
    bImp.onclick = importSales;

    // Zerar pede um segundo clique (apaga a base inteira, sem volta)
    let clearArmed = null;
    bClear.onclick = () => {
      if (!clearArmed) {
        bClear.textContent = 'Confirmar?';
        clearArmed = setTimeout(() => {
          clearArmed = null;
          bClear.textContent = 'Zerar base';
        }, 4000);
        updateBar('Clique de novo para apagar ' + salesMap.size + ' vendas');
        return;
      }
      clearTimeout(clearArmed);
      clearArmed = null;
      bClear.textContent = 'Zerar base';
      salesMap.clear();
      speciesCache = {};
      fetchQueue = [];
      queuedSet.clear();
      altSkipped = 0;
      salesVersion++;
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(CACHE_KEY);
      updateBar('Base apagada');
      schedulePaint();
    };

    const saveKey = () => {
      const k = keyIn.value.trim();
      if (!k) return;
      GM_setValue(API_KEY_STORAGE, k);
      keyIn.value = '';
      updateBar('Chave salva');
    };
    keySave.onclick = saveKey;
    keyIn.addEventListener('keydown', (e) => {
      e.stopPropagation(); // nao deixa o jogo capturar as teclas enquanto digita
      if (e.key === 'Enter') saveKey();
    });
    keyHelp.onclick = (e) => {
      e.preventDefault();
      openKeyHelp();
    };

    placeBar();
    ensureDock();
    setBarOpen(false, true); // comeca fechado; abre no clique
    updateBar();
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function updateBar(statusTxt) {
    if (!barEl) mountBar();
    if (!barUi) return;
    const u = barUi;
    const n = salesMap.size.toLocaleString('pt-BR');
    u.count.textContent = n + ' vendas na base' + (altSkipped ? ' · ' + altSkipped + ' de alts descartadas' : '');
    u.pill.title =
      'Market Evaluator: ' + n + ' vendas (' + altSkipped + ' alts descartadas). Clique para abrir' +
      (barDocked ? '.' : ', arraste para mover.');

    const busy = isPullingGlobal || isProcessingQueue;
    u.dot.style.background = statusTxt || busy ? 'var(--seta, #ffd166)' : hudEnabled ? 'var(--verde, #6fd08a)' : 'var(--desm, #5f4f70)';

    clearTimeout(barStatusTimer);
    u.status.textContent = statusTxt || 'Cache: ' + Object.keys(speciesCache).length + ' especies';
    u.status.style.color = statusTxt ? 'var(--seta, #ffd166)' : 'var(--vao-dim, #c9a9b4)';
    if (statusTxt && !busy) barStatusTimer = setTimeout(() => updateBar(), 5000);

    u.bHud.textContent = 'HUD: ' + (hudEnabled ? 'ON' : 'OFF');
    u.bHud.style.background = hudEnabled ? 'var(--rar-incomum-esc, #2c7a36)' : 'var(--desm, #5f4f70)';
    u.bAuto.textContent = 'Auto: ' + (autoSearch ? 'ON' : 'OFF');
    u.bAuto.style.background = autoSearch ? 'var(--rar-incomum-esc, #2c7a36)' : 'var(--desm, #5f4f70)';

    const hasKey = !!getApiKey();
    u.keyLbl.textContent = hasKey
      ? '✓ API Key salva: o Auditar responde no card. Cole outra para trocar.'
      : 'API Key do Gemini: com ela, o Auditar responde direto no card.';
    u.keyLbl.style.color = hasKey ? 'var(--verde, #6fd08a)' : 'var(--sobre-mad-dim, #f5cdb9)';
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountBar);
  } else {
    mountBar();
  }
})();
