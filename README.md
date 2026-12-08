# Market Evaluator for PokeIdle

Preço justo e avaliação de ficha direto nos cards do Mercado do [PokeIdle](https://pokeidle.io), com análise opcional por IA (Google Gemini).

- Marca cada anúncio com um veredito: **COMPRA FORTE**, **JUSTO**, **CARO**, **BARATO (DEFEITO)**, **PEÇA ÚNICA** ou **SEM COMP.**
- Calcula o preço justo comparando com vendas parecidas (espécie, nível, nota, potência, shiny), com peso maior para vendas recentes e desconto de extras (TM AoE, Z-Move, refino).
- Avisa IVs baixos no ataque que a espécie usa e buracos nas defesas; reconhece espécies tank.
- Conhece os stats base e os golpes de todas as espécies do jogo.
- Com uma API Key gratuita do Gemini, explica cada anúncio dentro do card; sem chave, copia um texto pronto para colar em qualquer IA.

Extensão não oficial, feita pela comunidade. Não é afiliada ao PokeIdle.

## Instalar

- **Extensão (Chrome, Edge, Brave, Opera, Firefox):** baixe o zip da versão mais recente em [Releases](../../releases) ou instale pela loja (quando publicada).
- **Userscript (Tampermonkey):** instale o [`pokeidle-market-evaluator.user.js`](pokeidle-market-evaluator.user.js).

Use só um dos dois por vez.

## Estrutura

| Caminho | O que é |
|---|---|
| `pokeidle-market-evaluator.user.js` | O motor completo (Pokédex, preço justo, HUD, IA). Fonte única: a extensão é gerada a partir dele. |
| `build-pokedex.js` | Atualiza a Pokédex embutida a partir do CSV exportado do jogo. |
| `extensao/` | Extensão Manifest V3: build, código próprio, guia, ícones e textos das lojas. Veja [extensao/README.md](extensao/README.md). |

## Desenvolvimento

```powershell
# atualizar a Pokedex (CSV baixado do jogo)
node build-pokedex.js "C:\caminho\pokeidle-pokedex-AAAA-MM-DD.csv"

# gerar a extensao (pastas e zips em extensao/dist)
node extensao/build-extension.js
```

## Privacidade

Sem servidor próprio, sem telemetria. Tudo fica no navegador; a ficha só vai ao Google Gemini quando o usuário pede a análise com a própria chave. Detalhes em [extensao/PRIVACY.md](extensao/PRIVACY.md).

## Licença

[MIT](LICENSE)
