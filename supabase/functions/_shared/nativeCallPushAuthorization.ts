export type ClaimedNativeCallDelivery = {
  delivery_id: string;
  device_id: string;
  expo_push_token: string;
  attempt_generation: number;
};

type AuthorizationRow = {
  delivery_id: string;
  attempt_generation: number;
  authorized: boolean;
  reason: string | null;
};

export type NativeCallPushResult = {
  delivery_id: string;
  attempt_generation: number;
  status: 'provider_ticketed' | 'failed' | 'stale_token';
  ticket_id: string | null;
  error_code: string | null;
  revoke_device: boolean;
};

export type NativeCallPushResultWriteFailure = {
  delivery_id: string;
  attempt_generation: number;
  error: unknown;
};

export function parseClaimedNativeCallDeliveries(result: unknown): ClaimedNativeCallDelivery[] {
  if (!Array.isArray(result)) throw new Error('Invalid native call push claim response');

  const seen = new Set<string>();
  return result.map((value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid native call push claim response');
    }

    const row = value as Record<string, unknown>;
    if (typeof row.delivery_id !== 'string' || row.delivery_id.length === 0
      || typeof row.device_id !== 'string' || row.device_id.length === 0
      || typeof row.expo_push_token !== 'string' || row.expo_push_token.length === 0
      || typeof row.attempt_generation !== 'number'
      || !Number.isInteger(row.attempt_generation)
      || row.attempt_generation < 1
      || seen.has(row.delivery_id)) {
      throw new Error('Invalid native call push claim response');
    }
    seen.add(row.delivery_id);
    return row as ClaimedNativeCallDelivery;
  });
}

export function filterAuthorizedNativeCallDeliveries(
  claimed: ClaimedNativeCallDelivery[],
  result: unknown,
): { authorized: ClaimedNativeCallDelivery[]; suppressed: number; unresolved: number } {
  if (!Array.isArray(result)) throw new Error('Invalid native call push authorization response');

  const claimedIds = new Set(claimed.map(({ delivery_id }) => delivery_id));
  const decisions = new Map<string, AuthorizationRow>();

  for (const value of result) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid native call push authorization response');
    }

    const row = value as Record<string, unknown>;
    if (typeof row.delivery_id !== 'string'
      || !claimedIds.has(row.delivery_id)
      || typeof row.attempt_generation !== 'number'
      || !Number.isInteger(row.attempt_generation)
      || row.attempt_generation < 1
      || typeof row.authorized !== 'boolean'
      || (row.reason !== null && typeof row.reason !== 'string')
      || (row.authorized && row.reason !== null)
      || (!row.authorized && (typeof row.reason !== 'string' || row.reason.length === 0))
      || decisions.has(row.delivery_id)) {
      throw new Error('Invalid native call push authorization response');
    }
    const claimedDelivery = claimed.find(({ delivery_id }) => delivery_id === row.delivery_id);
    if (!claimedDelivery || row.attempt_generation !== claimedDelivery.attempt_generation) {
      throw new Error('Invalid native call push authorization response');
    }
    decisions.set(row.delivery_id, row as AuthorizationRow);
  }

  const authorized = claimed.filter(({ delivery_id }) => decisions.get(delivery_id)?.authorized === true);
  return {
    authorized,
    suppressed: [...decisions.values()].filter(({ authorized: isAuthorized }) => !isAuthorized).length,
    unresolved: claimed.length - decisions.size,
  };
}

export function mapExpoTicketResults(
  deliveries: ClaimedNativeCallDelivery[],
  ticketResponse: unknown,
): NativeCallPushResult[] {
  if (!Array.isArray(ticketResponse)) {
    return deliveries.map((delivery) => ({
      delivery_id: delivery.delivery_id,
      attempt_generation: delivery.attempt_generation,
      status: 'failed',
      ticket_id: null,
      error_code: 'EXPO_TICKET_RESPONSE_INVALID',
      revoke_device: false,
    }));
  }

  return deliveries.map((delivery, index) => {
    const ticket = ticketResponse[index];
    const value = ticket !== null && typeof ticket === 'object' && !Array.isArray(ticket)
      ? ticket as Record<string, unknown>
      : null;
    const details = value?.details !== null && typeof value?.details === 'object'
      && !Array.isArray(value.details)
      ? value.details as Record<string, unknown>
      : null;
    const ticketError = typeof details?.error === 'string' && details.error.length > 0
      ? details.error
      : null;
    const stale = ticketError === 'DeviceNotRegistered';
    const successful = value?.status === 'ok'
      && typeof value.id === 'string'
      && value.id.trim().length > 0;

    return {
      delivery_id: delivery.delivery_id,
      attempt_generation: delivery.attempt_generation,
      status: stale ? 'stale_token' : successful ? 'provider_ticketed' : 'failed',
      ticket_id: successful ? value.id as string : null,
      error_code: stale
        ? 'DeviceNotRegistered'
        : successful
          ? null
          : ticketError ?? (ticket === undefined ? 'EXPO_TICKET_RESPONSE_MISSING' : 'EXPO_TICKET_ERROR'),
      revoke_device: stale,
    };
  });
}

export function createNativeCallPushFailures(
  deliveries: ClaimedNativeCallDelivery[],
  errorCode: string,
): NativeCallPushResult[] {
  return deliveries.map((delivery) => ({
    delivery_id: delivery.delivery_id,
    attempt_generation: delivery.attempt_generation,
    status: 'failed',
    ticket_id: null,
    error_code: errorCode,
    revoke_device: false,
  }));
}

export async function recordNativeCallPushResults(
  results: NativeCallPushResult[],
  record: (result: NativeCallPushResult) => Promise<{ error?: unknown }>,
): Promise<NativeCallPushResultWriteFailure[]> {
  const outcomes = await Promise.all(results.map(async (result) => {
    try {
      const { error } = await record(result);
      return error
        ? { delivery_id: result.delivery_id, attempt_generation: result.attempt_generation, error }
        : null;
    } catch (error) {
      return { delivery_id: result.delivery_id, attempt_generation: result.attempt_generation, error };
    }
  }));
  return outcomes.filter((outcome): outcome is NativeCallPushResultWriteFailure => outcome !== null);
}
