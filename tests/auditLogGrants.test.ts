import { describe, expect, it } from "vitest";
import "./setup.js";
import { adminPool } from "./setup.js";
import { getPool } from "../src/db.js";
import { createCustomer, createOrder } from "./fixtures.js";

describe("audit_log is insert-only at the DB grant level (invariant 6)", () => {
  it("the app role (mcp_app) cannot UPDATE audit_log rows", async () => {
    const customerId = await createCustomer({ riskScore: 5 });
    const orderId = await createOrder({
      customerId,
      stallReason: "bad_address",
      totalAmount: 10,
      paidAmount: 10,
    });
    await adminPool.query(
      `insert into audit_log (order_id, actor, before_state, after_state) values ($1, 'test', '{}', '{}')`,
      [orderId],
    );

    await expect(
      getPool().query(`update audit_log set actor = 'tampered' where order_id = $1`, [orderId]),
    ).rejects.toThrow(/permission denied/i);
  });

  it("the app role (mcp_app) cannot DELETE audit_log rows", async () => {
    const customerId = await createCustomer({ riskScore: 5 });
    const orderId = await createOrder({
      customerId,
      stallReason: "bad_address",
      totalAmount: 10,
      paidAmount: 10,
    });
    await adminPool.query(
      `insert into audit_log (order_id, actor, before_state, after_state) values ($1, 'test', '{}', '{}')`,
      [orderId],
    );

    await expect(
      getPool().query(`delete from audit_log where order_id = $1`, [orderId]),
    ).rejects.toThrow(/permission denied/i);
  });
});
