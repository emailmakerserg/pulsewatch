// components/C17_outbound_attention_filter.js — stateless outbound notification attention filter

const STATUS = Object.freeze({
  SENT: 'SENT',
  MERGED: 'MERGED',
  SUPPRESSED_STATE: 'SUPPRESSED_STATE',
  SUPPRESSED_BUDGET: 'SUPPRESSED_BUDGET',
});

function dayKey(ms) {
  return String(Math.floor(ms / 86400000));
}

function createAttentionFilter({
  dailyLimit = 5,
  mergeWindowMs = 10 * 60 * 1000,
  budgetedKind = 'reminder',
} = {}) {
  function judgeBatch(
    messages,
    {
      nowMs,
      sentHistory = [],
      actingFor = recipientId => recipientId,
      isStillRelevant = () => true,
    } = {},
  ) {
    if (!Number.isFinite(nowMs)) throw new Error('OutboundAttentionFilter: nowMs is required');

    const today = dayKey(nowMs);
    const dailyCount = new Map();
    const lastSentByPair = new Map();

    // Rebuild counters from previously sent notification history (stateless)
    for (const s of sentHistory) {
      const pairKey = `${s.recipientId}::${s.entityId || ''}`;
      const prev = lastSentByPair.get(pairKey);
      if (!prev || s.atMs >= prev.atMs) {
        lastSentByPair.set(pairKey, { atMs: s.atMs, id: s.id });
      }
      if (s.kind === budgetedKind && dayKey(s.atMs) === today) {
        dailyCount.set(s.recipientId, (dailyCount.get(s.recipientId) || 0) + 1);
      }
    }

    const verdicts = [];

    for (const msg of messages) {
      const actualRecipient = actingFor(msg.recipientId, nowMs, msg.entityId) || msg.recipientId;
      const onBehalfOf = actualRecipient !== msg.recipientId ? msg.recipientId : null;

      const decide = (status, mergedIntoId = null) => Object.freeze({
        id: msg.id,
        recipientId: actualRecipient,
        onBehalfOf,
        status,
        mergedIntoId,
        message: msg,
      });

      // 1. Relevance check (state changed / check no longer in target state)
      if (!isStillRelevant(msg)) {
        verdicts.push(decide(STATUS.SUPPRESSED_STATE));
        continue;
      }

      // 2. Deduplicate within mergeWindowMs per (recipient, entity) pair
      const pairKey = `${actualRecipient}::${msg.entityId || ''}`;
      const earlier = msg.entityId ? lastSentByPair.get(pairKey) : null;
      if (earlier && nowMs - earlier.atMs < mergeWindowMs) {
        verdicts.push(decide(STATUS.MERGED, earlier.id));
        continue;
      }

      // 3. Daily attention budget for budgetedKind (e.g. alerts/reminders)
      if (msg.kind === budgetedKind) {
        const used = dailyCount.get(actualRecipient) || 0;
        if (used >= dailyLimit) {
          verdicts.push(decide(STATUS.SUPPRESSED_BUDGET));
          continue;
        }
        dailyCount.set(actualRecipient, used + 1);
      }

      if (msg.entityId) {
        lastSentByPair.set(pairKey, { atMs: nowMs, id: msg.id });
      }
      verdicts.push(decide(STATUS.SENT));
    }

    return verdicts;
  }

  return Object.freeze({ judgeBatch, STATUS });
}

module.exports = { createAttentionFilter, STATUS };
