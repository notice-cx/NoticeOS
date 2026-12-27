import type { TempoMppChain, TempoMppSettings } from './configuration.mjs';

export const TEMPO_MPP_SETTINGS_PATH = '/api/integrations/tempo-mpp';
export const TEMPO_MPP_SALE_PATH = '/api/tempo-mpp/sales';
export const TEMPO_MPP_SALE_LOOKUP_PATH = '/api/internal/tempo-sales';
export const TEMPO_MPP_SOURCE = 'tempo-mpp';
/** On a customer server, each product's sale-record token is its own connection: this, then the product. */
export const TEMPO_SALE_TOKEN_CONNECTION = 'tempo-sales/';
export const TEMPO_SALE_TOKEN_RE = /^[\x21-\x7e]{1,1024}$/u;

export const TEMPO_NETWORKS = {
  4217: { label: 'Tempo mainnet', rpc: 'https://rpc.tempo.xyz', explorer: 'https://explore.tempo.xyz' },
  42431: { label: 'Tempo testnet', rpc: 'https://rpc.moderato.tempo.xyz', explorer: 'https://explore.testnet.tempo.xyz' },
} satisfies Record<TempoMppChain, { label: string; rpc: string; explorer: string }>;

export function tempoMppScope(settings: TempoMppSettings): string {
  const mappings = settings.mappings.map(({ realm, asset }) => JSON.stringify([realm, asset])).sort();
  return JSON.stringify([settings.chainId, settings.wallet.toLowerCase(), settings.token.toLowerCase(), settings.startBlock, mappings]);
}

export type TempoMppPayment = {
  chainId: TempoMppChain;
  hash: string;
  logIndex: number;
  asset: string;
  baseUnits: string;
  settledAt: string;
  product: string | null;
  state: 'unmatched' | 'pending' | 'recorded' | 'test-payment' | 'amount-not-supported';
};

export interface TempoMppSetup {
  settings: TempoMppSettings | null;
  assets: { id: string; name: string }[];
  /** Products with a saved sale-record token; null where the installation's own file holds them. */
  saleTokens: string[] | null;
  scan: { lastAttemptAt: string; completedAt: string | null; failed: boolean; nextBlock: number } | null;
  payments: TempoMppPayment[];
  hasMore: boolean;
}
