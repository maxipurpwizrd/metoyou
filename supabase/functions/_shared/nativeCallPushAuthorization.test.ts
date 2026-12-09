import { describe, expect, it } from "vitest";
import {
  createNativeCallPushFailures,
  filterAuthorizedNativeCallDeliveries,
  mapExpoTicketResults,
  parseClaimedNativeCallDeliveries,
  recordNativeCallPushResults,
  type ClaimedNativeCallDelivery,
} from "./nativeCallPushAuthorization";

const first: ClaimedNativeCallDelivery = {
  delivery_id: "delivery-a",
  device_id: "device-a",
  expo_push_token: "token-a",
  attempt_generation: 1,
};
const second: ClaimedNativeCallDelivery = {
  delivery_id: "delivery-b",
  device_id: "device-b",
  expo_push_token: "token-b",
  attempt_generation: 2,
};

describe("native call push authorization", () => {
  it("does not pass a claimed delivery to Expo when the server suppresses it", () => {
    expect(filterAuthorizedNativeCallDeliveries([first], [
      {
        delivery_id: first.delivery_id,
        attempt_generation: first.attempt_generation,
        authorized: false,
        reason: "INCOMING_CALLS_DISABLED",
      },
    ])).toEqual({ authorized: [], suppressed: 1, unresolved: 0 });
  });

  it("only passes server-authorized deliveries from a mixed claim", () => {
    expect(filterAuthorizedNativeCallDeliveries([first, second], [
      {
        delivery_id: first.delivery_id,
        attempt_generation: first.attempt_generation,
        authorized: false,
        reason: "INCOMING_CALLS_DISABLED",
      },
      {
        delivery_id: second.delivery_id,
        attempt_generation: second.attempt_generation,
        authorized: true,
        reason: null,
      },
    ])).toEqual({ authorized: [second], suppressed: 1, unresolved: 0 });
  });

  it("fails closed on malformed or unclaimed authorization results", () => {
    expect(() => filterAuthorizedNativeCallDeliveries([first], null)).toThrow(
      "Invalid native call push authorization response",
    );
    expect(() => filterAuthorizedNativeCallDeliveries([first], [
      {
        delivery_id: "unknown",
        attempt_generation: first.attempt_generation,
        authorized: true,
        reason: null,
      },
    ])).toThrow("Invalid native call push authorization response");
    expect(() => filterAuthorizedNativeCallDeliveries([first], [
      {
        delivery_id: first.delivery_id,
        attempt_generation: first.attempt_generation + 1,
        authorized: true,
        reason: null,
      },
    ])).toThrow("Invalid native call push authorization response");
  });

  it("parses claimed deliveries with a current positive generation", () => {
    expect(parseClaimedNativeCallDeliveries([first])).toEqual([first]);
    expect(() => parseClaimedNativeCallDeliveries([{
      ...first,
      attempt_generation: 0,
    }])).toThrow("Invalid native call push claim response");
  });

  it("maps Expo tickets to stable delivery IDs and generations by batch position", () => {
    expect(mapExpoTicketResults([first, second], [
      { status: "ok", id: "ticket-a" },
      { status: "error", details: { error: "DeviceNotRegistered" } },
    ])).toEqual([
      {
        delivery_id: first.delivery_id,
        attempt_generation: first.attempt_generation,
        status: "provider_ticketed",
        ticket_id: "ticket-a",
        error_code: null,
        revoke_device: false,
      },
      {
        delivery_id: second.delivery_id,
        attempt_generation: second.attempt_generation,
        status: "stale_token",
        ticket_id: null,
        error_code: "DeviceNotRegistered",
        revoke_device: true,
      },
    ]);
  });

  it("fails missing, malformed, and non-array Expo ticket responses per delivery", () => {
    expect(mapExpoTicketResults([first, second], [{ status: "ok", id: "ticket-a" }])).toMatchObject([
      { delivery_id: first.delivery_id, status: "provider_ticketed" },
      {
        delivery_id: second.delivery_id,
        attempt_generation: second.attempt_generation,
        status: "failed",
        error_code: "EXPO_TICKET_RESPONSE_MISSING",
      },
    ]);
    expect(mapExpoTicketResults([first], [{ status: "ok" }])).toMatchObject([
      { delivery_id: first.delivery_id, status: "failed", error_code: "EXPO_TICKET_ERROR" },
    ]);
    expect(mapExpoTicketResults([first], null)).toMatchObject([
      { delivery_id: first.delivery_id, status: "failed", error_code: "EXPO_TICKET_RESPONSE_INVALID" },
    ]);
  });

  it("surfaces an Expo success whose database result write failed", async () => {
    const [success] = mapExpoTicketResults([first], [{ status: "ok", id: "ticket-a" }]);
    const failures = await recordNativeCallPushResults([success], async (result) => {
      expect(result).toEqual(success);
      return { error: new Error("database write failed") };
    });

    expect(failures).toEqual([{
      delivery_id: first.delivery_id,
      attempt_generation: first.attempt_generation,
      error: new Error("database write failed"),
    }]);
  });

  it("records transport failures against the generation that was claimed", async () => {
    const results = createNativeCallPushFailures([first], "EXPO_TRANSPORT_ERROR");
    const writes: unknown[] = [];
    const failures = await recordNativeCallPushResults(results, async (result) => {
      writes.push(result);
      return {};
    });

    expect(writes).toEqual([{
      delivery_id: first.delivery_id,
      attempt_generation: first.attempt_generation,
      status: "failed",
      ticket_id: null,
      error_code: "EXPO_TRANSPORT_ERROR",
      revoke_device: false,
    }]);
    expect(failures).toEqual([]);
  });
});
