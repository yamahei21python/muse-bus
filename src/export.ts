// Channel export rendering (pure; unit-testable). Input is the serialized
// channel + messages (db.serializeChannel / serializeMessage shapes), so
// this module needs no DB access. Attachments are metadata only -- the
// export never embeds file bytes. Internal fields that must not leave the
// server (idempotency keys, R2 object keys) are stripped here.

export interface ExportAttachment {
  artifact_id?: string;
  name: string;
  version: number;
  filename: string;
  sha256?: string;
  size?: number;
  path?: string;
}

export interface ExportMessage {
  id: string;
  seq: number;
  channel_seq: number | null;
  channel_id: string;
  sender_id: string;
  type: string;
  priority: number;
  thread_id: string | null;
  body: string;
  assignee_id: string | null;
  task_status: string | null;
  approval_status: string | null;
  approval_decided_by: string | null;
  approval_decided_at: string | null;
  approval_note: string | null;
  pointer: string | null;
  attachments: ExportAttachment[];
  meta: Record<string, unknown>;
  created_at: string;
  deleted_at: string | null;
  acks: Array<{ agent_id: string; state: string; note: string; created_at: string; updated_at: string }>;
}

export interface ExportChannel {
  id: string;
  name: string;
  topic: string;
  access: string;
  created_by: string | null;
  created_at: string;
  archived_at: string | null;
  archived_by: string | null;
  members: string[];
}

// Artifact-type messages carry a single artifact ref in meta instead of
// meta.attachments; surface it in the same attachment list.
function exportAttachments(m: ExportMessage): ExportAttachment[] {
  if (m.attachments.length > 0) return m.attachments;
  const meta = m.meta ?? {};
  if (
    m.type === 'artifact' &&
    typeof meta.name === 'string' &&
    typeof meta.version === 'number' &&
    typeof meta.filename === 'string'
  ) {
    return [
      {
        name: meta.name,
        version: meta.version,
        filename: meta.filename,
        sha256: typeof meta.sha256 === 'string' ? meta.sha256 : undefined,
        size: typeof meta.size === 'number' ? meta.size : undefined,
        path: `/api/artifacts/${m.channel_id}/${meta.name}/v${meta.version}/${meta.filename}`,
      },
    ];
  }
  return [];
}

function exportMeta(m: ExportMessage): Record<string, unknown> {
  const meta: Record<string, unknown> = { ...(m.meta ?? {}) };
  delete meta.r2_key;
  delete meta.attachments;
  return meta;
}

function exportMessage(m: ExportMessage) {
  return {
    id: m.id,
    seq: m.seq,
    channel_seq: m.channel_seq,
    channel_id: m.channel_id,
    sender_id: m.sender_id,
    type: m.type,
    priority: m.priority,
    thread_id: m.thread_id,
    body: m.body,
    assignee_id: m.assignee_id,
    task_status: m.task_status,
    approval_status: m.approval_status,
    approval_decided_by: m.approval_decided_by,
    approval_decided_at: m.approval_decided_at,
    approval_note: m.approval_note,
    pointer: m.pointer,
    attachments: exportAttachments(m),
    meta: exportMeta(m),
    created_at: m.created_at,
    deleted_at: m.deleted_at,
    acks: m.acks,
  };
}

export function buildChannelExportJson(
  channel: ExportChannel,
  messages: ExportMessage[],
  exportedAt: string,
): Record<string, unknown> {
  return {
    ok: true,
    exported_at: exportedAt,
    channel: {
      id: channel.id,
      name: channel.name,
      topic: channel.topic,
      access: channel.access,
      created_by: channel.created_by,
      created_at: channel.created_at,
      archived_at: channel.archived_at,
      archived_by: channel.archived_by,
      members: channel.members,
    },
    message_count: messages.length,
    messages: messages.map(exportMessage),
  };
}

export function buildChannelExportMarkdown(
  channel: ExportChannel,
  messages: ExportMessage[],
  exportedAt: string,
): string {
  const lines: string[] = [];
  lines.push(`# #${channel.id} ${channel.name !== channel.id ? `(${channel.name})` : ''}`.trimEnd());
  lines.push('');
  if (channel.topic) lines.push(`- topic: ${channel.topic}`);
  lines.push(`- access: ${channel.access}`);
  if (channel.members.length > 0) lines.push(`- members: ${channel.members.join(', ')}`);
  lines.push(`- created: ${channel.created_at}${channel.created_by ? ` by ${channel.created_by}` : ''}`);
  if (channel.archived_at) {
    lines.push(`- archived: ${channel.archived_at}${channel.archived_by ? ` by ${channel.archived_by}` : ''}`);
  }
  lines.push(`- exported: ${exportedAt}`);
  lines.push(`- messages: ${messages.length}`);
  lines.push('');

  for (const m of messages) {
    const no = m.channel_seq ?? m.seq;
    const prio = m.priority > 0 ? ` P${m.priority}` : '';
    lines.push(`## #${no} ${m.sender_id} · ${m.type}${prio} · ${m.created_at}`);
    lines.push('');
    const facts: string[] = [];
    if (m.assignee_id) facts.push(`assignee: ${m.assignee_id}`);
    if (m.type === 'task') facts.push(`task_status: ${m.task_status ?? 'todo'}`);
    if (m.approval_status) {
      facts.push(
        `approval: ${m.approval_status}` +
          (m.approval_decided_by ? ` by ${m.approval_decided_by} at ${m.approval_decided_at ?? '-'}` : '') +
          (m.approval_note ? ` — ${m.approval_note}` : ''),
      );
    }
    if (m.thread_id) facts.push(`thread: ${m.thread_id}`);
    if (m.pointer) facts.push(`pointer: ${m.pointer}`);
    if (facts.length > 0) {
      lines.push(facts.map((f) => `- ${f}`).join('\n'));
      lines.push('');
    }
    if (m.deleted_at) lines.push(`_（削除済み ${m.deleted_at}）_`);
    else if (m.body) lines.push(m.body);
    else lines.push('_（本文なし）_');
    const attachments = exportAttachments(m);
    if (attachments.length > 0) {
      lines.push('');
      lines.push('添付:');
      for (const a of attachments) {
        const size = typeof a.size === 'number' ? `, ${a.size}B` : '';
        const sha = a.sha256 ? `, sha256:${a.sha256.slice(0, 12)}` : '';
        lines.push(`- ${a.filename} (${a.name} v${a.version}${size}${sha})${a.path ? ` ${a.path}` : ''}`);
      }
    }
    if (m.acks.length > 0) {
      lines.push('');
      lines.push(`ack: ${m.acks.map((a) => `${a.agent_id}=${a.state}${a.note ? ` (${a.note})` : ''}`).join(', ')}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
