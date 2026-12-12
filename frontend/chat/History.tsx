import { memo, useEffect, useRef } from 'react';
import type { Thread } from './types';
import { Icon } from './Messages';

const titleMotion = matchMedia('(prefers-reduced-motion: reduce)');
const titleHover = matchMedia('(hover: hover)');

const ThreadButton = memo(function ThreadButton({ id, title, active, select }: {
  id: string; title: string; active: boolean; select: (id: string) => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const viewportRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const button = buttonRef.current!, viewport = viewportRef.current!;
    let timer: number | undefined;
    function reset() {
      clearTimeout(timer);
      timer = undefined;
      viewport.removeAttribute('data-panning');
      viewport.removeAttribute('data-pan-end');
    }
    function sync() {
      const overflow = viewport.hasAttribute('data-overflow');
      if (overflow && titleMotion.matches) button.title = title;
      else button.removeAttribute('title');
      const engaged = button.matches(':focus-visible') || titleHover.matches && button.matches(':hover');
      if (titleMotion.matches || !overflow || !engaged) {
        reset();
        return;
      }
      if (timer !== undefined) return;
      viewport.setAttribute('data-panning', '');
      const schedule = (delay: number) => {
        timer = window.setTimeout(() => {
          viewport.toggleAttribute('data-pan-end');
          schedule(Number(viewport.dataset.panTime) + 650);
        }, delay);
      };
      schedule(320);
    }
    const sizes = new ResizeObserver(() => {
      const distance = (viewport.firstElementChild as HTMLElement).offsetWidth - viewport.clientWidth;
      const overflow = viewport.clientWidth > 0 && distance > 0;
      viewport.toggleAttribute('data-overflow', overflow);
      if (overflow) {
        const duration = Math.min(6500, Math.max(650, distance * 27));
        viewport.dataset.panTime = String(duration);
        viewport.style.setProperty('--chat-thread-distance', distance + 'px');
        viewport.style.setProperty('--chat-thread-pan-time', duration + 'ms');
      }
      sync();
    });
    sizes.observe(viewport);
    sizes.observe(viewport.firstElementChild!);
    const events = ['pointerenter', 'pointerleave', 'focus', 'blur'];
    events.forEach(event => button.addEventListener(event, sync));
    titleMotion.addEventListener('change', sync);
    titleHover.addEventListener('change', sync);
    return () => {
      reset();
      sizes.disconnect();
      events.forEach(event => button.removeEventListener(event, sync));
      titleMotion.removeEventListener('change', sync);
      titleHover.removeEventListener('change', sync);
    };
  }, [title]);

  return <button ref={buttonRef} type="button" className="chat-thread"
    aria-current={active ? 'true' : undefined} onClick={() => select(id)}>
    <span className="chat-thread-viewport" ref={viewportRef}>
      <span className="chat-thread-label">{title}</span>
    </span>
  </button>;
});

export const History = memo(function History({ threads, active, compact, start, select }: {
  threads: Thread[]; active?: string; compact?: boolean; start: () => void; select: (id: string) => void;
}) {
  return <>
    <header>
      <h2>Conversations</h2>
      <button type="button" className="chat-button chat-icon" id={compact ? 'chat-menu-new' : 'chat-new'}
        aria-label="New chat" title="New chat" onClick={start}><Icon name="plus" /></button>
    </header>
    <div className="chat-threads" id={compact ? 'chat-menu-threads' : 'chat-threads'}>
      {threads.map(item => <ThreadButton key={item.id} id={item.id} title={item.title} active={item.id === active} select={select} />)}
    </div>
  </>;
});
