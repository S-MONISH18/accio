import { Prisma } from '@prisma/client';

export function toMoneyNumber(value: Prisma.Decimal | number | string): number {
  const dec = new Prisma.Decimal(value);
  return Number(dec.toFixed(2));
}

export function moneyEquals(
  a: Prisma.Decimal | number | string,
  b: Prisma.Decimal | number | string,
): boolean {
  const da = new Prisma.Decimal(a).toDecimalPlaces(2);
  const db = new Prisma.Decimal(b).toDecimalPlaces(2);
  return da.equals(db);
}

export function sumOrderItems(
  items: Array<{ quantity: number; unitPrice: Prisma.Decimal | number | string }>,
): Prisma.Decimal {
  return items.reduce(
    (acc, item) =>
      acc.add(new Prisma.Decimal(item.unitPrice).mul(new Prisma.Decimal(item.quantity))),
    new Prisma.Decimal(0),
  ).toDecimalPlaces(2);
}
