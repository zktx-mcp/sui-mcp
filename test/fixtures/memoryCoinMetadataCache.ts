import type {
  CoinMetadataCache,
  CoinMetadataCacheLookup,
  CoinMetadataCacheRecord,
  SuiCoinInfoClient
} from "../../src/core/read/coinMetadata.js";

export class MemoryCoinMetadataCache implements CoinMetadataCache {
  readonly records = new Map<string, CoinMetadataCacheRecord>();

  async getCoinMetadata(input: {
    coinType: string;
    chainIdentifier: string;
    now: Date;
  }): Promise<CoinMetadataCacheLookup> {
    const record = this.records.get(keyFor(input.coinType, input.chainIdentifier));
    if (!record) {
      return { status: "miss" };
    }
    return record.expiresAt > input.now.toISOString()
      ? { status: "hit", record }
      : { status: "expired", record };
  }

  async setCoinMetadata(record: CoinMetadataCacheRecord): Promise<void> {
    this.records.set(keyFor(record.coinType, record.chainIdentifier), record);
  }
}

// The node's coin RPC. `read` gives the metadata the node holds for the coin,
// null when it holds none, and throws when the call fails.
export function coinInfoService(
  read: (request: { coinType: string }) => Promise<{
    coinMetadata: { decimals?: number; symbol?: string; name?: string } | null;
  }>
): SuiCoinInfoClient["stateService"] {
  return {
    getCoinInfo: request => ({
      response: read(request).then(({ coinMetadata }) => ({
        coinType: request.coinType,
        ...(coinMetadata ? { metadata: coinMetadata } : {})
      }))
    })
  };
}

function keyFor(coinType: string, chainIdentifier: string): string {
  return `${chainIdentifier}:${coinType}`;
}
