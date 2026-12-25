'use strict';

const express = require('express');
const chat = require('./chat-presentation');
const { fault } = require('./durable-qa-store');

function registerDurableQARoutes(app, { tasks, config, conversations, webReadiness,
  ordinaryAuth, internalAuth, requireApiToken, requireInternalServiceToken, getConversationOwnerKey, validateAskRequest, admit,
  botCompatibility, assertBotPolicy, assertBotMode, observeAskRequest, checkMaintenance = () => {} }) {
  for (const [base, scope, auth] of [
    ['/api/tasks', 'ordinary', ordinaryAuth || requireApiToken(config.security?.apiToken)],
    ['/internal/provider-a/tasks', 'internal', internalAuth || requireInternalServiceToken(config.security?.internalServiceToken)],
  ]) {
    const router = express.Router();
    router.use(auth);
    if (observeAskRequest) router.post('/', observeAskRequest(base, true));
    router.use((req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!tasks?.available) return res.status(503).json({ error: 'task_store_unavailable', failureReason: 'task_store_unavailable' });
      if (req.query.presentation !== undefined && req.query.presentation !== 'chat_v1')
        return res.status(400).json({ error: 'invalid_presentation' });
      req.taskOwner = getConversationOwnerKey(req, res);
      next();
    });
    const route = handler => async (req, res) => {
      try { await handler(req, res); }
      catch (error) {
        if (res.headersSent) { res.end(); return; }
        const code = /^[a-z_]{1,64}$/u.test(error.code || '') ? error.code :
          error.statusCode === 404 ? 'conversation_not_found' : error.statusCode === 409 ? 'conversation_busy' : 'task_request_failed';
        res.locals.askFailureReason = code;
        res.status(error.statusCode || 503).json({ error: code, failureReason: code });
      }
    };
    router.post('/', route(async (req, res) => {
      checkMaintenance();
      const key = req.get('Idempotency-Key');
      if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(key)) throw fault('idempotency_key_required', 400);
      if (!req.body || Array.isArray(req.body) || typeof req.body.question !== 'string' ||
          typeof req.body.conversationId !== 'string' || !req.body.conversationId ||
          ['retrieval_policy', 'knowledge_scope_ref', 'source_intent'].some(field =>
            Object.hasOwn(req.body, field) && typeof req.body[field] !== 'string')) throw fault('invalid_task_request', 400);
      const validation = validateAskRequest(req.body, config.limits, { internal: scope === 'internal', config, botCompatibility, applicationKey: req.applicationKey });
      if (validation.botContract && !/^[a-f0-9]{64}$/u.test(key)) throw fault('idempotency_key_required', 400);
      if (!validation.ok || req.body.question.length > config.limits.maxQuestionLength) throw fault('invalid_task_request', validation.statusCode || 400);
      if (!validation.botContract && validation.retrievalPolicy === 'knowledge_agent' && webReadiness && webReadiness.mode !== 'knowledge_agent') throw fault('knowledge_agent_unavailable', 409);
      const input = { question: req.body.question, conversationId: validation.conversationId,
        retrieval_policy: validation.retrievalPolicy, knowledge_scope_ref: validation.knowledgeScopeRef, source_intent: validation.sourceIntent,
        ...(validation.botContract ? { botContract: validation.botContract } : {}),
        ...(req.body.modelSelection !== undefined ? { modelSelection: require('./imapy-kernel').selection(req.body.modelSelection) } : {}) };
      if (input.modelSelection) {
        if (validation.botContract || (req.body.webSearch !== undefined && typeof req.body.webSearch !== 'boolean')) throw fault('model_selection_invalid', 400);
        if (scope === 'internal' && req.body.webSearch !== undefined && req.body.webSearch !== (input.source_intent === 'web_requested')) throw fault('model_selection_invalid',400);
        if (req.body.webSearch === true) input.source_intent = 'web_requested';
      } else if (req.body.webSearch !== undefined) throw fault('model_selection_invalid', 400);
      const existing = input.modelSelection && tasks.store.find(req.taskOwner, scope, key, input, req.applicationKey || scope);
      if (!existing && input.modelSelection) {
        const kernel = app.locals.imapyKernel;
        if (!kernel) throw fault('model_kernel_unavailable', 409);
        await kernel.prepare(conversations.getUpstream(input.conversationId, req.taskOwner));
      }
      const result = tasks.submit({ ownerKey: req.taskOwner, scope, applicationKey: req.applicationKey || scope, key, input,
      validateInput() {
        if (!validation.botContract) return;
        assertBotMode(validation.botContract, conversations.require(input.conversationId, req.taskOwner).mode);
        assertBotPolicy(validation.botContract, botCompatibility);
      }, validateNew() {
        admit(req, res, scope);
        const conversation = conversations.require(input.conversationId, req.taskOwner);
        const upstream = conversations.getUpstream(input.conversationId, req.taskOwner);
        if (input.modelSelection) app.locals.imapyKernel?.validateRequest(input.modelSelection, upstream, input.source_intent === 'web_requested');
        else if (upstream.kernelVersion) throw fault('model_selection_required', 409);
        if (!validation.botContract && input.retrieval_policy === 'knowledge_agent' && conversation.mode !== 'knowledge_agent') throw fault('conversation_mode_conflict', 409);
      } });
      res.locals.acceptedAskTaskId = result.task.id;
      res.setHeader('X-Request-Id', result.task.id);
      res.status(result.isNew ? 202 : 200).json({ task: result.task });
    }));
    router.get('/', route((req, res) => {
      const { requestKey, conversationId } = req.query;
      if (requestKey !== undefined && (typeof requestKey !== 'string' || !/^[a-f0-9]{64}$/u.test(requestKey))) throw fault('invalid_request_key', 400);
      if (conversationId !== undefined && (typeof conversationId !== 'string' || !/^[a-z0-9-]{1,100}$/iu.test(conversationId))) throw fault('invalid_conversation_id', 400);
      res.json({ tasks: tasks.store.list(req.taskOwner, scope, requestKey, conversationId, req.applicationKey || scope) });
    }));
    router.get('/:id', route((req, res) => {
      const task = tasks.store.owned(req.params.id, req.taskOwner, scope, req.applicationKey || scope);
      const result = { task: tasks.store.publicTask(task), snapshot: { events: task.events,
        ...(task.eventsExpired ? { eventsExpired: true, history: { conversationId: task.input.conversationId, taskId: task.id } } : {}) } };
      res.json(req.query.presentation === 'chat_v1' ? chat.projectSnapshot(result) : result);
    }));
    router.delete('/:id', route((req, res) => {
      res.json({ task: tasks.cancel(req.params.id, req.taskOwner, scope, req.applicationKey || scope) });
    }));
    router.get('/:id/events', route((req, res) => {
      const task = tasks.store.owned(req.params.id, req.taskOwner, scope, req.applicationKey || scope);
      const cursor = req.query.after === undefined ? (req.get('Last-Event-ID') || '0') : req.query.after;
      if (typeof cursor !== 'string' || !/^(0|[1-9][0-9]*)$/u.test(cursor) || !Number.isSafeInteger(Number(cursor))) throw fault('invalid_cursor', 400);
      const after = Number(cursor);
      if (after > (task.lastEventId ?? task.events.length)) throw fault('cursor_ahead', 409);
      if (task.eventsExpired) throw fault('task_events_expired', 410);
      tasks.subscribe(task, after, res, req.query.presentation === 'chat_v1' ? chat.projectData : undefined);
    }));
    app.use(base, router);
  }
}

module.exports = { registerDurableQARoutes };
