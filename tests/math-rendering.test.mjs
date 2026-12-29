import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { renderMathInText } from '../app/math-renderer.js';
import { renderMarkdown, balanceDelimitersForStreaming } from '../app/markdown-renderer.js';
import { createResponseStream } from '../app/response-stream.js';

// Exercise the same bundled engine as the browser, including its MathML and SVG output.
const context = vm.createContext({});
vm.runInContext(readFileSync(new URL('../katex.min.js', import.meta.url), 'utf8'), context);
globalThis.katex = context.katex;

test('stream structure buffers incomplete emphasis, links, formulas and table headers', () => {
    const live = text => renderMarkdown(text, { streaming: true });
    for (const [source, pending] of [
        ['##', '##'], ['Start **bold', '*'], ['Start [link](https://', '[link]'],
        ['Start \\(x^', 'x^'], ['Start `code', '`code'], ['| A | B |\n|---|', '| A |'],
        ['- **Pending', '-']
    ]) assert.ok(!live(source).includes(pending), source);
    assert.match(live('## Section'), /<h3[^>]*>Section<\/h3>/);
    assert.match(live('Start **bold**'), /<strong>bold<\/strong>/);
    assert.match(live('Start *italic*'), /<em>italic<\/em>/);
    assert.match(live('Start [link](https://example.com)'), /href="https:\/\/example\.com"/);
    assert.match(live('Start [1]'), /citation-source-logo/);
    assert.match(live('| A | B |\n| --- | --- |\n| a | b |'), /<th scope="col">A<\/th>/);
    assert.match(renderMarkdown('| ordinary | pipes |\nThis is prose.'), /ordinary.*<br>This is prose/);
    assert.match(renderMarkdown('Unfinished [link]('), /Unfinished \[link\]\(/);
});

test('numbered and nested list items retain continuation paragraphs, math and fenced code', () => {
    const source = ['3. First $x^2$', '   Continue with `const x`.', '', '   A separate paragraph.', '',
        '   7) Nested', '      - Further detail', '', '   ```js', '   const sample = 1;', '   ```', '',
        '4. Next', '+ Separate list'].join('\n');
    const html = renderMarkdown(source);
    assert.match(html, /<ol[^>]*start="3"/);
    assert.match(html, /<ol[^>]*start="7"/);
    assert.match(html, /<li>Nested<ul[^>]*><li>Further detail/);
    assert.match(html, /<p[^>]*>A separate paragraph\.<\/p>/);
    assert.match(html, /<br>Continue with <code[^>]*>const x<\/code>/);
    assert.match(html, /class="katex"/);
    assert.match(html, /<li>Next<\/li><\/ol>\n<ul/);
    assert.match(html, /assistant-md-code-container/);
    const render = value => renderMarkdown(value, { streaming: true });
    const update = createResponseStream();
    const pending = update.update('- First $$x^2$$\n\n', render);
    assert.equal(pending.stable, '');
    assert.match(update.update('- First $$x^2$$\n\n  - Child\n- Next', render).active, /<li>Child<\/li><\/ul><\/li><li>Next/);
});

test('provider-shaped answers preserve TeX source, nested Markdown, table pipes and code', () => {
    const examples = [
        { choices: [{ message: { content: String.raw`\[\int_0^1\frac{1}{\sqrt[3]{1+x^2}}\,dx\]` } }] },
        { candidates: [{ content: { parts: [{ text: String.raw`Differential equation \(\partial_t u = \nabla^2 u\).` }] } }] },
        { choices: [{ message: { content: String.raw`$Z = R + j\omega L$ and $\det\begin{pmatrix}1 & 0 \\ 0 & 1\end{pmatrix}=1$.` } }] }
    ];
    for (const entry of examples) {
        const raw = entry.choices?.[0].message.content || entry.candidates[0].content.parts[0].text;
        const html = renderMarkdown(raw);
        assert.ok(html.includes('katex-mathml') && html.includes('katex-html'));
        assert.ok(!html.includes('math-source-fallback'));
    }
    const table = renderMarkdown('| Formula | Value |\n| --- | --- |\n| $\\left|x\\right|$ | $x^2$ |');
    assert.equal((table.match(/<td>/g) || []).length, 2);
    assert.equal((table.match(/class="katex-mathml"/g) || []).length, 2);
    assert.match(renderMarkdown('- Parent\n  1. Child $x^2$\n  2. Child\n- Next'), /<li>Parent<ol[^>]*><li>Child/);
    const code = renderMarkdown('Literal `\\[x^2\\]` and escaped \\$99.');
    assert.match(code, /assistant-md-inline-code/);
    assert.doesNotMatch(code, /class="katex"/);
});

test('interruption, malformed math, unsafe commands and oversized input preserve inert source', () => {
    for (const raw of ['\\(\\frac{1}{', '$$x^2', '$\\unknown{x}$', '$\\href{javascript:alert(1)}{x}$', '$' + '{'.repeat(65) + 'x' + '}'.repeat(65) + '$']) {
        const html = renderMarkdown(raw);
        assert.match(html, /math-source-fallback/);
        assert.doesNotMatch(html, /<a\s|<script|href=/);
    }
    const updates = createResponseStream();
    const partial = updates.update('First paragraph.\n\nSolve $x_^', text => renderMarkdown(text, { streaming: true }));
    assert.doesNotMatch(partial.active, /class="katex"/);
    const complete = updates.update('First paragraph.\n\nSolve $x_^2$', text => renderMarkdown(text, { streaming: true }));
    assert.equal(complete.stable, '');
});

test('blank lines separate Markdown blocks without adding extra visual lines', () => {
    const rendered = renderMarkdown('## Heading\n\nFirst line\nSecond line\n\n\n- First item\n- Second item\n\n> A quote.');
    assert.match(rendered, /First line<br>Second line/);
    assert.equal((rendered.match(/<br>/g) || []).length, 1, 'Only the explicit line break inside the paragraph should remain');
    assert.match(rendered, /<h3[^>]*>Heading<\/h3>/);
    assert.match(rendered, /<ul[^>]*>/);
    assert.match(rendered, /<blockquote[^>]*>/);
});

test('inline equations preserve the complete KaTeX output through Markdown formatting', () => {
    for (const expression of [
        String.raw`x_i^2 + y_j^2 = z_k^2`,
        String.raw`\sqrt{\tan x}`,
        String.raw`\text{net\_income} = a_1 * b_2`,
        String.raw`\frac{1}{2} + \text{[1]}`,
        String.raw`\begin{pmatrix}1 & 2 \\ 3 & 4\end{pmatrix}`,
        String.raw`2 + 2 = 4`
    ]) {
        const rendered = renderMarkdown(`Let $${expression}$ be the expression.`);
        const expected = context.katex.renderToString(expression, { displayMode: false, throwOnError: false });
        assert.ok(rendered.includes(expected), `KaTeX markup was rewritten for ${expression}`);
        assert.ok(!rendered.includes('@@JARVIS_'), 'No math placeholders should leak');
    }
});

test('renderMathInText does not rewrite annotations or reparse generated math', () => {
    const expression = String.raw`x_1^2 + \text{cost: \$50}`;
    const expected = context.katex.renderToString(expression, { displayMode: false, throwOnError: false });
    assert.equal(renderMathInText(`\\(${expression}\\)`), `<span class="math-inline">${expected}</span>`);
});

test('display integrals, nested fractions, alignments and matrices use the bundled engine', () => {
    for (const expression of [
        String.raw`\int \sqrt{\tan x}\,dx`,
        String.raw`\frac{1}{\sqrt{2}}\ln\left|\frac{t^2-\sqrt{2}t+1}{t^2+\sqrt{2}t+1}\right| + C`,
        String.raw`\begin{aligned}t &= \sqrt{\tan x} \\ dx &= \frac{2t}{1+t^4}\,dt\end{aligned}`,
        String.raw`\begin{pmatrix}a & b \\ c & d\end{pmatrix}`
    ]) {
        const rendered = renderMarkdown(`Before.\n\n$$${expression}$$\n\nAfter.`);
        const expected = context.katex.renderToString(expression, { displayMode: true, throwOnError: false });
        assert.ok(rendered.includes(expected), `Display output was rewritten for ${expression}`);
        assert.ok(!rendered.includes('katex-error'));
        assert.ok(!rendered.includes('<p class="assistant-md-p"><div class="math-display-block">'));
    }
});

test('currency, code and surrounding Markdown retain their formatting', () => {
    const rendered = renderMarkdown('Price: $50 each and $12.99 monthly. **Use** $x_1^2$ with `user_id`.\n\n```js\nconst price = "$50";\n```');
    assert.ok(rendered.includes('$50 each and $12.99 monthly'));
    assert.ok(rendered.includes('<strong>Use</strong>'));
    assert.ok(rendered.includes('<code class="assistant-md-inline-code">user_id</code>'));
    assert.ok(rendered.includes('assistant-md-code-block'));
});

test('streaming balances real equations without adding dollars after prices or display math', () => {
    for (const source of [
        'The price is $50 each.',
        'Let $t = x^2$. The price is $50 each.',
        '$$x^2$$',
        String.raw`Let \(x_1^2 + \text{cost: \$50}\) be the expression.`,
        '```js\nconst price = "$50";\n```',
        '```python\narr = "\\[x\\]"\n```\nDone.'
    ]) assert.equal(balanceDelimitersForStreaming(source), source);
    assert.equal(balanceDelimitersForStreaming('Let $x^2'), 'Let $x^2$');
    assert.equal(balanceDelimitersForStreaming('Let $2 + 2 = 4'), 'Let $2 + 2 = 4$');
    const strayCloseRendered = renderMarkdown('Running this code returns the solutions.\n\\]\n\\]\n\\]');
    assert.ok(!strayCloseRendered.includes('\\]'), 'Orphan \\] lines outside code/math must be stripped');
});

test('inline bold stays scoped within blocks and avoids literal ** corruption', () => {
    const bleedRendered = renderMarkdown('**First unclosed heading\n\nSecond**: normal paragraph with **Winner**.');
    assert.match(bleedRendered, /First unclosed heading<\/p>/);
    assert.ok(!bleedRendered.includes('<strong>First unclosed heading</p>'), 'Bold must never span across paragraph tags');
    assert.ok(!bleedRendered.includes('Second**'), 'Dangling ** tokens must not render literally');
    assert.match(bleedRendered, /<strong>Winner<\/strong>/);

    const mixedRendered = renderMarkdown('**Composer A (*Film One*)**: score details.\n**Composer B**: *Film Two* and x**2.');
    assert.match(mixedRendered, /<strong>Composer A \(<em>Film One<\/em>\)<\/strong>: score details\./);
    assert.match(mixedRendered, /<strong>Composer B<\/strong>: <em>Film Two<\/em> and x\*\*2\./);
});

test('inline backticks, fenced code delimiters, equation environments, and horizontal rules render cleanly', () => {
    const codeAndMath = renderMarkdown(
        'Inline code `price = $50, arr[1], x^2` should stay literal.\n\n' +
        '```python\n' +
        'formula = "\\\\(x^2 + y^2\\\\) and \\\\[z = 1\\\\]"\n' +
        '```\n\n' +
        '---\n\n' +
        '\\begin{equation}\nE = mc^2\n\\end{equation}\n\n' +
        '\\begin{eqnarray*}\na + b &= c\n\\end{eqnarray*}'
    );

    assert.ok(codeAndMath.includes('<code class="assistant-md-inline-code">price = $50, arr[1], x^2</code>'), 'Inline code with $, [], ^ must stay verbatim');
    assert.ok(!codeAndMath.includes('citation-badge'), 'Citation [1] inside inline code must not become a citation badge');
    assert.ok(codeAndMath.includes('assistant-md-code-block') && !codeAndMath.includes('math-inline'), 'Delimiters inside fenced python blocks must not be converted into math');
    assert.ok(codeAndMath.includes('<hr class="assistant-md-hr">'), 'Standalone --- should render horizontal rule');
    assert.ok(!codeAndMath.includes('katex-error'), 'equation and eqnarray* environments must render without KaTeX errors');
    assert.equal((codeAndMath.match(/class="math-display-block"/g) || []).length, 2, 'Both equation and eqnarray* blocks should render as display math');
});

test('pipe rows without separator render as a table, not raw pipes', () => {
    const html = renderMarkdown('| Company | Model | Date | Source |\n| Acme | **One** | Early 2026 | [2] |\n| Beta | Two | Late 2026 |');
    assert.match(html, /assistant-md-table/);
    assert.equal((html.match(/<td>/g) || []).length, 8);
    assert.ok(!html.includes('| Acme |'));
});

test('blank lines between table rows do not split table into raw pipes', () => {
    const html = renderMarkdown('| Company | Model |\n|---|---|\n| Acme | One |\n\n| Beta | Two |\n\n| Gamma | Three |');
    assert.equal((html.match(/assistant-md-table-wrap/g) || []).length, 1);
    assert.equal((html.match(/<td>/g) || []).length, 6);
    assert.ok(!html.includes('| Beta |'));
});
