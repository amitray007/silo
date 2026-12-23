const openers = new WeakMap<Element, Element>();

export function rememberOpener(sheet: Element, opener: Element) {
  openers.set(sheet, opener);
}

/** What opened the sheet this control sits in: the control goes with its sheet, the opener stays. */
export function openerBehind(control: Element | null): Element | null {
  const sheet = control?.closest('.silo-sheet');
  const opener = sheet && openers.get(sheet);
  if (!opener) return null;
  return openerBehind(opener) ?? opener;
}
