'use strict';

// Card review undo service:
// 1. Find the latest non-undone review event (or explicit eventId)
// 2. Verify no subsequent active review exists and current card state matches event.nextState
// 3. Restore previousState cleanly
// 4. Append a compensating undo ReviewEvent and mark undoneByEventId on the target event

const { generateUuidV4 } = require('./review-event-store.js');
const { isValidDateString } = require('../scheduling/dates.js');

const COMPARE_NUMERIC_FIELDS = ['stability', 'difficulty', 'elapsedDays', 'scheduledDays', 'reps', 'lapses'];
const COMPARE_STRING_FIELDS = ['state', 'due', 'lastReview', 'algorithmVersion'];
const FLOAT_EPSILON = 1e-3;

function deepClone(value) {
  if (value == null) return null;
  return JSON.parse(JSON.stringify(value));
}

function statesMatch(actualState, expectedNextState) {
  if (actualState == null && expectedNextState == null) return true;
  if (!actualState || !expectedNextState || typeof actualState !== 'object' || typeof expectedNextState !== 'object') {
    return false;
  }
  for (const field of COMPARE_STRING_FIELDS) {
    if (expectedNextState[field] === undefined) continue;
    const expectedVal = expectedNextState[field] == null ? null : String(expectedNextState[field]);
    const actualVal = actualState[field] == null ? null : String(actualState[field]);
    if (expectedVal !== actualVal) return false;
  }
  for (const field of COMPARE_NUMERIC_FIELDS) {
    if (expectedNextState[field] === undefined) continue;
    const expectedNum = Number(expectedNextState[field]);
    const actualNum = Number(actualState[field]);
    if (!Number.isFinite(expectedNum) || !Number.isFinite(actualNum)) {
      if (expectedNextState[field] !== actualState[field]) return false;
    } else if (Math.abs(expectedNum - actualNum) > FLOAT_EPSILON) {
      return false;
    }
  }
  return true;
}

function resolveIsoDay(nowIso) {
  if (typeof nowIso === 'string' && nowIso.length >= 10 && isValidDateString(nowIso.slice(0, 10))) {
    return nowIso.slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

function createMapCardStateStore(mapOrObject = {}) {
  const isMap = mapOrObject instanceof Map;
  return {
    async getCardState(cardId) {
      const value = isMap ? mapOrObject.get(cardId) : mapOrObject[cardId];
      return value == null ? null : deepClone(value);
    },
    async setCardState(cardId, state) {
      if (state == null) {
        if (isMap) mapOrObject.delete(cardId);
        else delete mapOrObject[cardId];
        return;
      }
      if (isMap) mapOrObject.set(cardId, deepClone(state));
      else mapOrObject[cardId] = deepClone(state);
    },
    async deleteCardState(cardId) {
      if (isMap) mapOrObject.delete(cardId);
      else delete mapOrObject[cardId];
    },
  };
}

class UndoService {
  constructor({ eventStore, stateStore, now = () => new Date().toISOString() } = {}) {
    if (!eventStore || typeof eventStore.query !== 'function' || typeof eventStore.appendUndo !== 'function') {
      throw new TypeError('UndoService requires a valid ReviewEventStore');
    }
    if (!stateStore || typeof stateStore.getCardState !== 'function' || typeof stateStore.setCardState !== 'function') {
      throw new TypeError('UndoService requires a stateStore with getCardState and setCardState');
    }
    this.eventStore = eventStore;
    this.stateStore = stateStore;
    this.now = typeof now === 'function' ? now : () => new Date().toISOString();
  }

  async undoReview({ eventId = null, entityId = null, reason = null, nowIso = null, undoEventId = null } = {}) {
    if (!eventId && !entityId) {
      return { ok: false, code: 'E_TARGET_REQUIRED', message: '必须指定 eventId 或 entityId 才能执行撤销。' };
    }

    let target = null;
    if (eventId) {
      target = await this.eventStore.getById(eventId);
      if (!target) {
        return { ok: false, code: 'E_EVENT_NOT_FOUND', message: `未找到复习事件 ${eventId}。` };
      }
    } else {
      target = await this.eventStore.getLatestEvent(entityId, { onlyUndoable: true });
      if (!target) {
        return { ok: false, code: 'E_NOTHING_TO_UNDO', message: '该卡片没有可撤销的最近评分记录。' };
      }
    }

    if (target.eventType === 'undo' || target.rating === 'undo') {
      return { ok: false, code: 'E_CANNOT_UNDO_UNDO_EVENT', message: '不能对撤销补偿记录再次执行撤销。', targetEventId: target.eventId };
    }
    if (target.undoneByEventId != null) {
      return {
        ok: false,
        code: 'E_ALREADY_UNDONE',
        message: `复习事件 ${target.eventId} 已被事件 ${target.undoneByEventId} 撤销。`,
        targetEventId: target.eventId,
        undoneByEventId: target.undoneByEventId,
      };
    }
    if (target.entityKind !== 'card') {
      return {
        ok: false,
        code: 'E_UNSUPPORTED_ENTITY_KIND',
        message: '卡片评分撤销服务仅支持 card 实体；Topic 调度撤销请走 MF-US-1 对应通道。',
        targetEventId: target.eventId,
      };
    }

    // Prevent out-of-order undo if a newer active review exists for the same card.
    const { events: activeEvents } = await this.eventStore.query({
      entityId: target.entityId,
      includeUndone: false,
      includeUndoEvents: false,
    });
    const latestActive = activeEvents.length ? activeEvents[activeEvents.length - 1] : null;
    if (latestActive && latestActive.eventId !== target.eventId) {
      return {
        ok: false,
        code: 'E_SUBSEQUENT_REVIEW_EXISTS',
        message: '该卡片在此事件之后已有更新的有效复习记录，已拒绝撤销以避免覆盖后续复习。',
        targetEventId: target.eventId,
        blockingEventId: latestActive.eventId,
      };
    }

    // Verify current card state matches target.nextState before writing anything.
    const currentState = await this.stateStore.getCardState(target.entityId);
    if (!statesMatch(currentState, target.nextState)) {
      return {
        ok: false,
        code: 'E_STATE_CONFLICT',
        message: '当前卡片状态与目标事件写入后的 nextState 不一致，可能已被外部修改或后续操作变更，已拒绝撤销。',
        targetEventId: target.eventId,
        expectedNextState: deepClone(target.nextState),
        actualState: deepClone(currentState),
      };
    }

    const restoredState = deepClone(target.previousState);
    try {
      if (restoredState == null && typeof this.stateStore.deleteCardState === 'function') {
        await this.stateStore.deleteCardState(target.entityId);
      } else {
        await this.stateStore.setCardState(target.entityId, restoredState);
      }
    } catch (error) {
      return {
        ok: false,
        code: 'E_RESTORE_FAILED',
        message: `恢复卡片评分前状态失败：${error && error.message ? error.message : '未知错误'}`,
        targetEventId: target.eventId,
      };
    }

    const timestamp = nowIso || this.now();
    const reviewDay = resolveIsoDay(timestamp);
    const compensationEvent = {
      schemaVersion: 1,
      eventId: undoEventId || generateUuidV4(),
      eventType: 'undo',
      targetEventId: target.eventId,
      entityKind: 'card',
      entityId: target.entityId,
      noteId: target.noteId ?? null,
      reviewedAt: timestamp,
      reviewDay,
      rating: 'undo',
      durationMs: 0,
      scheduler: target.scheduler,
      algorithmVersion: target.algorithmVersion,
      previousState: deepClone(currentState),
      nextState: restoredState,
      explain: reason || `撤销卡片评分（原评分：${target.rating}，事件 ${target.eventId}），已恢复至评分前状态。`,
      undoneByEventId: null,
    };

    try {
      const appendResult = await this.eventStore.appendUndo(compensationEvent, target.eventId);
      return {
        ok: true,
        undoneEventId: target.eventId,
        undoEvent: appendResult.event,
        restoredState,
      };
    } catch (error) {
      // Best-effort rollback of card state if writing the undo log fails.
      try {
        await this.stateStore.setCardState(target.entityId, deepClone(currentState));
      } catch {
        // Ignore rollback secondary error; primary failure is surfaced.
      }
      return {
        ok: false,
        code: 'E_UNDO_LOG_FAILED',
        message: `写入撤销补偿日志失败，已尝试回滚状态：${error && error.message ? error.message : '未知错误'}`,
        targetEventId: target.eventId,
      };
    }
  }

  async undoLastCardReview(entityId, options = {}) {
    return this.undoReview({ ...options, entityId });
  }

  async undoByEventId(eventId, options = {}) {
    return this.undoReview({ ...options, eventId });
  }
}

function createUndoService(options) {
  return new UndoService(options);
}

module.exports = {
  statesMatch,
  createMapCardStateStore,
  UndoService,
  createUndoService,
};
