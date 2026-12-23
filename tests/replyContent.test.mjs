import test from 'node:test';
import assert from 'node:assert/strict';
import { updateReplyContent, updateReplyModel, attachReplyDiagnostic } from '../lib/replyContent.js';

test('late reply updates leave a different conversation or new chat untouched', () => {
  for (const view of [{ replyB: { content: 'B is streaming' } }, {}]) {
    const result = updateReplyContent(view, 'replyA', () => assert.fail('stale update ran'));
    assert.strictEqual(result, view);
  }
});

test('updates only the matching reply without mutating the previous view', () => {
  const view = { user: { content: 'Hello' }, reply: { role: 'assistant', content: 'Hi' } };
  const result = updateReplyContent(view, 'reply', (content) => content + '!');
  assert.deepEqual(result.reply, { role: 'assistant', content: 'Hi!' });
  assert.strictEqual(result.user, view.user);
  assert.equal(view.reply.content, 'Hi');
});

test('updateReplyModel pins the model the server resolved for that reply only', () => {
  const view = {
    user: { role: 'user', content: 'Hi' },
    reply: { role: 'assistant', content: '', model: 'gemini-3.8-flash' },
    otherReply: { role: 'assistant', content: 'Old', model: 'gemini-2.5-pro' },
  };
  const result = updateReplyModel(view, 'reply', 'gemini-3.1-pro');
  assert.equal(result.reply.model, 'gemini-3.1-pro');
  // Other messages and the user turn are untouched; the input is not mutated.
  assert.strictEqual(result.otherReply, view.otherReply);
  assert.strictEqual(result.user, view.user);
  assert.equal(view.reply.model, 'gemini-3.8-flash');

  // A missing reply (stale request), an empty model, or the same model leaves
  // the map exactly as it was.
  assert.strictEqual(updateReplyModel(view, 'missing', 'gemini-3.1-pro'), view);
  assert.strictEqual(updateReplyModel(view, 'reply', ''), view);
  assert.strictEqual(updateReplyModel(view, 'reply', 'gemini-3.8-flash'), view);
});

test('attachReplyDiagnostic pins the diagnostic to the matching reply only', () => {
  const view = {
    user: { role: 'user', content: 'Hi' },
    reply: { role: 'assistant', content: '⚠️ Failed' },
    otherReply: { role: 'assistant', content: 'Old' },
  };
  const diagnostic = { stage: 'open-stream', status: 500, requestId: 'chat-1' };
  const result = attachReplyDiagnostic(view, 'reply', diagnostic);
  assert.deepEqual(result.reply.diagnostic, diagnostic);
  // Content and neighbours untouched; input not mutated.
  assert.equal(result.reply.content, '⚠️ Failed');
  assert.strictEqual(result.user, view.user);
  assert.strictEqual(result.otherReply, view.otherReply);
  assert.equal(view.reply.diagnostic, undefined);

  // Missing reply, missing diagnostic, or re-attaching the same object are no-ops.
  assert.strictEqual(attachReplyDiagnostic(view, 'missing', diagnostic), view);
  assert.strictEqual(attachReplyDiagnostic(view, 'reply', null), view);
  assert.strictEqual(attachReplyDiagnostic(result, 'reply', diagnostic), result);
});
