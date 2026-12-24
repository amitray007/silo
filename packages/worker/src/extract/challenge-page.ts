/** Match the verification screen, not an article that merely discusses bot protection. */
export function isChallengePage(document: Document): boolean {
  const heading = [
    document.title,
    ...Array.from(
      document.querySelectorAll('h1, h2'),
      (node) => node.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    ),
  ].join(' ');
  const headingMatches =
    /just a moment|verify (?:to continue|(?:that )?you(?:'re| are) (?:a )?human)|attention required|pardon our interruption|are you a (?:human|robot)|your access (?:to this (?:site|page) )?(?:has been|is) (?:blocked|denied|restricted)/i.test(
      heading,
    );
  const vendor = document.querySelector(
    '[id^="cf-chl"], #challenge-form, #px-captcha, [id^="datadome"], script[src*="captcha-delivery.com/"], script[src*="geo.captcha-delivery.com/"]',
  );
  // An article can use the same words as a challenge heading, so length or a vendor marker decides.
  if (headingMatches && vendor) return true;
  const text = shortPageText();
  if (text === undefined) return false;
  if (headingMatches) return true;
  const instruction =
    /checking (?:if )?(?:the |your )?(?:site )?connection is secure|enable javascript and cookies to continue|confirm (?:that )?you(?:'re| are) a human|(?:please )?verify (?:that )?you are (?:a )?human|press (?:and|&) hold to confirm|please enable js and disable any ad blocker|unusual traffic from your computer network/i;
  if (instruction.test(text)) return true;
  return Boolean(vendor && /verify|captcha|blocked|access denied|security check/i.test(text));

  // Nested, so the source injected into the browser page stays self-contained.
  // Walk text without cloning or mutating the document needed by embedded JSON.
  function shortPageText(): string | undefined {
    const walker = document.createTreeWalker(document.body, 4, {
      acceptNode(node) {
        return node.parentElement?.closest('script, style, template') ? 2 : 1;
      },
    });
    // Whitespace-collapsed text built node by node, so the walk can stop at the 5000-character
    // cap instead of reading the whole page. Collapsing a longer text only ever extends the
    // shorter one, so the cut-off never changes an answer.
    let compact = '';
    while (walker.nextNode()) {
      const piece = (walker.currentNode.textContent ?? '').replace(/\s+/g, ' ');
      compact += compact === '' || compact.endsWith(' ') ? piece.trimStart() : piece;
      if (compact.length - (compact.endsWith(' ') ? 1 : 0) >= 5000) return undefined;
    }
    return compact.trim();
  }
}
