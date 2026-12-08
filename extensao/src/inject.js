// Roda no contexto da PAGINA (world MAIN). Unica funcao: interceptar o WebSocket do jogo.
// - mensagens de mercado recebidas  -> CustomEvent 'PI_WS_IN'   (detail: string JSON)
// - fechamento do socket de mercado -> CustomEvent 'PI_WS_STATE' (detail: 'closed')
// - comandos do content.js          <- CustomEvent 'PI_WS_OUT'  (detail: string JSON)
(function () {
  'use strict';
  const root = document.documentElement;
  if (root && root.dataset.piInjected === '1') return; // ja injetado (manifesto + fallback)
  if (root) root.dataset.piInjected = '1';

  const NativeWebSocket = window.WebSocket;
  let marketWs = null;

  function PatchedWebSocket(url, protocols) {
    const ws = protocols !== undefined ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url);
    ws.addEventListener('message', (ev) => {
      const d = ev.data;
      // filtro barato: so repassa o que pode ser mensagem de mercado
      if (typeof d !== 'string' || d.indexOf('market') < 0) return;
      marketWs = ws;
      window.dispatchEvent(new CustomEvent('PI_WS_IN', { detail: d }));
    });
    ws.addEventListener('close', () => {
      if (ws === marketWs) window.dispatchEvent(new CustomEvent('PI_WS_STATE', { detail: 'closed' }));
    });
    return ws;
  }
  PatchedWebSocket.prototype = NativeWebSocket.prototype;
  PatchedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
  PatchedWebSocket.OPEN = NativeWebSocket.OPEN;
  PatchedWebSocket.CLOSING = NativeWebSocket.CLOSING;
  PatchedWebSocket.CLOSED = NativeWebSocket.CLOSED;
  window.WebSocket = PatchedWebSocket;

  window.addEventListener('PI_WS_OUT', (ev) => {
    const m = ev.detail;
    if (typeof m !== 'string') return;
    if (marketWs && marketWs.readyState === 1) marketWs.send(m);
  });
})();
