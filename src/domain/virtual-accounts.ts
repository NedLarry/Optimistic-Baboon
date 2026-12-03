import { ConflictError, DomainError, type Fields, Metadata, type Mode, Money, isBlank, newId, truncate } from './common.js';

/**
 * Nigeria Uniform Bank Account Number: nine serial digits and a check digit computed with the
 * bank's three-digit code. A sending bank validates the check digit before it will even
 * attempt a name lookup, so a virtual account number must be a valid NUBAN.
 */
export const Nuban = {
  weights: [3, 7, 3, 3, 7, 3, 3, 7, 3, 3, 7, 3] as const,

  checkDigit(bankCode: string, serial: string): number {
    if (!/^[0-9]{3}$/.test(bankCode)) throw new DomainError('A NUBAN bank code is three digits.');
    if (!/^[0-9]{9}$/.test(serial)) throw new DomainError('A NUBAN serial is nine digits.');
    const digits = bankCode + serial;
    let sum = 0;
    for (let i = 0; i < Nuban.weights.length; i++) sum += Number(digits[i]) * Nuban.weights[i]!;
    const check = 10 - (sum % 10);
    return check === 10 ? 0 : check;
  },

  create(bankCode: string, serial: string): string {
    return serial + Nuban.checkDigit(bankCode, serial);
  },

  isValid(bankCode: string, accountNumber: string): boolean {
    return /^[0-9]{10}$/.test(accountNumber) && Number(accountNumber[9]) === Nuban.checkDigit(bankCode, accountNumber.slice(0, 9));
  },
};

/** `Deactivated`: transfers into it are refused (the sending bank reverses them). */
export type VirtualAccountStatus = 'Active' | 'Deactivated';
export const VirtualAccountStatuses: readonly VirtualAccountStatus[] = ['Active', 'Deactivated'];

/**
 * A bank account number dedicated to one of a merchant's customers. Money the customer sends
 * to it by ordinary bank transfer is credited to the merchant, tagged with the customer's
 * `accountReference` — the way a wallet app gives each user an account to fund their wallet from.
 */
export class VirtualAccount {
  static readonly MaxReferenceLength = 100;
  static readonly MaxNameLength = 100;
  static readonly MaxEmailLength = 320;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  /** The merchant's own identifier for the customer (e.g. a user id). Unique per merchant and mode. */
  accountReference!: string;
  customerName!: string;
  customerEmail!: string | null;
  /** What a payer's bank shows on name lookup: "{Merchant}/{Customer}". */
  accountName!: string;
  accountNumber!: string;
  bankCode!: string;
  bankName!: string;
  currency!: string;
  metadata!: Record<string, string> | null;
  status!: VirtualAccountStatus;
  createdAt!: Date;
  updatedAt!: Date;

  static restore(props: Fields<VirtualAccount>): VirtualAccount {
    return Object.assign(new VirtualAccount(), props);
  }

  static create(args: {
    merchantId: string;
    mode: Mode;
    accountReference: string;
    customerName: string;
    customerEmail: string | null;
    merchantName: string;
    accountNumber: string;
    bankCode: string;
    bankName: string;
    currency: string;
    metadata: Record<string, string> | null;
    now: Date;
  }): VirtualAccount {
    const { accountReference, customerName, customerEmail } = args;
    if (isBlank(accountReference) || accountReference.length > VirtualAccount.MaxReferenceLength)
      throw new DomainError(`Account reference must be between 1 and ${VirtualAccount.MaxReferenceLength} characters.`);
    if (isBlank(customerName) || customerName.length > VirtualAccount.MaxNameLength)
      throw new DomainError(`Customer name must be between 1 and ${VirtualAccount.MaxNameLength} characters.`);
    if (customerEmail != null && (customerEmail.length > VirtualAccount.MaxEmailLength || !customerEmail.includes('@')))
      throw new DomainError('Customer email is not valid.');
    if (!Nuban.isValid(args.bankCode, args.accountNumber))
      throw new DomainError('Account number is not a valid NUBAN for its bank.');
    Money.ensureValidCurrency(args.currency);

    return VirtualAccount.restore({
      id: newId(args.now),
      merchantId: args.merchantId,
      mode: args.mode,
      accountReference: accountReference.trim(),
      customerName: customerName.trim(),
      customerEmail: customerEmail?.trim() ?? null,
      accountName: truncate(`${args.merchantName.trim()}/${customerName.trim()}`, VirtualAccount.MaxNameLength),
      accountNumber: args.accountNumber,
      bankCode: args.bankCode,
      bankName: args.bankName,
      currency: args.currency,
      metadata: Metadata.normalize(args.metadata),
      status: 'Active',
      createdAt: args.now,
      updatedAt: args.now,
    });
  }

  deactivate(now: Date): void {
    this.status = 'Deactivated';
    this.updatedAt = now;
  }

  reactivate(now: Date): void {
    this.status = 'Active';
    this.updatedAt = now;
  }

  ensureCanReceive(): void {
    if (this.status !== 'Active')
      throw new ConflictError('virtual_account_inactive', 'This account has been deactivated and cannot receive transfers.');
  }
}

/**
 * A bank transfer that landed on a virtual account. `sessionId` is the interbank session id
 * the sending bank assigned; the network may notify the same transfer more than once, and it
 * is credited once.
 */
export class VirtualAccountCredit {
  static readonly MaxSessionIdLength = 64;
  static readonly MaxNameLength = 100;
  static readonly MaxNarrationLength = 200;

  id!: string;
  merchantId!: string;
  mode!: Mode;
  virtualAccountId!: string;
  amount!: number;
  /** Instantly's fee for collecting the transfer. */
  fee!: number;
  currency!: string;
  sessionId!: string;
  senderName!: string | null;
  senderAccountNumber!: string | null;
  senderBankName!: string | null;
  narration!: string | null;
  receivedAt!: Date;
  /** The settlement that made this credit's funds available, once it has run. */
  settlementId!: string | null;

  static restore(props: Omit<Fields<VirtualAccountCredit>, 'netAmount'>): VirtualAccountCredit {
    return Object.assign(new VirtualAccountCredit(), props);
  }

  static create(args: {
    account: VirtualAccount;
    amount: number;
    fee: number;
    sessionId: string;
    senderName: string | null;
    senderAccountNumber: string | null;
    senderBankName: string | null;
    narration: string | null;
    now: Date;
  }): VirtualAccountCredit {
    Money.ensureValidAmount(args.amount);
    if (args.fee < 0 || args.fee > args.amount) throw new DomainError('Fee must be between zero and the amount.');
    if (isBlank(args.sessionId) || args.sessionId.length > VirtualAccountCredit.MaxSessionIdLength)
      throw new DomainError(`Session id must be between 1 and ${VirtualAccountCredit.MaxSessionIdLength} characters.`);

    return VirtualAccountCredit.restore({
      id: newId(args.now),
      merchantId: args.account.merchantId,
      mode: args.account.mode,
      virtualAccountId: args.account.id,
      amount: args.amount,
      fee: args.fee,
      currency: args.account.currency,
      sessionId: args.sessionId.trim(),
      senderName: clip(args.senderName, VirtualAccountCredit.MaxNameLength),
      senderAccountNumber: clip(args.senderAccountNumber, 10),
      senderBankName: clip(args.senderBankName, VirtualAccountCredit.MaxNameLength),
      narration: clip(args.narration, VirtualAccountCredit.MaxNarrationLength),
      receivedAt: args.now,
      settlementId: null,
    });
  }

  get netAmount(): number {
    return this.amount - this.fee;
  }

  markSettled(settlementId: string): void {
    if (this.settlementId != null)
      throw new ConflictError('credit_already_settled', 'This credit has already been settled.');
    this.settlementId = settlementId;
  }
}

function clip(value: string | null, max: number): string | null {
  if (value == null || isBlank(value)) return null;
  return truncate(value.trim(), max);
}
