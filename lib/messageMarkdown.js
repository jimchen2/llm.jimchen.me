import MarkdownIt from 'markdown-it';
import katexPlugin from '@vscode/markdown-it-katex';

// The plugin is a CommonJS module with a default export. Next unwraps it in
// the browser bundle, while Node exposes the default as a property in tests.
const markdownItKatex = typeof katexPlugin === 'function' ? katexPlugin : katexPlugin.default;
const md = new MarkdownIt({ html: true, breaks: true }).use(markdownItKatex);

// A dedicated error type lets the caller tell a failed math render apart
// from any other Markdown failure, so the UI can say which one happened.
class KatexRenderError extends Error {}

// The KaTeX plugin catches rendering failures and returns a katex-error HTML
// element instead of throwing. Check only its math renderers: searching the
// whole document would mistake literal code or user-provided HTML for errors.
for (const rule of ['math_inline', 'math_inline_block', 'math_inline_bare_block', 'math_block']) {
  const renderMath = md.renderer.rules[rule];
  md.renderer.rules[rule] = (...args) => {
    const rendered = renderMath(...args);
    if (/^<(?:span|p) class="(?:[^"]*\s)?katex-error(?:\s|")/.test(rendered)) {
      throw new KatexRenderError('KaTeX rendering failed');
    }
    return rendered;
  };
}

// Inject the Copy button into rendered fenced code blocks.
const defaultRender = md.renderer.rules.fence || function (tokens, idx, options, env, self) {
  return self.renderToken(tokens, idx, options);
};

md.renderer.rules.fence = function (tokens, idx, options, env, self) {
  const token = tokens[idx];
  const encodedCode = encodeURIComponent(token.content);
  const rendered = defaultRender(tokens, idx, options, env, self);

  return `
    <div class="position-relative mt-2 mb-3">
      <button
        class="copy-code-btn btn btn-dark btn-sm position-absolute top-0 end-0 m-1 opacity-75"
        data-code="${encodedCode}"
      >Copy</button>
      ${rendered}
    </div>
  `;
};

// Render each message independently. If math (or Markdown rendering itself)
// fails, return the entire original message for React to display as text,
// plus the reason ('katex' or 'markdown') so the UI can label the fallback.
// Re-evaluating on every content change lets edited/streamed messages recover.
export function renderMessageMarkdown(content) {
  try {
    return { type: 'html', content: md.render(content) };
  } catch (error) {
    return {
      type: 'text',
      content,
      reason: error instanceof KatexRenderError ? 'katex' : 'markdown',
    };
  }
}
