export const DEFAULT_CHECKLIST = [
  { key: 'activity', label: 'What are we doing?' },
  { key: 'time', label: 'When is it happening?' },
  { key: 'attendance', label: "Who's coming?" },
] as const;

export const DEFAULT_KEYS = new Set<string>(DEFAULT_CHECKLIST.map(item => item.key));
export const QUIET_MS = 45_000;
export const CHECKPOINT_MESSAGES = 12;
export const STALE_INTERVAL_HOURS = 24;

type Evidence = { id: number; content: string };
export type ChecklistProposal = {
  key: string;
  status: 'open' | 'resolved';
  value: string | null;
  evidenceMessageId: number;
};

export function parsePlannerProposals(value: unknown, evidence: Evidence[], knownKeys: Set<string>): ChecklistProposal[] {
  if (!value || typeof value !== 'object' || !('updates' in value) || !Array.isArray(value.updates)) return [];
  const trustedText = new Map(evidence.map(row => [row.id, row.content]));
  const result: ChecklistProposal[] = [];
  const seen = new Set<string>();
  // A quote proves that the text exists, not that its interpretation is right.
  // The planner only updates the checklist automatically; external actions are not model tools.
  for (const update of value.updates.slice(0, 8)) {
    if (!update || typeof update !== 'object') continue;
    const { key, status, evidenceMessageId, quote } = update;
    const v = update.value;
    if (typeof key !== 'string' || !knownKeys.has(key) || seen.has(key)) continue;
    if (status !== 'open' && status !== 'resolved') continue;
    if (!Number.isInteger(evidenceMessageId) || typeof quote !== 'string' || quote.trim().length < 5 || quote.length > 250) continue;
    if (!trustedText.get(evidenceMessageId)?.includes(quote)) continue;
    if (status === 'resolved' && (typeof v !== 'string' || !v.trim() || v.length > 200 || !quote.toLowerCase().includes(v.trim().toLowerCase()))) continue;
    seen.add(key);
    result.push({ key, status, value: status === 'resolved' ? (v as string).trim() : null, evidenceMessageId });
  }
  return result;
}

export function reopensAttendance(key: string, prior: { status: string; value: string | null } | undefined, next: { status: string; value: string | null }) {
  return (key === 'time' || key === 'activity') && Boolean(prior) &&
    (prior?.status !== next.status || prior?.value !== next.value);
}

export function parseNewChecklistItem(value: unknown, evidence: Evidence[], known: Set<string>) {
  if (!value || typeof value !== 'object' || !('newItem' in value) || !value.newItem || typeof value.newItem !== 'object') return null;
  const { key, label, messageId, quote, dependsOn } = value.newItem as Record<string, unknown>;
  if (typeof key !== 'string' || !/^[a-z][a-z0-9-]{2,44}$/.test(key) || known.has(key)
    || typeof label !== 'string' || label.length > 90 || label.trim().length < 5
    || typeof messageId !== 'number' || !Number.isSafeInteger(messageId)
    || typeof quote !== 'string' || quote.trim().length < 8 || quote.length > 250
    || !evidence.some(row => row.id === messageId && row.content.includes(quote))
    || !Array.isArray(dependsOn) || dependsOn.length > 3 || !dependsOn.every(d => typeof d === 'string' && known.has(d))) return null;
  return {key,label:label.trim(),messageId,dependsOn:[...new Set(dependsOn as string[])]};
}
