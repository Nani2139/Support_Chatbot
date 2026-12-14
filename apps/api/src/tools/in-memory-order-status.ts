import type { OrderRecord, OrderStatusLookup } from "./order-status.js";

export class InMemoryOrderStatusLookup implements OrderStatusLookup {
  constructor(private readonly orders: ReadonlyMap<string, OrderRecord>) {}

  findByOrderNumber(orderNumber: string): OrderRecord | null {
    return this.orders.get(orderNumber) ?? null;
  }
}
