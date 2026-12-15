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
export function updateReplyModel(messages, replyId, model) {
  const reply = messages[replyId];
  if (!reply || !model || reply.model === model) return messages;
  return { ...messages, [replyId]: { ...reply, model } };
}
