/* The outer app owns the launcher. The mini and full views share conversation storage. */
(() => {
  if (window !== top || !document.querySelector('.sidenav')) return;
  const launch = document.createElement('button');
  launch.type = 'button';
  launch.className = 'chat-launcher';
  launch.setAttribute('aria-label', 'Open mini chat');
  launch.setAttribute('aria-haspopup', 'dialog');
  launch.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 16a2 2 0 0 1-2 2H9l-5 3V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2Z"/><path d="M8 10h8m-8 4h5"/></svg>';
  const dialog = document.createElement('dialog');
  dialog.className = 'chat-drawer';
  dialog.setAttribute('aria-labelledby', 'chat-drawer-title');
  dialog.innerHTML = '<header><h2 id="chat-drawer-title">Stellar Chat</h2><a href="/chat" class="chat-button chat-full-link">Open full chat ↗</a><button class="chat-button chat-drawer-close" aria-label="Close mini chat" type="button">×</button></header>';
  const close = dialog.querySelector('button');
  close.addEventListener('click', () => dialog.close());
  dialog.querySelector('a').addEventListener('click', event => {
    dialog.close();
    if (window.stellarNavigate?.(new URL('/chat', location.origin))) event.preventDefault();
  });
  let frame;
  launch.addEventListener('click', () => {
    if (!frame) {
      frame = document.createElement('iframe');
      frame.title = 'Mini chat';
      frame.src = '/chat?mini=true';
      dialog.append(frame);
    }
    dialog.showModal();
    close.focus();
  });
  dialog.addEventListener('close', () => {
    frame?.contentWindow?.dispatchEvent(new Event('stellar:mini-chat-close'));
    if (!launch.hidden) launch.focus({ preventScroll: true });
  });
  const update = () => {
    launch.hidden = location.pathname === '/chat';
    if (launch.hidden && dialog.open) dialog.close();
  };
  window.addEventListener('stellar:section', update);
  window.addEventListener('popstate', update);
  document.body.append(launch, dialog);
  update();
})();
