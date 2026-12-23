import { useEffect } from 'react';
import { layoutMedia } from './breakpoints';

/** Software keyboards are far taller; a smaller gap is a scrollbar or browser chrome. */
const KEYBOARD_MIN_PX = 100;

/** Set on the root element, so overlays portaled to the body inherit the variables. */
export function useChatViewport() {
  useEffect(() => {
    const node = document.documentElement;
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      const keyboardOpen =
        matchMedia(layoutMedia.fullWindowReader).matches &&
        viewport.scale === 1 &&
        viewport.height < window.innerHeight - KEYBOARD_MIN_PX;
      if (keyboardOpen) {
        node.style.setProperty('--silo-chat-viewport-height', `${viewport.height}px`);
        node.style.setProperty('--silo-chat-viewport-top', `${viewport.offsetTop}px`);
      } else {
        node.style.removeProperty('--silo-chat-viewport-height');
        node.style.removeProperty('--silo-chat-viewport-top');
      }
    };
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    update();
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      node.style.removeProperty('--silo-chat-viewport-height');
      node.style.removeProperty('--silo-chat-viewport-top');
    };
  }, []);
}
