// A request can outlive the view (or message) that started it. Never insert a
// missing reply: the current map may belong to a different conversation.
export function updateReplyContent(messages, replyId, update) {
  const reply = messages[replyId];
  if (!reply) return messages;

  const content = update(reply.content);
  if (content === reply.content) return messages;
  return { ...messages, [replyId]: { ...reply, content } };
}

// Attach the model a reply was actually generated with. The server resolves
// the model from Redis settings (which can change while a tab is open), so the
// value it returns may differ from what the browser assumed when it posted the
// message. Only the matching reply is touched; a missing reply or a repeated
// value leaves the map untouched.
// Attach a structured diagnostic (see lib/diagnostics.js) to a reply without
// touching its content. A send can fail before any text arrives (content is
// the one-line summary) or mid-stream (content keeps the partial reply); in
// both cases the diagnostic rides along on the message so MessageNode can
// render the copyable report panel. A missing reply leaves the map untouched.
export function attachReplyDiagnostic(messages, replyId, diagnostic) {
  const reply = messages[replyId];
  if (!reply || !diagnostic || reply.diagnostic === diagnostic) return messages;
  return { ...messages, [replyId]: { ...reply, diagnostic } };
}

// Record the state of a self-healing retry on a reply (lib/resilience.js plan,
// reported by lib/chatSend.js). `recovery` is the current retry status, or null
// once the send recovered or finally gave up.
//
// The content is deliberately untouched: while a retry is running the bubble
// keeps showing whatever arrived before the connection dropped, and the
// "⚠️ Failed to send message." note is written only when recovery stops for
// good. A message that is still recovering must not look failed, or the user
// refreshes and loses the reply that was on its way.
export function setReplyRecovery(messages, replyId, recovery) {
  const reply = messages[replyId];
  if (!reply) return messages;
  const current = reply.recovery || null;
  if (!recovery && !current) return messages;
  if (current === recovery) return messages;
  if (!recovery) {
    const { recovery: _drop, ...rest } = reply;
    return { ...messages, [replyId]: rest };
  }
  return { ...messages, [replyId]: { ...reply, recovery } };
}

export function updateReplyModel(messages, replyId, model) {
  const reply = messages[replyId];
  if (!reply || !model || reply.model === model) return messages;
  return { ...messages, [replyId]: { ...reply, model } };
}
