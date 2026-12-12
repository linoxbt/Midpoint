/**
 * CoinGecko attribution, per https://brand.coingecko.com/resources/attribution-guide:
 * on-chain data served through the CoinGecko API is credited as
 * "Powered by Coingecko API", linked to the API page, placed directly above
 * or below the data it covers. Render it next to every data set that shows
 * CoinGecko data; never on pages that show none.
 */
export const COINGECKO_ATTRIBUTION_URL =
  "https://www.coingecko.com/en/api/?utm_source=midpoint&utm_medium=referral";

export function CoinGeckoAttribution({ className = "" }: { className?: string }) {
  return (
    <p className={`text-xs text-muted ${className}`}>
      <a
        href={COINGECKO_ATTRIBUTION_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="underline decoration-dotted underline-offset-2 hover:text-foreground"
      >
        Powered by Coingecko API
      </a>
    </p>
  );
}
