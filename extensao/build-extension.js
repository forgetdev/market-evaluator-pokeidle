// Gera a extensao (Chrome/Edge/Brave e Firefox) a partir do userscript v5.x, sem alterar o motor.
// Uso: node build-extension.js [caminho/do/userscript.user.js]
// Saida: dist/chrome/ e dist/firefox/ (carregue como "sem compactacao" / "temporaria").
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');
// userscript: argumento, ou ao lado deste arquivo (pacote de codigo-fonte), ou na pasta de cima (desenvolvimento)
const USERSCRIPT =
  process.argv[2] ||
  [path.join(ROOT, 'pokeidle-market-evaluator.user.js'), path.join(ROOT, '..', 'pokeidle-market-evaluator.user.js')].find(
    (p) => fs.existsSync(p)
  );
if (!USERSCRIPT) {
  console.error('ERRO: pokeidle-market-evaluator.user.js nao encontrado (passe o caminho como argumento)');
  process.exit(1);
}

const us = fs.readFileSync(USERSCRIPT, 'utf8');
const read = (p) => fs.readFileSync(path.join(SRC, p), 'utf8');
const fail = (m) => {
  console.error('ERRO: ' + m);
  process.exit(1);
};

// ---------- dados extraidos do userscript ----------
const constStr = (name) => {
  const m = new RegExp("const " + name + " = '([^']+)'").exec(us);
  if (!m) fail('constante nao encontrada: ' + name);
  return m[1];
};
const constLine = (name) => {
  const m = new RegExp('const ' + name + ' = [^;]+;').exec(us);
  if (!m) fail('constante nao encontrada: ' + name);
  return m[0];
};
const version = (/@version\s+([0-9.]+)/.exec(us) || fail('@version ausente'))[1];
const constVersion = (/const VERSION = '([0-9.]+)'/.exec(us) || [])[1];
if (constVersion !== version) fail('VERSION (' + constVersion + ') diferente do @version (' + version + ') no userscript');
const KEYS = {
  STORAGE_KEY: constStr('STORAGE_KEY'),
  CACHE_KEY: constStr('CACHE_KEY'),
  API_KEY_STORAGE: constStr('API_KEY_STORAGE'),
};

// Copia uma funcao do userscript (contagem de chaves a partir da declaracao)
function extractFunction(name) {
  const start = us.indexOf('  function ' + name + '(');
  if (start < 0) fail('funcao nao encontrada: ' + name);
  let i = us.indexOf('{', start);
  let depth = 0;
  for (; i < us.length; i++) {
    if (us[i] === '{') depth++;
    else if (us[i] === '}' && --depth === 0) break;
  }
  return us.slice(start, i + 1).replace(/^ {2}/gm, '');
}

// Codigo compartilhado com background.js e popup.js (mesma validacao de importacao do motor)
const shared =
  '// --- copiado do userscript v' + version + ' pelo build ---\n' +
  constLine('STORAGE_KEY') + '\n' +
  constLine('MAX_SALES') + '\n' +
  extractFunction('toMs') + '\n' +
  extractFunction('cleanImported') + '\n' +
  '// --- fim do trecho copiado ---';

const fillKeys = (s) =>
  s.replace(/@@STORAGE_KEY@@/g, KEYS.STORAGE_KEY)
    .replace(/@@CACHE_KEY@@/g, KEYS.CACHE_KEY)
    .replace(/@@API_KEY_STORAGE@@/g, KEYS.API_KEY_STORAGE);

// ---------- motor: corpo do IIFE do userscript, com trocas pontuais ----------
const bodyStart = us.indexOf("(function () {\n  'use strict';\n");
const bodyEnd = us.lastIndexOf('})();');
if (bodyStart < 0 || bodyEnd < 0) fail('estrutura do IIFE do userscript nao reconhecida');
let engine = us.slice(bodyStart + "(function () {\n  'use strict';\n".length, bodyEnd);

function swap(label, from, to) {
  const hits = typeof from === 'string' ? engine.split(from).length - 1 : (engine.match(from) || []).length;
  if (hits !== 1) fail('troca "' + label + '": esperado 1 trecho, achei ' + hits + ' (o userscript mudou?)');
  engine = engine.replace(from, () => to);
}

// O patch do WebSocket passa a viver em inject.js (contexto da pagina)
swap(
  'patch WebSocket',
  /  \/\/ 1\. Interceptacao do WebSocket\n[\s\S]*?unsafeWindow\.WebSocket = PatchedWebSocket;\n/,
  '  // 1. Interceptacao do WebSocket: feita por inject.js (ver content-prelude.js)\n'
);
// HUD ligado/desligado passa a ser persistido (o popup controla)
swap('hud persistido', '  let hudEnabled = true;', "  let hudEnabled = GM_getValue('pi_hud', true);");
swap('hud toggle', '      hudEnabled = !hudEnabled;\n', "      hudEnabled = !hudEnabled;\n      GM_setValue('pi_hud', hudEnabled);\n");
// Onde cadastrar a chave e como abrir a ajuda: na extensao, pilula + popup + guia embutido
swap(
  'onde cadastrar a chave',
  "const KEY_WHERE = 'Depois clique na botao Market Evaluator (barra do Mercado, ao lado do Refresh) e cole no campo API Key.';",
  "const KEY_WHERE = 'Depois cole no campo API Key da botao Market Evaluator (barra do Mercado) ou do icone da extensao.';"
);
// Ajuda da chave: abre o guia embutido; se o background nao confirmar (ex.: navegador sem chrome.tabs,
// como alguns hubs), abre direto a pagina de chaves do Google AI Studio.
swap(
  'abrir ajuda da chave',
  "  function openKeyHelp() {\n    openUrl('https://aistudio.google.com/apikey');\n  }\n",
  "  function openKeyHelp() {\n" +
    "    const fallback = () => openUrl('https://aistudio.google.com/apikey');\n" +
    "    try {\n" +
    "      chrome.runtime\n" +
    "        .sendMessage({ type: 'OPEN_GUIDE', hash: 'chave' })\n" +
    "        .then((r) => { if (!r || !r.ok) fallback(); }, fallback);\n" +
    "    } catch (e) {\n" +
    "      fallback();\n" +
    "    }\n" +
    "  }\n"
);
// Contador de alts visivel no popup
swap(
  'alts no storage',
  '        localStorage.setItem(STORAGE_KEY, JSON.stringify(arr));\n      } catch (e) {}\n      updateBar();',
  "        localStorage.setItem(STORAGE_KEY, JSON.stringify(arr));\n        GM_setValue('pi_alt_skipped', altSkipped);\n      } catch (e) {}\n      updateBar();"
);
if (/unsafeWindow|window\.prompt/.test(engine)) fail('sobrou unsafeWindow/window.prompt no motor');

const content =
  '// GERADO por build-extension.js a partir do userscript v' + version + '. Nao edite: edite o userscript ou src/.\n' +
  fillKeys(read('content-prelude.js')) +
  engine +
  fillKeys(read('content-bridge.js'));

// ---------- saida ----------
function writeTarget(name, manifest) {
  const out = path.join(DIST, name);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'popup'), { recursive: true });
  fs.mkdirSync(path.join(out, 'data'), { recursive: true });
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(out, 'content.js'), content);
  fs.copyFileSync(path.join(SRC, 'inject.js'), path.join(out, 'inject.js'));
  fs.writeFileSync(path.join(out, 'background.js'), read('background.js').replace('/*@@SHARED@@*/', () => shared));
  fs.copyFileSync(path.join(SRC, 'popup/popup.html'), path.join(out, 'popup/popup.html'));
  fs.copyFileSync(path.join(SRC, 'popup/popup.css'), path.join(out, 'popup/popup.css'));
  fs.writeFileSync(
    path.join(out, 'popup/popup.js'),
    fillKeys(read('popup/popup.js')).replace('/*@@SHARED@@*/', () => shared)
  );
  fs.copyFileSync(path.join(SRC, 'data/seed_sales.json'), path.join(out, 'data/seed_sales.json'));
  fs.copyFileSync(path.join(ROOT, 'PRIVACY.md'), path.join(out, 'PRIVACY.md'));
  for (const dir of ['guia', 'icons']) {
    fs.mkdirSync(path.join(out, dir), { recursive: true });
    for (const f of fs.readdirSync(path.join(SRC, dir))) {
      fs.copyFileSync(path.join(SRC, dir, f), path.join(out, dir, f));
    }
  }
}

// Empacota com o tar do Windows (bsdtar): -a + extensao .zip gera zip com caminhos "/" (exigido pelas lojas)
const { spawnSync } = require('child_process');
function zipDir(cwd, zipPath, entries) {
  fs.rmSync(zipPath, { force: true });
  // no Windows usa o tar.exe do sistema (bsdtar); o "tar" do Git Bash e o GNU tar, que nao gera zip
  const tarBin =
    process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = spawnSync(tarBin, ['-a', '-c', '-f', path.relative(cwd, zipPath), ...entries], { cwd, encoding: 'utf8' });
  const head = fs.existsSync(zipPath) ? fs.readFileSync(zipPath).subarray(0, 2).toString('latin1') : '';
  if (r.status !== 0 || head !== 'PK') {
    console.warn('AVISO: nao gerei ' + path.basename(zipPath) + ' (precisa do tar do Windows). ' + (r.stderr || ''));
    fs.rmSync(zipPath, { force: true });
    return false;
  }
  return true;
}

const base = JSON.parse(read('manifest.base.json').replace('@@VERSION@@', version));
writeTarget('chrome', Object.assign({}, base, { background: { service_worker: 'background.js' } }));
writeTarget(
  'firefox',
  Object.assign({}, base, {
    background: { scripts: ['background.js'] },
    browser_specific_settings: {
      gecko: {
        id: 'pokeidle-market-evaluator@comunidade',
        // data_collection_permissions exige Firefox 140+ (desktop) e 142+ (Android)
        strict_min_version: '140.0',
        // A ficha do anuncio (conteudo do site) vai para o Google quando o usuario clica em Auditar com chave
        data_collection_permissions: { required: ['websiteContent'] },
      },
      gecko_android: { strict_min_version: '142.0' },
    },
  })
);

// Pacotes para as lojas + codigo-fonte (a Mozilla pede quando o JS e gerado por build)
const files = ['manifest.json', 'content.js', 'inject.js', 'background.js', 'PRIVACY.md', 'popup', 'data', 'guia', 'icons'];
const zips = [];
for (const t of ['chrome', 'firefox']) {
  const z = path.join(DIST, 'market-evaluator-' + t + '-' + version + '.zip');
  if (zipDir(path.join(DIST, t), z, files)) zips.push(path.basename(z));
}
const srcZip = path.join(DIST, 'market-evaluator-codigo-fonte-' + version + '.zip');
// o userscript (fonte do motor) entra no pacote por uma copia temporaria, que depois e apagada
const usCopy = path.join(ROOT, 'pokeidle-market-evaluator.user.js');
const tmpCopy = path.resolve(USERSCRIPT) !== path.resolve(usCopy);
if (tmpCopy) fs.copyFileSync(USERSCRIPT, usCopy);
const okSrc = zipDir(ROOT, srcZip, ['README.md', 'PRIVACY.md', 'build-extension.js', 'make-icons.js', 'pokeidle-market-evaluator.user.js', 'src']);
if (tmpCopy) fs.rmSync(usCopy, { force: true });
if (okSrc) zips.push(path.basename(srcZip));
// remove zips de versoes/nome antigos
for (const f of fs.readdirSync(DIST)) {
  if (f.endsWith('.zip') && !zips.includes(f)) fs.rmSync(path.join(DIST, f));
}
console.log('OK v' + version + ' -> dist/chrome e dist/firefox | content.js ' + Math.round(content.length / 1024) + ' KB');
if (zips.length) console.log('Pacotes: ' + zips.join(', '));
