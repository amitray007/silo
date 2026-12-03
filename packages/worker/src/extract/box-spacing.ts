/** Standalone so rendered capture can inject the same boundary repair into the page. */
export function prepareBoxSpacing(document: Document, rendered = false): void {
  const elements = document.querySelectorAll('*');
  if (elements.length > 20_000) return;
  const skip = 'pre, code, textarea, script, style';
  const containers = 'a, button, li, td, th, dt, dd, summary, label';
  const tags = new Set(
    'div p h1 h2 h3 h4 h5 h6 section article header footer ul ol li dl dt dd table tr td th figure figcaption blockquote nav aside main form fieldset address hr'.split(
      ' ',
    ),
  );
  const displays = new Set(
    'block flex grid list-item table table-cell table-row flow-root inline-block inline-flex inline-grid'.split(
      ' ',
    ),
  );
  // Snapshot every style before inserting text: writes must not trigger repeated layout.
  const styles = new Map(
    rendered
      ? Array.from(
          elements,
          (element) => [element, document.defaultView?.getComputedStyle(element).display] as const,
        )
      : [],
  );
  const staticParents = new Map<Element, boolean>();
  const boundaries = new Map<Node, Set<Node | null>>();
  function boundary(parent: Node, left: Node | null, right: Node | null): void {
    if (!left || !right) return;
    const end = left.textContent ?? '';
    const start = right.textContent ?? '';
    if (!end || !start || /\s$/.test(end) || /^\s/.test(start)) return;
    let positions = boundaries.get(parent);
    if (!positions) {
      positions = new Set();
      boundaries.set(parent, positions);
    }
    positions.add(right);
  }
  function isSeparate(element: Element, parent: Element): boolean {
    if (rendered)
      return (
        !element.closest(skip) &&
        (displays.has(styles.get(element) ?? '') ||
          /^(inline-)?(flex|grid)$/.test(styles.get(parent) ?? ''))
      );
    let allowed = staticParents.get(parent);
    if (allowed === undefined) {
      // Static block tags cannot themselves match the exclusion selector.
      allowed = !!parent.closest(containers) && !parent.closest(skip);
      staticParents.set(parent, allowed);
    }
    return allowed;
  }
  for (const element of elements) {
    if (!rendered && !tags.has(element.localName)) continue;
    const parent = element.parentElement;
    if (!parent) continue;
    const left = element.previousSibling;
    const right = element.nextSibling;
    if ((!left && !right) || !isSeparate(element, parent)) continue;
    boundary(parent, left, element);
    boundary(parent, element, right);
  }
  // Bound once: jsdom's document named-property proxy rescans the whole document on every
  // property lookup after a DOM mutation, which makes a per-node lookup quadratic.
  const createText = document.createTextNode.bind(document);
  for (const [parent, positions] of boundaries)
    for (const right of positions) parent.insertBefore(createText(' '), right);
}
