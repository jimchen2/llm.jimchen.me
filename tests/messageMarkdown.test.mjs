import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMessageMarkdown } from '../lib/messageMarkdown.js';

const terminalLog = String.raw`### Extraction log
(cjepa) jichen@uark.edu@eecs-s-sail2025:~/Downloads/cjepa$ export LD_LIBRARY_PATH="$CONDA_PREFIX/lib:$LD_LIBRARY_PATH"

PYTHONPATH=. python src/third_party/slotformer/base_slots/extract_videosaur.py \
  --weight "$WEIGHT" \
  --data_root "$ROOT" \
  --save_path "$SAVE_DIR" \
  --dataset pendulum \
  --videosaur_config src/third_party/videosaur/configs/videosaur/pendulum_dinov2_hf.yml
/home/jichen/miniconda3/envs/cjepa/lib/python3.10/site-packages/timm/models/layers/__init__.py:49: FutureWarning
Loading weights: 100%|████████████| 223/223 [00:00<00:00, 5361.29it/s]
(cjepa) jichen@uark.edu@eecs-s-sail2025:~/Downloads/cjepa$

good, upload it now, and then proceed to the next step`;

test('terminal output that triggers a KaTeX error falls back to the entire original message', () => {
  assert.deepEqual(renderMessageMarkdown(terminalLog), { type: 'text', content: terminalLog, reason: 'katex' });
});

test('invalid inline, display and inline-display math all fall back to literal text', () => {
  for (const math of [
    String.raw`$\notARealCommand$`,
    String.raw`$$\frac{1}{$$`,
    String.raw`Before $$\notARealCommand$$ after`,
    String.raw`- A list item with $\notARealCommand$`,
  ]) {
    const message = `### Do not render this heading\n\nValid $x+1$\n\n${math}\n\n  **Keep indentation**\n<script>alert('text')</script>`;
    assert.deepEqual(renderMessageMarkdown(message), { type: 'text', content: message, reason: 'katex' }, math);
  }
});

test('valid Markdown, math and fenced code retain their normal rendering and copy button', () => {
  const code = 'echo "$CONDA_PREFIX"\n';
  const message = `### Heading\n\n**Bold** and $\\frac{1}{2}$\n\n\`\`\`bash\n${code}\`\`\``;
  const result = renderMessageMarkdown(message);

  assert.equal(result.type, 'html');
  assert.match(result.content, /<h3>Heading<\/h3>/);
  assert.match(result.content, /<strong>Bold<\/strong>/);
  assert.match(result.content, /class="katex"/);
  assert.match(result.content, /class="copy-code-btn /);
  assert.ok(result.content.includes(`data-code="${encodeURIComponent(code)}"`));
  assert.match(result.content, /<code class="language-bash">/);
});

test('fenced terminal logs are not parsed as math, even with invalid LaTeX', () => {
  const message = [
    '### Heading',
    '',
    '```bash',
    terminalLog,
    String.raw`$\notARealCommand$`,
    '(cjepa) user@host:~$ echo "$CONDA_PREFIX"',
    '```',
  ].join('\n');
  const result = renderMessageMarkdown(message);

  assert.equal(result.type, 'html');
  assert.match(result.content, /<h3>Heading<\/h3>/);
  assert.match(result.content, /<code class="language-bash">/);
  assert.match(result.content, /\\notARealCommand/);
});

test('literal katex-error text or HTML is not mistaken for a rendering error', () => {
  const message = '### Heading\n\n<span class="katex-error">example</span>\n\n`katex-error`';
  const result = renderMessageMarkdown(message);

  assert.equal(result.type, 'html');
  assert.match(result.content, /<h3>Heading<\/h3>/);
  assert.match(result.content, /<span class="katex-error">example<\/span>/);
  assert.match(result.content, /<code>katex-error<\/code>/);
});

test('one failing message does not affect others, and edited or streamed text can recover', () => {
  const partial = String.raw`### Answer

$$\frac{1}{`;
  const completed = partial + '2}$$';

  assert.deepEqual(renderMessageMarkdown(partial), { type: 'text', content: partial, reason: 'katex' });
  assert.match(renderMessageMarkdown('### Another message').content, /<h3>Another message<\/h3>/);
  const result = renderMessageMarkdown(completed);
  assert.equal(result.type, 'html');
  assert.match(result.content, /<h3>Answer<\/h3>/);
  assert.match(result.content, /class="katex"/);
});

test('other Markdown rendering exceptions also leave the message readable', () => {
  // encodeURIComponent throws on an unpaired surrogate in a code-block copy button.
  const message = '### Heading\n\n```\n\ud800\n```';
  assert.deepEqual(renderMessageMarkdown(message), { type: 'text', content: message, reason: 'markdown' });
});
