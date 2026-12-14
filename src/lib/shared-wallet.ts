import {
  createSharedWalletAppHelper,
  normalizeSharedWalletId,
  SHARED_WALLET_PROTOCOL,
  type SharedWalletPaymentResult,
  type SharedWalletSnapshot,
} from '@iris/wallet';

export const sharedWallet = createSharedWalletAppHelper({
  origin: import.meta.env?.VITE_IRIS_WALLET_ORIGIN,
});

let flagApplied = false;

export function isSharedWalletEnabled(): boolean {
  if (!flagApplied && typeof window !== 'undefined') {
    flagApplied = true;
    return sharedWallet.applyFlag().enabled;
  }
  return sharedWallet.isEnabled();
}

export function automaticZapFeeLimit(sats: number): number {
  return Math.max(3, Math.ceil(sats * 0.02));
}

export async function getSharedWalletSnapshot(): Promise<SharedWalletSnapshot | null> {
  if (!isSharedWalletEnabled()) return null;
  const walletId = sharedWallet.getSelectedWalletId();
  return sharedWallet.getClient().getSnapshot(walletId);
}

export async function payZapWithSharedWallet(
  invoice: string,
  expectedSats: number,
  intentId: string,
): Promise<SharedWalletPaymentResult> {
  const walletId = sharedWallet.getSelectedWalletId();
  return sharedWallet.getClient().payInvoice({
    walletId,
    invoice,
    expectedBits: expectedSats,
    intentId,
    maxFeeBits: automaticZapFeeLimit(expectedSats),
    purpose: 'zap',
  });
}

export function getSharedWalletEmbedUrl(theme: 'dark' | 'light'): string {
  return sharedWallet.getEmbedUrl({ theme });
}

export function getSharedWalletManageUrl(): string {
  return sharedWallet.getManageUrl();
}

export function handleSharedWalletEmbedMessage(event: MessageEvent): string | null {
  if (event.origin !== sharedWallet.origin) return null;
  const data = event.data as { protocol?: string; type?: string; walletId?: unknown } | null;
  if (!data || data.protocol !== SHARED_WALLET_PROTOCOL || data.type !== 'wallet-selected') {
    return null;
  }
  const walletId = normalizeSharedWalletId(data.walletId);
  if (!walletId) return null;
  return sharedWallet.setSelectedWalletId(walletId);
}
