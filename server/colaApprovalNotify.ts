/**
 * Immediate notification dispatcher when Raydel clicks «OK, subir» in Cola de Videos.
 * Wakes Social Media Manager (`544adad9`, with title fallback) and both Dispatchers
 * (`bdb16298` AGY + `Despachador` Claude) using verified `puente` CLI flags (`--from`, never `--from-id`).
 */

export interface ColaPageApprovalInfo {
  id: string;
  title: string;
  docLabel: string;
  version: string;
  approvedAt: string;
  approvedSha256: string;
  approvedNetworks: string[];
}

export interface ColaNotifyTarget {
  label: string;
  args: string[];
  fallbackArgs?: string[];
}

export const COLA_NOTIFY_SENDER = 'Página Huellas Master';
export const COLA_NOTIFY_SMM_ID = '544adad9';
export const COLA_NOTIFY_DISPATCHER_AGY_ID = 'bdb16298';

export function buildColaPageApprovalMessage(info: ColaPageApprovalInfo): string {
  const nets = (info.approvedNetworks || []).join(', ');
  return [
    'OK DESDE LA PÁGINA (solo para SMM y Despachadores; sube solo SMM):',
    `Pieza: ${info.title} (${info.id}) · ${info.docLabel || 'sin doc'}`,
    `Versión: ${info.version || 'actual'} · SHA256: ${String(info.approvedSha256 || '').slice(0, 12)} · Hora: ${info.approvedAt}`,
    `Redes autorizadas: ${nets}`,
  ].join('\n');
}

export type PuenteDeliveryState = 'confirmado' | 'enviado' | 'entrega_incierta' | 'destinatario_no_encontrado' | 'fallo';

export interface PuenteDeliveryClassification {
  ok: boolean;
  state: PuenteDeliveryState;
  canFallback: boolean;
  detail: string;
}

/**
 * Classifies `puente` CLI execution outcome strictly so we NEVER retry a timed-out delivery
 * (which could wake SMM twice for the same approval) and ONLY fall back by title when the
 * pinned conversation ID is unambiguously missing.
 */
export function classifyPuenteDeliveryOutcome(input: {
  err: { killed?: boolean; code?: string | number; message?: string } | null;
  stdout?: string;
  stderr?: string;
}): PuenteDeliveryClassification {
  const out = String(input.stdout || '').trim();
  const errText = String(input.stderr || input.err?.message || '').trim();
  if (!input.err) {
    const confirmed = /entregado a|despertad[oa]|en el acto/i.test(out);
    const queuedInbox = /buz[oó]n|sin escuchar/i.test(out);
    return {
      ok: true,
      state: confirmed && !queuedInbox ? 'confirmado' : 'enviado',
      canFallback: false,
      detail: out.slice(0, 240),
    };
  }
  const timedOut = Boolean(input.err.killed) || input.err.code === 'ETIMEDOUT' || /timed out|timeout/i.test(errText);
  if (timedOut) {
    return {
      ok: false,
      state: 'entrega_incierta',
      canFallback: false,
      detail: `entrega incierta (timeout): ${errText || 'tiempo agotado'}`.slice(0, 240),
    };
  }
  const missingRecipient = /no encuentro ninguna conversaci[oó]n|no existe ninguna conversaci[oó]n|destinatario inexistente/i.test(
    errText
  );
  if (missingRecipient) {
    return {
      ok: false,
      state: 'destinatario_no_encontrado',
      canFallback: true,
      detail: errText.slice(0, 240),
    };
  }
  return {
    ok: false,
    state: 'fallo',
    canFallback: false,
    detail: errText.slice(0, 240),
  };
}

export function buildColaApprovalNotificationTargets(info: ColaPageApprovalInfo): ColaNotifyTarget[] {
  const msg = buildColaPageApprovalMessage(info);
  return [
    {
      label: 'Social Media Manager',
      args: ['to-agy', COLA_NOTIFY_SMM_ID, msg, '--from', COLA_NOTIFY_SENDER],
      fallbackArgs: ['to-agy', 'Social Media Manager', msg, '--from', COLA_NOTIFY_SENDER],
    },
    {
      label: 'Despachador (Antigravity)',
      args: ['to-agy', COLA_NOTIFY_DISPATCHER_AGY_ID, msg, '--from', COLA_NOTIFY_SENDER],
      fallbackArgs: ['to-agy', 'Despachador', msg, '--from', COLA_NOTIFY_SENDER],
    },
    {
      label: 'Despachador (Claude)',
      args: ['to-claude', 'Despachador', msg, '--from', COLA_NOTIFY_SENDER],
    },
  ];
}
