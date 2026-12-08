# Publicação nas lojas: Market Evaluator for PokeIdle

Textos prontos para colar nos formulários da Chrome Web Store e do Firefox Add-ons (AMO).

## Arquivos para enviar

Gere sempre antes de enviar: `node build-extension.js`. Saem em `dist\`:

| Loja | Arquivo |
|---|---|
| Chrome Web Store (vale para Edge, Brave e Opera) | `dist\market-evaluator-chrome-5.3.zip` |
| Firefox Add-ons | `dist\market-evaluator-firefox-5.3.zip` |
| Firefox, código-fonte (se o revisor pedir) | `dist\market-evaluator-codigo-fonte-5.3.zip` |

Para cada versão nova, suba o `@version` no userscript (ex.: 5.4) antes de gerar. As lojas recusam um envio com a mesma versão.

## Antes do primeiro envio

- [ ] Testar no jogo de verdade, no Chrome e no Firefox.
- [ ] Publicar o `PRIVACY.md` num endereço público e anotar a URL (ex.: repositório ou GitHub Pages, ou um Gist).
- [ ] Tirar as capturas de tela (veja abaixo).
- [ ] Decidir sobre `src\data\seed_sales.json`: vazio (`[]`) ou com o seu export.
- [ ] Confirmar que os termos do PokeIdle permitem ferramentas de terceiros.

## Capturas de tela

Chrome: 1280×800 ou 640×400, de 1 a 5 imagens. Firefox: qualquer tamanho, ideal o mesmo.
Sugestão (tire do jogo real, com a extensão rodando):

1. Mercado com os cards marcados (COMPRA FORTE, JUSTO, CARO) e o botão Market Evaluator na barra de filtros.
2. Um card com o aviso laranja (ex.: `SPA:7`) e o veredito BARATO (DEFEITO).
3. A análise da IA aparecendo dentro de um card.
4. O menu do botão Market Evaluator aberto.
5. O guia "Como usar".

Evite mostrar nicks de outros jogadores nas capturas: recorte ou borre.

---

## Textos do anúncio

**Nome:** Market Evaluator for PokeIdle

**Resumo (até 132 caracteres):**
Preço justo e avaliação de ficha nos cards do Mercado do PokeIdle, com análise opcional por IA (Gemini).

**Categoria:** a mais próxima de jogos ou entretenimento que o formulário oferecer (Chrome); Games & Entertainment (Firefox).

**Descrição:**

> Saiba na hora se um pokémon do Mercado do PokeIdle está barato, justo ou caro, e se a ficha tem algum defeito que a nota do jogo não mostra.
>
> O QUE FAZ
> • Marca cada anúncio da vitrine com um veredito: COMPRA FORTE, JUSTO, CARO, BARATO (DEFEITO), PEÇA ÚNICA ou SEM COMP.
> • Calcula o preço justo comparando com vendas parecidas (espécie, nível, nota, potência, shiny), dando mais peso às vendas recentes e descontando extras como TM AoE, Z-Move e refino.
> • Mostra a confiança da estimativa e quantas vendas foram usadas.
> • Avisa IVs baixos no ataque que a espécie realmente usa (físico, especial ou misto) e buracos nas defesas. Reconhece espécies tank, onde o que importa é HP, DEF e SP.DEF.
> • Conhece os stats base e os golpes de todas as espécies do jogo.
> • Análise por IA opcional: com uma API Key gratuita do Google Gemini, o botão "Auditar Ficha" explica cada anúncio direto no card. Sem chave, ele copia um texto pronto para você colar em qualquer IA.
>
> COMO USAR
> Abra o Mercado no jogo. Um botão "Market Evaluator" aparece na barra de filtros, ao lado do Refresh. Navegue pelo Histórico Global (ou use "+10 pags") para a extensão aprender os preços. Um guia completo abre na primeira instalação.
>
> PRIVACIDADE
> • Sem servidor próprio, sem telemetria, sem rastreamento.
> • Vendas, preferências e API Key ficam só no seu navegador. Os nicks de vendedores e compradores nunca são guardados.
> • A ficha só é enviada ao Google Gemini quando você clica em "Auditar Ficha" com uma chave cadastrada.
> • Com a Auto-busca desligada (padrão), a extensão não manda nada extra ao servidor do jogo: só lê o que você já vê.
>
> Extensão não oficial, feita pela comunidade. Não é afiliada ao PokeIdle.

---

## Chrome Web Store: aba Privacidade

**Finalidade única:**
Avaliar anúncios do Mercado do jogo PokeIdle, mostrando o preço justo e os defeitos da ficha de cada pokémon diretamente nos cards do mercado.

**Justificativa das permissões:**

- `storage`: Guardar no próprio navegador a base de vendas do mercado usada para calcular o preço justo, as preferências (HUD, auto-busca) e a API Key do Gemini informada pelo usuário.
- Acesso a `https://pokeidle.io/*`: Ler as mensagens de mercado que o jogo já recebe na aba e desenhar o veredito em cada card do Mercado. A extensão só roda nesse site.
- Acesso a `https://generativelanguage.googleapis.com/*`: Enviar a ficha do anúncio ao Google Gemini quando o usuário clica em "Auditar Ficha (IA)" e cadastrou a própria API Key. Sem chave, nada é enviado.

**Código remoto:** Não. Todo o código está no pacote. A chamada ao Gemini envia só dados (a ficha) e recebe só texto, que é exibido como texto.

**Uso de dados (marque):**
- Conteúdo do site: SIM. Dados do anúncio (ficha do pokémon e preço) são enviados ao Google Gemini, apenas por ação do usuário e com a chave dele.
- Todo o resto (informações pessoais, saúde, financeiras, autenticação, comunicações pessoais, localização, histórico de navegação, atividade do usuário): NÃO.

**Declarações (marque as três):**
- Não vendo nem transfiro dados de usuários a terceiros fora dos casos de uso aprovados.
- Não uso nem transfiro dados para fins não relacionados à finalidade única.
- Não uso nem transfiro dados para avaliar crédito ou para empréstimos.

**URL da política de privacidade:** (o endereço público do seu PRIVACY.md)

---

## Firefox Add-ons (AMO)

- Envie em **Submit a New Add-on** › **On this site** (aparece na loja).
- O manifesto declara `data_collection_permissions: websiteContent` (a ficha do anúncio vai ao Google quando o usuário pede a análise). O Firefox mostra isso na instalação.
- Versão mínima: Firefox 140.

**Código-fonte:** quando perguntar se usa geradores de código, responda **Sim** e envie `market-evaluator-codigo-fonte-5.3.zip`.

**Notas para o revisor (cole no campo "Notes to Reviewer"):**

> content.js is generated by build-extension.js: it concatenates src/content-prelude.js, the engine taken unchanged from pokeidle-market-evaluator.user.js (the original userscript), and src/content-bridge.js. Nothing is minified or obfuscated.
> Build: Node.js 18+ on Windows (it uses the system tar.exe to create the zips). Run `node build-extension.js` in the source folder; output goes to dist/firefox/. The generated files are byte-identical to the submitted package.
> Testing needs a free PokeIdle account (https://pokeidle.io): open the Market (Mercado) to see the verdict on each listing. The Gemini feature only runs after the user saves their own API key and clicks "Auditar Ficha (IA)".

---

## Passo a passo

### Chrome Web Store
1. Acesse https://chrome.google.com/webstore/devconsole e crie a conta de desenvolvedor (taxa única de US$ 5; a conta Google precisa de verificação em duas etapas).
2. **Novo item** › envie `market-evaluator-chrome-5.3.zip`.
3. **Detalhes da página na loja:** nome, resumo, descrição, categoria, idioma (Português do Brasil), ícone (já vem no pacote) e capturas.
4. **Privacidade:** cole os textos acima.
5. **Distribuição:** Público (ou Não listado, para só quem tiver o link).
6. **Enviar para revisão.** Pode levar de alguns dias a algumas semanas.

### Firefox
1. Acesse https://addons.mozilla.org/developers e entre com uma conta Firefox (gratuita).
2. **Submit a New Add-on** › **On this site** › envie `market-evaluator-firefox-5.3.zip`.
3. Responda sobre código-fonte (Sim) e envie o pacote de código-fonte.
4. Preencha nome, resumo, descrição, categoria, capturas, URL da política de privacidade e as notas para o revisor.
5. Envie. A versão pode ficar disponível logo após a validação automática e ser revisada depois.
