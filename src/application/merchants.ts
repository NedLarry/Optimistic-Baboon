import { type Mode, NotFoundError } from '../domain/common.js';
import { ApiKey, type ApiKeyKind, Merchant } from '../domain/merchants.js';
import { ApiKeys } from './crypto.js';
import { type MerchantKeysDto, type RolledKeyDto, merchantDto } from './dtos.js';
import type { ApiKeyRepository, Clock, MerchantRepository, UnitOfWork } from './ports.js';

export interface AuthenticatedKey {
  keyId: string;
  merchantId: string;
  mode: Mode;
  kind: ApiKeyKind;
}

export type AuthenticationResult =
  | { key: AuthenticatedKey; failure?: undefined }
  | { key?: undefined; failure: 'UnknownKey' | 'LiveModeNotEnabled' };

export class MerchantService {
  constructor(
    private readonly merchants: MerchantRepository,
    private readonly apiKeys: ApiKeyRepository,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  /**
   * Creates a merchant with test and live key pairs. The keys are in this result and nowhere
   * else — they are stored only as hashes.
   */
  async create(name: string, email: string) {
    const now = this.clock.now();
    const merchant = Merchant.create(name, email, now);

    return this.uow.inTransaction(async () => {
      await this.merchants.add(merchant);
      const issue = async (mode: Mode, kind: ApiKeyKind) => {
        const generated = ApiKeys.generate(mode, kind);
        await this.apiKeys.add(ApiKey.create(merchant.id, mode, kind, generated.hash, generated.last4, now));
        return generated.plaintext;
      };

      const keys: MerchantKeysDto = {
        testSecretKey: await issue('Test', 'Secret'),
        testPublicKey: await issue('Test', 'Public'),
        liveSecretKey: await issue('Live', 'Secret'),
        livePublicKey: await issue('Live', 'Public'),
      };
      return { merchant: merchantDto(merchant), keys };
    });
  }

  async get(merchantId: string) {
    return merchantDto(await this.require(merchantId));
  }

  async enableLive(merchantId: string) {
    const merchant = await this.require(merchantId);
    merchant.enableLive();
    await this.merchants.update(merchant);
    return merchantDto(merchant);
  }

  /** Revokes every active secret key for the merchant in `mode` and issues a new one. */
  async rollSecretKey(merchantId: string, mode: Mode): Promise<RolledKeyDto> {
    await this.require(merchantId);
    const now = this.clock.now();
    const generated = ApiKeys.generate(mode, 'Secret');

    await this.uow.inTransaction(async () => {
      await this.apiKeys.revokeActive(merchantId, mode, 'Secret', now);
      await this.apiKeys.add(ApiKey.create(merchantId, mode, 'Secret', generated.hash, generated.last4, now));
    });

    return { secretKey: generated.plaintext, mode: mode.toLowerCase(), createdAt: now };
  }

  async authenticate(rawKey: string): Promise<AuthenticationResult> {
    if (!ApiKeys.parse(rawKey)) return { failure: 'UnknownKey' };

    const found = await this.apiKeys.findActiveByHash(ApiKeys.hash(rawKey));
    if (!found) return { failure: 'UnknownKey' };
    if (!found.merchant.canUse(found.key.mode)) return { failure: 'LiveModeNotEnabled' };

    return { key: { keyId: found.key.id, merchantId: found.merchant.id, mode: found.key.mode, kind: found.key.kind } };
  }

  private async require(merchantId: string): Promise<Merchant> {
    const merchant = await this.merchants.getById(merchantId);
    if (!merchant) throw new NotFoundError(`Merchant '${merchantId}' was not found.`);
    return merchant;
  }
}
