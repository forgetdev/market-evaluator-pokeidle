# Política de privacidade: Market Evaluator for PokeIdle

Última atualização: 7 de dezembro de 2026

## Resumo

- A extensão não tem servidor próprio e não coleta, vende nem compartilha dados com os desenvolvedores.
- Não há telemetria, análise de uso nem rastreamento.
- Tudo o que a extensão guarda fica no armazenamento local do seu navegador (`chrome.storage.local`).
- Dados só saem do seu navegador quando você clica em **Auditar Ficha (IA)**, e vão apenas para a API do Google Gemini, usando a sua própria chave.

## O que é armazenado no seu navegador

- **Vendas do mercado do PokeIdle** que você visualiza ao navegar no jogo: espécie, nível, nota, potência, qualidade, extras, preço, moeda e data. Os nicks de vendedor e comprador são usados só no momento da leitura, para descartar vendas entre contas da mesma pessoa, e não são guardados.
- **Preferências:** HUD ligado ou desligado, auto-busca ligada ou desligada, contador de vendas descartadas.
- **Sua API Key do Google AI Studio**, se você cadastrar uma no popup.

Você pode apagar tudo a qualquer momento pelo botão **Zerar** da barra, ou desinstalando a extensão.

## Comunicação com o jogo

A extensão lê as mensagens de mercado que o próprio jogo já recebe na sua aba. Com a **auto-busca** desligada (padrão), ela não envia nada ao servidor do jogo. Ligada, ela envia buscas de mercado por espécie, como se você mesmo as fizesse, com limite de frequência.

## Uso do Google Gemini (opcional)

Quando você clica em **Auditar Ficha (IA)** e tem uma chave cadastrada, a extensão envia ao Google (`generativelanguage.googleapis.com`):

- os dados da ficha do pokémon anunciado e o preço;
- um resumo de vendas parecidas da sua base local;
- a sua API Key, para autenticar a chamada.

Esse envio segue a política de privacidade e os termos da API do Google Gemini. Atenção: se a sua chave estiver no **nível gratuito** do Gemini, o Google pode usar o conteúdo enviado para melhorar os produtos dele; no nível pago, não. Os dados enviados são da ficha do pokémon e de vendas do mercado do jogo, sem nicks de jogadores. Sem chave cadastrada, nada é enviado: o botão apenas copia o texto para a sua área de transferência.

## Importação e exportação

Os botões de exportar e importar lidam com arquivos `.json` no seu computador. A extensão não envia esses arquivos a lugar nenhum.

## Contato

Dúvidas sobre esta política: abra uma issue no repositório do projeto.
