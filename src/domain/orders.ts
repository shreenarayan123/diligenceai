import type pg from "pg";
import type { CustomerRow, OrderRow } from "../types.js";

export async function fetchOrder(
  client: pg.Pool | pg.PoolClient,
  orderId: string,
): Promise<OrderRow | undefined> {
  const { rows } = await client.query<OrderRow>(
    `select * from orders where id = $1`,
    [orderId],
  );
  return rows[0];
}

/** Locks the order row so concurrent resolve_order calls for the same order serialize. */
export async function fetchOrderForUpdate(
  client: pg.PoolClient,
  orderId: string,
): Promise<OrderRow | undefined> {
  const { rows } = await client.query<OrderRow>(
    `select * from orders where id = $1 for update`,
    [orderId],
  );
  return rows[0];
}

export async function fetchCustomer(
  client: pg.Pool | pg.PoolClient,
  customerId: string,
): Promise<CustomerRow | undefined> {
  const { rows } = await client.query<CustomerRow>(
    `select * from customers where id = $1`,
    [customerId],
  );
  return rows[0];
}
