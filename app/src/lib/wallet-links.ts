/**
 * Phones have no wallet extensions: a page opened in the phone's browser has
 * no wallet to connect. Phantom and Solflare open a page in their own in-app
 * browser, where the wallet is available, from these universal links.
 */
export function walletDeepLinks(pageUrl: string, origin: string): { name: string; href: string }[] {
  const url = encodeURIComponent(pageUrl);
  const ref = encodeURIComponent(origin);
  return [
    { name: "Phantom", href: `https://phantom.app/ul/browse/${url}?ref=${ref}` },
    { name: "Solflare", href: `https://solflare.com/ul/v1/browse/${url}?ref=${ref}` },
  ];
}

/** A phone or tablet browser, where wallets are apps rather than extensions. */
export function isMobileBrowser(userAgent: string, maxTouchPoints = 0): boolean {
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)) return true;
  // iPadOS reports a desktop Safari user agent but has touch.
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1;
}
