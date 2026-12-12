/**
 * Blink links for a deal. The Actions API lives at /api/actions/deal/{deal};
 * /actions.json maps the deal page /d/{deal} to it, so Blink-aware clients
 * unfurl the plain deal link too. dial.to renders the Blink for everyone else.
 */
import type { DeployCluster } from "@midpoint/core/clusters";

export function actionUrl(appUrl: string, deal: string): string {
  return `${appUrl.replace(/\/+$/, "")}/api/actions/deal/${deal}`;
}

export function blinkUrl(appUrl: string, deal: string, cluster: DeployCluster): string {
  const q = new URLSearchParams({ action: `solana-action:${actionUrl(appUrl, deal)}` });
  if (cluster !== "mainnet-beta") q.set("cluster", cluster);
  return `https://dial.to/?${q}`;
}
