import { Prisma } from '@prisma/client';
import {
  moneyEquals,
  sumOrderItems,
  toMoneyNumber,
} from '../../src/common/utils/decimal.util';

describe('Decimal Monetary Utilities', () => {
  test('sums items precisely without floating point drift', () => {
    const total = sumOrderItems([
      { quantity: 3, unitPrice: '0.10' },
      { quantity: 2, unitPrice: 125.15 },
    ]);
    expect(toMoneyNumber(total)).toBe(250.6);
  });

  test('compares decimal equality safely', () => {
    expect(moneyEquals(new Prisma.Decimal('250.00'), 250)).toBe(true);
    expect(moneyEquals('250.00', '250.01')).toBe(false);
  });
});
