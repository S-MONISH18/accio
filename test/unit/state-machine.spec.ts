import { OrderStatus } from '@prisma/client';
import {
  canTransitionOrderStatus,
  isTerminalOrderStatus,
} from '../../src/common/utils/state-machine.util';

describe('Order State Machine', () => {
  const legalCases: Array<[OrderStatus, OrderStatus]> = [
    [OrderStatus.PLACED, OrderStatus.ACCEPTED],
    [OrderStatus.PLACED, OrderStatus.CANCELLED],
    [OrderStatus.ACCEPTED, OrderStatus.READY],
    [OrderStatus.ACCEPTED, OrderStatus.CANCELLED],
    [OrderStatus.READY, OrderStatus.PICKED_UP],
    [OrderStatus.READY, OrderStatus.CANCELLED],
    [OrderStatus.PICKED_UP, OrderStatus.DELIVERED],
  ];

  test.each(legalCases)('allows transition %s -> %s', (from, to) => {
    expect(canTransitionOrderStatus(from, to)).toBe(true);
  });

  const illegalCases: Array<[OrderStatus, OrderStatus]> = [
    [OrderStatus.PLACED, OrderStatus.READY],
    [OrderStatus.PLACED, OrderStatus.PICKED_UP],
    [OrderStatus.PLACED, OrderStatus.DELIVERED],
    [OrderStatus.PLACED, OrderStatus.PLACED],
    [OrderStatus.ACCEPTED, OrderStatus.PLACED],
    [OrderStatus.ACCEPTED, OrderStatus.PICKED_UP],
    [OrderStatus.ACCEPTED, OrderStatus.DELIVERED],
    [OrderStatus.READY, OrderStatus.PLACED],
    [OrderStatus.READY, OrderStatus.ACCEPTED],
    [OrderStatus.READY, OrderStatus.DELIVERED],
    [OrderStatus.PICKED_UP, OrderStatus.CANCELLED],
    [OrderStatus.PICKED_UP, OrderStatus.READY],
    [OrderStatus.DELIVERED, OrderStatus.CANCELLED],
    [OrderStatus.DELIVERED, OrderStatus.PLACED],
    [OrderStatus.DELIVERED, OrderStatus.PICKED_UP],
    [OrderStatus.CANCELLED, OrderStatus.PLACED],
    [OrderStatus.CANCELLED, OrderStatus.ACCEPTED],
    [OrderStatus.CANCELLED, OrderStatus.READY],
  ];

  test.each(illegalCases)('rejects illegal transition %s -> %s', (from, to) => {
    expect(canTransitionOrderStatus(from, to)).toBe(false);
  });

  test('identifies terminal statuses accurately', () => {
    expect(isTerminalOrderStatus(OrderStatus.DELIVERED)).toBe(true);
    expect(isTerminalOrderStatus(OrderStatus.CANCELLED)).toBe(true);
    expect(isTerminalOrderStatus(OrderStatus.PLACED)).toBe(false);
    expect(isTerminalOrderStatus(OrderStatus.ACCEPTED)).toBe(false);
    expect(isTerminalOrderStatus(OrderStatus.READY)).toBe(false);
    expect(isTerminalOrderStatus(OrderStatus.PICKED_UP)).toBe(false);
  });
});
