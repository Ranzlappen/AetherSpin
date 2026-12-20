/**
 * How each wallet currency the Stake Engine RGS can send is displayed: symbol,
 * fixed number of decimals, and whether the symbol trails the number.
 *
 * Mirrors the `CurrencyMeta` table of Stake's own frontend SDK (the
 * `stake-engine` npm package, `src/helpers.ts`), so amounts read the same as
 * in every other Stake Engine game: `¥10`, `10 ₫`, `10.00 zł`, `10 GC`.
 * XGC (Gold Coins) and XSC (Stake Cash) are Stake.us social-casino currencies.
 *
 * Currency only affects display; payouts are multipliers of the bet.
 */

/** Display rules for one currency. */
export interface CurrencyDisplay {
  /** Symbol or label shown next to the amount. */
  symbol: string;
  /** Fixed number of decimals. */
  decimals: number;
  /** Symbol after the number (`10.00 zł`) instead of before (`$10.00`). */
  symbolAfter?: boolean;
}

export const CURRENCY_DISPLAY: Readonly<Record<string, CurrencyDisplay>> = {
  USD: { symbol: '$', decimals: 2 },
  CAD: { symbol: 'CA$', decimals: 2 },
  JPY: { symbol: '¥', decimals: 0 },
  EUR: { symbol: '€', decimals: 2 },
  RUB: { symbol: '₽', decimals: 2 },
  CNY: { symbol: 'CN¥', decimals: 2 },
  PHP: { symbol: '₱', decimals: 2 },
  INR: { symbol: '₹', decimals: 2 },
  IDR: { symbol: 'Rp', decimals: 0 },
  KRW: { symbol: '₩', decimals: 0 },
  BRL: { symbol: 'R$', decimals: 2 },
  MXN: { symbol: 'MX$', decimals: 2 },
  DKK: { symbol: 'KR', decimals: 2, symbolAfter: true },
  PLN: { symbol: 'zł', decimals: 2, symbolAfter: true },
  VND: { symbol: '₫', decimals: 0, symbolAfter: true },
  TRY: { symbol: '₺', decimals: 2 },
  CLP: { symbol: 'CLP', decimals: 0, symbolAfter: true },
  ARS: { symbol: 'ARS', decimals: 2, symbolAfter: true },
  PEN: { symbol: 'S/', decimals: 2, symbolAfter: true },
  NGN: { symbol: '₦', decimals: 0 },
  SAR: { symbol: 'SAR', decimals: 2, symbolAfter: true },
  ILS: { symbol: 'ILS', decimals: 2, symbolAfter: true },
  AED: { symbol: 'AED', decimals: 2, symbolAfter: true },
  TWD: { symbol: 'NT$', decimals: 2 },
  NOK: { symbol: 'kr', decimals: 2 },
  KWD: { symbol: 'KD', decimals: 2 },
  JOD: { symbol: 'JD', decimals: 2 },
  CRC: { symbol: '₡', decimals: 2 },
  TND: { symbol: 'TND', decimals: 2, symbolAfter: true },
  SGD: { symbol: 'SG$', decimals: 2 },
  MYR: { symbol: 'RM', decimals: 2 },
  OMR: { symbol: 'OMR', decimals: 2, symbolAfter: true },
  QAR: { symbol: 'QAR', decimals: 2, symbolAfter: true },
  BHD: { symbol: 'BD', decimals: 2 },
  XGC: { symbol: 'GC', decimals: 0, symbolAfter: true },
  XSC: { symbol: 'SC', decimals: 2, symbolAfter: true },
};

/**
 * Display rules for a currency code (case-insensitive). An unlisted code, such
 * as a crypto ticker, shows its own code after the number with 2 decimals,
 * the same fallback Stake's SDK uses.
 */
export function currencyDisplay(code: string): CurrencyDisplay {
  const key = code.trim().toUpperCase();
  return CURRENCY_DISPLAY[key] ?? { symbol: key || '?', decimals: 2, symbolAfter: true };
}
