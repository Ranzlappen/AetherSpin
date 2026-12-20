import { describe, it, expect } from 'vitest';
import { CURRENCY_DISPLAY, currencyDisplay } from './currencies';
import { formatCurrency } from './gameConfig';

describe('currency display', () => {
  it('formats symbol-first currencies with their fixed decimals', () => {
    expect(formatCurrency(1234.5, 'USD')).toBe('$1,234.50');
    expect(formatCurrency(10, 'CAD')).toBe('CA$10.00');
    expect(formatCurrency(1500, 'JPY')).toBe('¥1,500');
    expect(formatCurrency(25000, 'IDR')).toBe('Rp25,000');
    expect(formatCurrency(10, 'PEN')).toBe('10.00\u00a0S/');
  });

  it('formats symbol-after currencies (joined by a no-break space)', () => {
    expect(formatCurrency(10, 'PLN')).toBe('10.00\u00a0zł');
    expect(formatCurrency(20000, 'VND')).toBe('20,000\u00a0₫');
    expect(formatCurrency(10, 'CLP')).toBe('10\u00a0CLP');
  });

  it('formats the Stake.us social-casino currencies', () => {
    expect(formatCurrency(1000, 'XGC')).toBe('1,000\u00a0GC');
    expect(formatCurrency(12.5, 'XSC')).toBe('12.50\u00a0SC');
  });

  it('falls back to the code itself for unlisted currencies', () => {
    expect(formatCurrency(0.5, 'BTC')).toBe('0.50\u00a0BTC');
    expect(currencyDisplay('ltc')).toEqual({ symbol: 'LTC', decimals: 2, symbolAfter: true });
  });

  it('is case-insensitive and uses the locale only for digit grouping', () => {
    expect(formatCurrency(1234.5, 'eur', 'de-DE')).toBe('€1.234,50');
    expect(formatCurrency(1234.5, 'usd', 'not-a-locale!')).toBe('$1234.50');
  });

  it('puts the sign before the symbol and never shows -0', () => {
    expect(formatCurrency(-5, 'USD')).toBe('-$5.00');
    expect(formatCurrency(-5, 'PLN')).toBe('-5.00\u00a0zł');
    expect(formatCurrency(-0.2, 'JPY')).toBe('¥0');
  });

  it('every table entry is well formed', () => {
    for (const [code, d] of Object.entries(CURRENCY_DISPLAY)) {
      expect(code).toMatch(/^[A-Z]{3}$/);
      expect(d.symbol.length).toBeGreaterThan(0);
      expect([0, 2]).toContain(d.decimals);
    }
  });
});
