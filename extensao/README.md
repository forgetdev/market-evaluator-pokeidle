# Market Evaluator for PokeIdle: extensão (Manifest V3)

A extensão é gerada a partir do userscript `pokeidle-market-evaluator.user.js` (na pasta de cima, ou ao lado deste arquivo no pacote de código-fonte). O motor (Pokédex, KNN, decomposição de extras, HUD, prompt da IA) é copiado sem alteração. Só a camada de plataforma muda.

## Gerar

Requer Node.js 18+ no Windows (os zips são feitos com o `tar.exe` do sistema).

```powershell
node build-extension.js
```

Saída em `dist/`:

- `dist/chrome/` e `dist/firefox/`: as pastas para carregar no navegador;
- `market-evaluator-chrome-<versão>.zip` e `market-evaluator-firefox-<versão>.zip`: para enviar às lojas;
- `market-evaluator-codigo-fonte-<versão>.zip`: código-fonte para o revisor da Mozilla.

Sempre que o userscript mudar, rode de novo. O build para com erro se algum trecho que ele adapta tiver mudado no userscript. A versão vem do `@version` do userscript.

Para publicar, veja [LOJAS.md](LOJAS.md).

## Instalar para testar

- **Chrome, Edge, Brave:** `chrome://extensions`, ligue o modo do desenvolvedor, **Carregar sem compactação**, escolha `dist/chrome`.
- **Firefox (140+):** `about:debugging#/runtime/this-firefox`, **Carregar extensão temporária**, escolha `dist/firefox/manifest.json`.

Desative o userscript no Tampermonkey antes, para não interceptar o jogo duas vezes. A base de vendas do userscript é somada automaticamente na primeira abertura do jogo. A API Key não migra: cadastre de novo no botão Market Evaluator do Mercado ou no ícone da extensão.

## O que trocou em relação ao userscript

| Userscript | Extensão |
|---|---|
| `unsafeWindow.WebSocket` | `inject.js` no contexto da página (`world: MAIN`; fallback por `<script src>`), ponte por `CustomEvent` `PI_WS_IN`, `PI_WS_OUT`, `PI_WS_STATE` |
| `localStorage`, `GM_getValue`, `GM_setValue` | `chrome.storage.local` (cache em memória, gravação assíncrona) |
| `GM_xmlhttpRequest` | `background.js` faz o `fetch` ao Gemini |
| `GM_setClipboard` | `navigator.clipboard` |
| ajuda da chave abre o AI Studio | ajuda da chave abre o guia embutido |
| HUD só em memória | HUD salvo e controlado também pelo popup |

## Arquivos

- `build-extension.js`: gera `dist/`.
- `make-icons.js`: gera os ícones em `src/icons/` (rode só se mudar o desenho).
- `src/inject.js`: patch do WebSocket.
- `src/content-prelude.js`, `src/content-bridge.js`: início e fim do `content.js`. O meio é o motor do userscript.
- `src/background.js`: chamada ao Gemini, abertura do guia e seed na instalação.
- `src/popup/`: chave, HUD, auto-busca, contadores, exportar e importar, link "Como usar".
- `src/guia/`: guia de uso embutido (abre na primeira instalação, pelo popup e pelo card sem chave). Sem recursos externos.
- `src/icons/`: ícones 16, 32, 48 e 128 px.
- `src/data/seed_sales.json`: base inicial carregada na instalação se o storage estiver vazio. Substitua `[]` pelo seu export (aceita a lista ou o arquivo do botão Exportar).
- `src/manifest.base.json`: manifesto comum. O build acrescenta `background` e, no Firefox, `browser_specific_settings`.
- `PRIVACY.md`: política de privacidade exigida pelas lojas.
- `LOJAS.md`: textos e passo a passo para publicar.
