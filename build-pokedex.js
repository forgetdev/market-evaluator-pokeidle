// Regenera o bloco POKEDEX do userscript a partir do CSV da pokedex do jogo.
// Uso: node build-pokedex.js "C:\caminho\pokeidle-pokedex-AAAA-MM-DD.csv" [pokeidle-market-evaluator.user.js]
const fs = require('fs');
const csv = process.argv[2];
const target = process.argv[3] || __dirname + '/pokeidle-market-evaluator.user.js';
if (!csv) { console.error('uso: node build-pokedex.js <csv> [userscript]'); process.exit(1); }

const txt = fs.readFileSync(csv, 'utf8').replace(/^\uFEFF/, '');
const lines = txt.split(/\r?\n/).filter(Boolean);
const hdr = lines[0].split(',');
const col = (n) => hdr.indexOf(n);
const need = ['dex', 'especie', 'hp', 'atk', 'def', 'spatk', 'spdef', 'spd', 'categoria'];
for (const n of need) if (col(n) < 0) { console.error('coluna ausente no CSV: ' + n); process.exit(1); }

const sp = new Map();
for (const l of lines.slice(1)) {
  const c = l.split(',');
  if (c.length !== hdr.length) continue;
  const dex = c[col('dex')];
  if (!sp.has(dex)) {
    sp.set(dex, {
      name: c[col('especie')].replace(/[`$\|]/g, ''),
      st: ['hp', 'atk', 'def', 'spatk', 'spdef', 'spd'].map((k) => Number(c[col(k)])),
      cats: new Set(),
    });
  }
  sp.get(dex).cats.add(c[col('categoria')]);
}

const out = [];
for (const [dex, s] of [...sp.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
  const cat = s.cats.size > 1 ? 'B' : s.cats.has('F') ? 'F' : 'E';
  out.push(dex + '|' + s.name + '|' + s.st.join(',') + '|' + cat);
}

const block =
  '  // ==POKEDEX-BEGIN== (gerado por build-pokedex.js a partir do CSV da pokedex; nao editar a mao)\n' +
  '  // dex|especie|hp,atk,def,spatk,spdef,spd|pool de golpes (F=so fisico, E=so especial, B=ambos)\n' +
  '  const POKEDEX_RAW = `' + out.join('\n') + '`;\n' +
  '  // ==POKEDEX-END==';

let src = fs.readFileSync(target, 'utf8');
const re = /  \/\/ ==POKEDEX-BEGIN==[\s\S]*?\/\/ ==POKEDEX-END==/;
if (!re.test(src)) { console.error('marcadores POKEDEX-BEGIN/END nao encontrados'); process.exit(1); }
src = src.replace(re, () => block);
fs.writeFileSync(target, src);
console.log('especies gravadas:', out.length, '| bytes do bloco:', block.length);
