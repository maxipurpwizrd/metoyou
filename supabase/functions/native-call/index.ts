import {
  type AdminClient,
  authenticateUser,
  corsHeaders,
  isRecord,
  isResponse,
  isValidUuid,
  jsonResponse,
} from '../_shared/native.ts';
import {
  createNativeCallPushFailures,
  filterAuthorizedNativeCallDeliveries,
  mapExpoTicketResults,
  parseClaimedNativeCallDeliveries,
  recordNativeCallPushResults,
} from '../_shared/nativeCallPushAuthorization.ts';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const MAX_PUSH_BATCH = 100;
const MAX_SDP_PAYLOAD_BYTES = 60 * 1024;
const MAX_ICE_PAYLOAD_BYTES = 7 * 1024;
const textEncoder = new TextEncoder();

function hasOnlyKeys(value: Record<string, unknown>, allowedKeys: string[]): boolean {
  return Object.keys(value).every((key) => allowedKeys.includes(key));
}

function isWithinPayloadByteLimit(value: Record<string, unknown>, maxBytes: number): boolean {
  const serialized = JSON.stringify(value);
  // JSON.stringify UTF-8 bytes and PostgreSQL JSONB text bytes can differ.
  // These conservative limits leave room for that overhead; SQL checks remain authoritative.
  return serialized !== undefined && textEncoder.encode(serialized).byteLength <= maxBytes;
}

function isSessionDescription(
  value: unknown,
  type: 'offer' | 'answer',
  renegotiation: boolean,
): value is Record<string, unknown> {
  if (!isRecord(value) || value.type !== type || typeof value.sdp !== 'string'
    || value.sdp.length === 0 || !isWithinPayloadByteLimit(value, MAX_SDP_PAYLOAD_BYTES)) {
    return false;
  }
  if (renegotiation) {
    return value.renegotiation === true
      && hasOnlyKeys(value, ['type', 'sdp', 'renegotiation']);
  }
  return !Object.prototype.hasOwnProperty.call(value, 'renegotiation')
    && hasOnlyKeys(value, ['type', 'sdp']);
}

function isIcePayload(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || typeof value.candidate !== 'string' || value.candidate.length === 0
    || !isWithinPayloadByteLimit(value, MAX_ICE_PAYLOAD_BYTES)
    || !hasOnlyKeys(value, ['candidate', 'sdpMLineIndex', 'sdpMid', 'usernameFragment'])) {
    return false;
  }
  return (!Object.prototype.hasOwnProperty.call(value, 'sdpMLineIndex')
      || value.sdpMLineIndex === null
      || (typeof value.sdpMLineIndex === 'number' && Number.isFinite(value.sdpMLineIndex)))
    && (!Object.prototype.hasOwnProperty.call(value, 'sdpMid')
      || value.sdpMid === null || typeof value.sdpMid === 'string')
    && (!Object.prototype.hasOwnProperty.call(value, 'usernameFragment')
      || value.usernameFragment === null || typeof value.usernameFragment === 'string');
}

async function sendInvitationPush(
  adminClient: AdminClient,
  invitation: { id: string; caller_id: string; callee_id: string; call_type: string },
) {
  const { data: deliveries, error: claimError } = await adminClient.rpc(
    'native_claim_call_push_deliveries',
    { p_invitation_id: invitation.id },
  );
  if (claimError) throw new Error('Could not claim native push deliveries');

  const claimed = parseClaimedNativeCallDeliveries(deliveries).slice(0, MAX_PUSH_BATCH);
  if (claimed.length === 0) return { queued: 0, reason: 'no_active_devices_or_already_dispatched' };

  const expoAccessToken = Deno.env.get('EXPO_ACCESS_TOKEN');
  const persistResults = async (results: ReturnType<typeof createNativeCallPushFailures>) => {
    const failures = await recordNativeCallPushResults(results, async (result) => {
      const { error } = await adminClient.rpc('native_record_push_result', {
        p_delivery_id: result.delivery_id,
        p_attempt_generation: result.attempt_generation,
        p_status: result.status,
        p_ticket_id: result.ticket_id,
        p_error_code: result.error_code,
        p_revoke_device: result.revoke_device,
      });
      return { error };
    });
    if (failures.length > 0) {
      console.error('Could not persist native call push results', failures.map(({ delivery_id, attempt_generation, error }) => ({
        delivery_id,
        attempt_generation,
        error: error instanceof Error ? error.message : String(error),
      })));
    }
    return failures;
  };

  const messagesByDelivery = new Map(claimed.map((delivery) => [delivery.delivery_id, {
    to: delivery.expo_push_token,
    sound: 'default',
    title: 'Incoming call',
    body: 'You have an incoming MeToYou call.',
    data: {
      type: 'native_call_invitation',
      invitationId: invitation.id,
      deliveryId: delivery.delivery_id,
      callType: invitation.call_type,
    },
    priority: 'high',
    ttl: 60,
    channelId: 'calls',
    collapseId: invitation.id,
    tag: invitation.id,
  }]));

  const { data: authorizationData, error: authorizationError } = await adminClient.rpc(
    'native_authorize_call_push_submission',
    {
      p_delivery_ids: claimed.map(({ delivery_id }) => delivery_id),
      p_attempt_generations: claimed.map(({ attempt_generation }) => attempt_generation),
    },
  );
  if (authorizationError) throw new Error('Could not authorize native call push submissions');
  const authorization = filterAuthorizedNativeCallDeliveries(claimed, authorizationData);
  const authorized = authorization.authorized;
  if (authorized.length === 0) {
    return {
      queued: 0,
      suppressed: authorization.suppressed,
      notAuthorized: authorization.unresolved,
      reason: 'no_authorized_deliveries',
    };
  }

  if (!expoAccessToken) {
    const failures = await persistResults(
      createNativeCallPushFailures(authorized, 'EXPO_ACCESS_TOKEN_NOT_CONFIGURED'),
    );
    return {
      attempted: authorized.length,
      providerTicketed: 0,
      resultRecordingFailures: failures.length,
      reason: failures.length > 0 ? 'push_credentials_and_result_recording_failed' : 'push_credentials_not_configured',
    };
  }

  const messages = authorized.map((delivery) => {
    const message = messagesByDelivery.get(delivery.delivery_id);
    if (!message) throw new Error('Authorized push is missing its prepared message');
    return message;
  });

  // Authorization is the last database check before submission; Expo acceptance cannot be recalled.
  let response: Response;
  let tickets: unknown;
  try {
    response = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${expoAccessToken}`,
      },
      body: JSON.stringify(messages),
      signal: AbortSignal.timeout(12_000),
    });
    const result = await response.json();
    tickets = isRecord(result) ? result.data : null;
    if (!response.ok || !Array.isArray(tickets)) throw new Error('Expo push transport rejected the batch');
  } catch (error) {
    console.error('Expo rejected the native call push batch', error instanceof Error ? error.message : String(error));
    const failures = await persistResults(createNativeCallPushFailures(authorized, 'EXPO_TRANSPORT_ERROR'));
    return {
      attempted: authorized.length,
      providerTicketed: 0,
      resultRecordingFailures: failures.length,
      reason: failures.length > 0
        ? 'push_transport_and_result_recording_failed'
        : 'transient_push_transport_failure',
    };
  }

  const ticketResults = mapExpoTicketResults(authorized, tickets);
  const failures = await persistResults(ticketResults);
  const failedResultIds = new Set(failures.map(({ delivery_id, attempt_generation }) =>
    `${delivery_id}:${attempt_generation}`));
  const recorded = ticketResults.filter((result) =>
    !failedResultIds.has(`${result.delivery_id}:${result.attempt_generation}`));

  return {
    attempted: authorized.length,
    suppressed: authorization.suppressed,
    notAuthorized: authorization.unresolved,
    providerTicketed: recorded.filter((result) => result.status === 'provider_ticketed').length,
    stale: recorded.filter((result) => result.status === 'stale_token').length,
    failed: recorded.filter((result) => result.status === 'failed').length,
    resultRecordingFailures: failures.length,
    receiptProcessing: 'Provider tickets are stored for receipt checks; this does not confirm notification display on a device.',
  };
}

async function handleUserRequest(request: Request): Promise<Response> {
  const auth = await authenticateUser(request);
  if (isResponse(auth)) return auth;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON body' });
  }
  if (!isRecord(body) || typeof body.action !== 'string') {
    return jsonResponse(400, { error: 'A valid action is required' });
  }

  if (body.action === 'create') {
    if (!isValidUuid(body.conversationId) || !isValidUuid(body.calleeId)
      || !isValidUuid(body.idempotencyKey) || (body.callType !== 'audio' && body.callType !== 'video')
      || !isSessionDescription(body.offer, 'offer', false)) {
      return jsonResponse(400, { error: 'Invalid call invitation request' });
    }

    const { data: invitation, error } = await auth.userClient.rpc('native_create_call_invitation', {
      p_conversation_id: body.conversationId,
      p_callee_id: body.calleeId,
      p_call_type: body.callType,
      p_initial_offer: body.offer,
      p_idempotency_key: body.idempotencyKey,
    });
    if (error || !invitation) return jsonResponse(403, { error: 'Call invitation was not authorized' });

    const dispatch = await sendInvitationPush(auth.adminClient, invitation);
    return jsonResponse(200, {
      invitation: {
        id: invitation.id,
        callHistoryId: invitation.call_history_id,
        status: invitation.status,
        expiresAt: invitation.expires_at,
      },
      push: dispatch,
    });
  }

  if (body.action === 'get' || body.action === 'recover') {
    if (!isValidUuid(body.invitationId)) return jsonResponse(400, { error: 'Invalid invitation ID' });
    const { data: invitation, error } = await auth.userClient
      .from('native_call_invitations')
      .select('id, call_history_id, conversation_id, caller_id, callee_id, call_type, status, expires_at, accepted_at, ended_at, created_at')
      .eq('id', body.invitationId)
      .maybeSingle();
    if (error) return jsonResponse(500, { error: 'Could not retrieve call invitation' });
    if (!invitation) return jsonResponse(404, { error: 'Call invitation not found' });
    if (body.action === 'recover' && invitation.callee_id !== auth.user.id) {
      return jsonResponse(403, { error: 'This invitation is not addressed to the current user' });
    }

    if (invitation.status === 'ringing' && new Date(invitation.expires_at).getTime() <= Date.now()) {
      const { data: expired, error: expireError } = await auth.userClient.rpc('native_transition_call_invitation', {
        p_invitation_id: invitation.id,
        p_transition: 'expired',
        p_dedupe_key: `expired:${invitation.id}`,
      });
      if (expireError) return jsonResponse(409, { error: 'Call invitation has expired' });
      const { data: expiredSignals, error: expiredSignalsError } = await auth.userClient
        .from('native_call_signals')
        .select('id, sequence_number, sender_id, event_type, dedupe_key, payload, created_at')
        .eq('invitation_id', invitation.id)
        .order('sequence_number', { ascending: true })
        .limit(500);
      if (expiredSignalsError) return jsonResponse(500, { error: 'Could not recover call signaling' });
      return jsonResponse(200, { invitation: expired, signals: expiredSignals ?? [] });
    }
    if (body.action === 'recover' && invitation.status !== 'ringing' && invitation.status !== 'accepted') {
      return jsonResponse(409, { error: 'Call invitation is no longer active' });
    }

    const { data: signals, error: signalError } = await auth.userClient
      .from('native_call_signals')
      .select('id, sequence_number, sender_id, event_type, dedupe_key, payload, created_at')
      .eq('invitation_id', invitation.id)
      .order('sequence_number', { ascending: true })
      .limit(500);
    if (signalError) return jsonResponse(500, { error: 'Could not recover call signaling' });
    return jsonResponse(200, { invitation, signals: signals ?? [] });
  }

  if (body.action === 'accept') {
    if (!isValidUuid(body.invitationId) || !isSessionDescription(body.answer, 'answer', false)
      || typeof body.dedupeKey !== 'string') {
      return jsonResponse(400, { error: 'Invalid call answer' });
    }
    const { data, error } = await auth.userClient.rpc('native_accept_call_invitation', {
      p_invitation_id: body.invitationId,
      p_answer: body.answer,
      p_dedupe_key: body.dedupeKey,
    });
    if (error) return jsonResponse(409, { error: 'Call invitation cannot be accepted' });
    return jsonResponse(200, { invitation: data });
  }

  if (body.action === 'signal') {
    if (!isValidUuid(body.invitationId) || typeof body.dedupeKey !== 'string'
      || (body.eventType === 'ice'
        ? !isIcePayload(body.payload)
        : body.eventType === 'offer'
          ? !isSessionDescription(body.payload, 'offer', true)
          : body.eventType === 'answer'
            ? !isSessionDescription(body.payload, 'answer', true)
            : true)) {
      return jsonResponse(400, { error: 'Invalid signaling event' });
    }
    const { data, error } = await auth.userClient.rpc('native_append_call_signal', {
      p_invitation_id: body.invitationId,
      p_event_type: body.eventType,
      p_dedupe_key: body.dedupeKey,
      p_payload: body.payload,
    });
    if (error) return jsonResponse(403, { error: 'Signaling event was not authorized' });
    return jsonResponse(200, { signalId: data });
  }

  if (body.action === 'decline' || body.action === 'cancel' || body.action === 'expire' || body.action === 'end') {
    if (!isValidUuid(body.invitationId)) return jsonResponse(400, { error: 'Invalid invitation ID' });
    const transition = body.action === 'decline' ? 'declined'
      : body.action === 'cancel' ? 'cancelled'
        : body.action === 'expire' ? 'expired' : 'ended';
    const { data, error } = await auth.userClient.rpc('native_transition_call_invitation', {
      p_invitation_id: body.invitationId,
      p_transition: transition,
      p_dedupe_key: typeof body.dedupeKey === 'string' ? body.dedupeKey : null,
    });
    if (error) return jsonResponse(409, { error: 'Call invitation transition was rejected' });
    return jsonResponse(200, { invitation: data });
  }

  return jsonResponse(400, { error: 'Unsupported call action' });
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return jsonResponse(405, { error: 'Method not allowed' });
  try {
    return await handleUserRequest(request);
  } catch {
    return jsonResponse(500, { error: 'Native call request failed' });
  }
});
