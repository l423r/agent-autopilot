import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, splitSuggestion } from '../web/markdown.mjs';
import { progress, rows } from './fixtures/progress-table.mjs';

test('heading → h3', () => {
  assert.equal(renderMarkdown('# Заголовок'), '<h3>Заголовок</h3>');
  assert.equal(renderMarkdown('### Ниже'), '<h3>Ниже</h3>');
});
test('bold, italic, inline code', () => {
  assert.equal(renderMarkdown('**b** и *i* и `c`'), '<p><strong>b</strong> и <em>i</em> и <code>c</code></p>');
});
test('inline code is not further formatted', () => {
  assert.equal(renderMarkdown('`**x**`'), '<p><code>**x**</code></p>');
});
test('unordered list', () => {
  assert.equal(renderMarkdown('- a\n- b'), '<ul><li>a</li><li>b</li></ul>');
});
test('ordered list', () => {
  assert.equal(renderMarkdown('1. a\n2. b'), '<ol><li>a</li><li>b</li></ol>');
});
test('checkbox items', () => {
  assert.equal(renderMarkdown('- [x] t\n- [ ] u'),
    '<ul><li class="task done"><input type="checkbox" checked disabled> t</li>' +
    '<li class="task"><input type="checkbox" disabled> u</li></ul>');
});
test('code block keeps indentation and escapes contents', () => {
  const src = '```js\nif (a < b) {\n    x = "<b>";\n}\n```';
  assert.equal(renderMarkdown(src), '<pre><code>if (a &lt; b) {\n    x = &quot;&lt;b&gt;&quot;;\n}</code></pre>');
});
test('code block is not formatted as markdown', () => {
  assert.equal(renderMarkdown('```\n# no\n- no **no**\n```'), '<pre><code># no\n- no **no**</code></pre>');
});
test('https link', () => {
  assert.equal(renderMarkdown('[t](https://x)'), '<p><a href="https://x" target="_blank" rel="noopener">t</a></p>');
});
test('paragraphs split by blank line, lines joined with <br>', () => {
  assert.equal(renderMarkdown('a\nb\n\nc'), '<p>a<br>b</p><p>c</p>');
});

test('XSS: script tag stays text', () => {
  const out = renderMarkdown('<script>alert(1)</script>');
  assert.ok(!out.includes('<script'), out);
  assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), out);
});
test('XSS: img onerror stays text', () => {
  const out = renderMarkdown('<img src=x onerror=alert(1)>');
  assert.ok(!out.includes('<img'), out);
  assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), out);
});
test('XSS: javascript: link is not a link', () => {
  const out = renderMarkdown('[x](javascript:alert(1))');
  assert.ok(!out.includes('<a'), out);
  assert.ok(!/href/i.test(out), out);
});
test('XSS: quotes in link url cannot break out of href', () => {
  const out = renderMarkdown('[x](https://a" onmouseover="alert(1))');
  assert.ok(!/<a [^>]*onmouseover/.test(out), out);
});
test('XSS: html inside headings, lists and links stays text', () => {
  const out = renderMarkdown('# <b>h</b>\n- <i>l</i>\n[<img src=x>](https://x)');
  assert.ok(!/<(b|i|img)[ >]/.test(out), out);
});

test('200 KB renders under 200 ms', () => {
  const chunk = '# Заголовок\nТекст с **жирным**, *курсивом* и `кодом` [ссылка](https://x).\n- [x] пункт\n1. номер\n\n```\ncode <b>\n```\n';
  const src = chunk.repeat(Math.ceil(200 * 1024 / chunk.length));
  renderMarkdown(src);
  const t0 = performance.now();
  renderMarkdown(src);
  const ms = performance.now() - t0;
  assert.ok(ms < 200, `${ms} ms`);
});
test('pathological input renders fast', () => {
  const src = '*'.repeat(50000) + '`'.repeat(50000) + '['.repeat(50000) + '](' .repeat(20000);
  const t0 = performance.now();
  renderMarkdown(src);
  assert.ok(performance.now() - t0 < 200);
});

test('markdown: код внутри ссылки', () => {
  const out = renderMarkdown('[`a`](https://x.y)');
  assert.match(out, /<a href="https:\/\/x\.y"[^>]*><code>a<\/code><\/a>/);
  assert.ok(!out.includes('\u0000'), JSON.stringify(out));
});

test('suggestion: last line is cut, text trimmed', () => {
  assert.deepEqual(splitSuggestion('Готово.\n\n<!-- suggest:   Да, запускай  -->\n'),
    { body: 'Готово.', suggestion: 'Да, запускай' });
});
test('suggestion: line in the middle → no suggestion, line hidden, text kept', () => {
  assert.deepEqual(splitSuggestion('a\n<!-- suggest: Да -->\nb'), { body: 'a\nb', suggestion: null });
  assert.deepEqual(splitSuggestion('Ответ <!-- suggest: Да --> ещё'), { body: 'Ответ ещё', suggestion: null });
});
test('suggestion: no line → null', () => {
  assert.deepEqual(splitSuggestion('Просто ответ'), { body: 'Просто ответ', suggestion: null });
});
test('suggestion: empty → null', () => {
  assert.deepEqual(splitSuggestion('Ответ\n<!-- suggest:   -->'), { body: 'Ответ', suggestion: null });
});
test('suggestion: longer than 200 chars → null', () => {
  assert.deepEqual(splitSuggestion(`Ответ\n<!-- suggest: ${'я'.repeat(201)} -->`), { body: 'Ответ', suggestion: null });
});
test('suggestion: service line never reaches rendered chat', () => {
  for (const t of ['a\n<!-- suggest: Да -->\nb', 'Ответ <!-- suggest: Да -->', 'x\n<!--suggest:-->', '<!-- suggest: Да -->\n\nтекст\n<!-- suggest: Нет -->']) {
    assert.doesNotMatch(renderMarkdown(splitSuggestion(t).body), /suggest/, t);
  }
});
test('suggestion: markup stays plain text', () => {
  assert.deepEqual(splitSuggestion('Ответ\n<!-- suggest: <b>x</b> -->'),
    { body: 'Ответ', suggestion: '<b>x</b>' });
});

const UP = 'uploads/0b7e2c3a-1f4d-4e6a-9c8b-2d5f7a9e1c30.png';
test('upload image → clickable thumbnail', () => {
  assert.equal(renderMarkdown(`![Превью](${UP})`),
    `<p><a href="${UP}" target="_blank" rel="noopener"><img src="${UP}" alt="Превью" loading="lazy"></a></p>`);
});
test('upload link → link', () => {
  assert.equal(renderMarkdown(`[превью](${UP})`),
    `<p><a href="${UP}" target="_blank" rel="noopener">превью</a></p>`);
});
test('upload image: every supported extension', () => {
  for (const ext of ['jpg', 'png', 'webp', 'gif']) {
    const p = UP.replace('.png', `.${ext}`);
    assert.match(renderMarkdown(`![a](${p})`), new RegExp(`<img src="${p}"`), ext);
  }
});
test('XSS: image urls other than uploads are not rendered', () => {
  for (const src of ['![x](javascript:alert(1))', '![x](https://evil/x.png)', '![x](uploads/../state.json)',
    '![x](uploads/0b7e2c3a-1f4d-4e6a-9c8b-2d5f7a9e1c30.svg)', '![x](/uploads/0b7e2c3a-1f4d-4e6a-9c8b-2d5f7a9e1c30.png)',
    '[x](uploads/../state.json)']) {
    const out = renderMarkdown(src);
    assert.ok(!out.includes('<img'), out);
    assert.ok(!/href="javascript/i.test(out), out);
    assert.ok(!/src="https?:/i.test(out), out);
    assert.ok(!/href="uploads\/\.\./.test(out), out);
  }
});
test('XSS: quotes in image caption are escaped', () => {
  const out = renderMarkdown(`![" onerror="x](${UP})`);
  assert.ok(out.includes('alt="&quot; onerror=&quot;x"'), out);
  // Only src, alt and loading attributes: no quote from the caption closes alt.
  assert.match(out, /<img src="[^"]*" alt="[^"]*" loading="lazy">/);
});
test('image caption carries no markup', () => {
  const out = renderMarkdown(`![\`a\` <b>](${UP})`);
  assert.ok(out.includes('alt="a &lt;b&gt;"'), out);
  assert.ok(!out.includes('\u0000'), JSON.stringify(out));
});

test('bare http(s) urls become links', () => {
  assert.equal(renderMarkdown('Смотрите https://youtu.be/abc?t=1&x=2 сегодня'),
    '<p>Смотрите <a href="https://youtu.be/abc?t=1&amp;x=2" target="_blank" rel="noopener">https://youtu.be/abc?t=1&amp;x=2</a> сегодня</p>');
});
test('bare url: trailing punctuation stays outside the link', () => {
  const out = renderMarkdown('См. https://example.com/a.');
  assert.ok(out.includes('href="https://example.com/a"'), out);
  assert.ok(out.endsWith('</a>.</p>'), out);
});
test('bare url in bold or italic: the closing asterisks stay outside the link', () => {
  assert.equal(renderMarkdown('**https://youtu.be/abc**'),
    '<p><strong><a href="https://youtu.be/abc" target="_blank" rel="noopener">https://youtu.be/abc</a></strong></p>');
  assert.equal(renderMarkdown('*https://b.com/x*'),
    '<p><em><a href="https://b.com/x" target="_blank" rel="noopener">https://b.com/x</a></em></p>');
});
test('bare url does not break [text](url) links or images', () => {
  const md = renderMarkdown('[видео](https://example.com/v) и ![x](' + UP + ')');
  assert.equal((md.match(/<a /g) || []).length, 2, md);
  assert.ok(md.includes('>видео</a>'), md);
  assert.equal(renderMarkdown('`https://example.com`'), '<p><code>https://example.com</code></p>');
});
test('XSS: bare urls with quotes, angle brackets and javascript: scheme', () => {
  const out = renderMarkdown('https://e.com/"onmouseover="x <script>alert(1)</script> javascript:alert(1)');
  assert.ok(!out.includes('<script'), out);
  assert.ok(!/href="javascript/i.test(out), out);
  assert.ok(!/href="[^"]*"[^>]*onmouseover/.test(out), out);
  assert.match(out, /<a href="https:\/\/e\.com\/" target="_blank" rel="noopener">/);
});

test('markdown table preserves escaped pipes and stops before the next heading', () => {
  const html = renderMarkdown([
    '| Образец | Комментарий |',
    '| --- | --- |',
    '| <img src=x> | `да\\|нет` |',
    '### Дальше | Проверки',
  ].join('\n'));
  assert.match(html, /<th scope="col">Образец<\/th>/);
  assert.match(html, /<td>&lt;img src=x&gt;<\/td><td><code>да\|нет<\/code><\/td>/);
  assert.match(html, /<\/table><\/div><h3>Дальше \| Проверки<\/h3>$/);
});

test('Прогресс по пульту — компактный разделитель, шесть строк и отдельный заголовок', () => {
  const html = renderMarkdown(progress);
  assert.match(html, /^<h3>Прогресс по пульту<\/h3><div [^>]+><table>/);
  assert.ok(html.includes('<thead><tr><th scope="col">План</th><th scope="col">Выполнено</th></tr></thead>'));
  const body = rows.map(([name, count]) => '<tr><td>' + name + '</td><td>' + count + '</td></tr>').join('');
  assert.ok(html.endsWith('<tbody>' + body + '</tbody></table></div><h3>Требует внимания</h3>'));
  assert.doesNotMatch(html, /\||---/);
  assert.equal(renderMarkdown('```\n' + progress + '\n```'), '<pre><code>' + progress + '</code></pre>');
});

test('sandbox targets stay out of HTML in links, images, tables and unfinished stream text', () => {
  const out = renderMarkdown([
    '| Материал | Состояние |',
    '|---|---|',
    '| [Отчёт](sandbox:/private/path/report%20(2).pdf) | [Лист](<sandbox:/private/other folder/list.pdf>) |',
    '',
    '![Снимок](sandbox:/private/screen.png) и [ещё](https://example.com/doc)',
    '[Черновик](sandbox:/private/incomplete(foo',
    '[Вложенный](sandbox:/private/nested(1(2)).pdf) и [следующий](https://example.com/next)',
  ].join('\n'));
  assert.match(out, /<table>/);
  for (const name of ['Отчёт', 'Лист', 'Снимок', 'Черновик', 'Вложенный'])
    assert.match(out, new RegExp(name + ' · Файл недоступен в пульте'));
  assert.match(out, /href="https:\/\/example.com\/doc"/);
  assert.match(out, /href="https:\/\/example.com\/next"/);
  assert.doesNotMatch(out, /sandbox:|private|<img|report%20|incomplete/);
  const hostile = renderMarkdown('[<b>Снимок</b>](sandbox:/private/https://example.invalid/path)');
  assert.match(hostile, /&lt;b&gt;Снимок&lt;\/b&gt;/);
  assert.doesNotMatch(hostile, /<a|<b>|sandbox:|private/);
});

test('пробелы перед sandbox в ссылке и незавершённом изображении не раскрывают путь', () => {
  const html = renderMarkdown('[Документ]( sandbox:/private/file.pdf ) и ![Фото](\t<sandbox:/private/photo');
  assert.doesNotMatch(html, /sandbox:|private|<img|<a /);
  assert.match(html, /Документ · Файл недоступен в пульте/);
  assert.match(html, /Фото · Файл недоступен в пульте/);
});

test('вложенные скобки в подписи sandbox не раскрывают путь', () => {
  const html = renderMarkdown('[Акт [PDF]](sandbox:/private/report.pdf) и ![Фото [вид [сбоку]]](sandbox:/private/photo');
  assert.doesNotMatch(html, /sandbox:|private|<img|<a /);
  assert.ok(html.includes('Акт [PDF] · Файл недоступен в пульте'));
  assert.ok(html.includes('Фото [вид [сбоку]] · Файл недоступен в пульте'));
  const preview = renderMarkdown('[![Фото](sandbox:/private/preview.png)](sandbox:/private/full.png)');
  assert.doesNotMatch(preview, /sandbox:|private|<img|<a /);
  assert.equal(preview, '<p><span class="img-gone">Фото · Файл недоступен в пульте</span></p>');
});

test('миниатюра из другой темы внутри sandbox не показывает адрес вложения', () => {
  const chat = { projectId: 'general', chatId: '6a370646-87ca-4fd7-9783-fa58bb80a8cc' };
  const other = UP + '?projectId=general&chatId=0b7e2c3a-1f4d-4e6a-9c8b-2d5f7a9e1c30';
  const html = renderMarkdown(`[![Фото [осмотр]](${other})](sandbox:/private/full.png)`, { chat });
  assert.equal(html, '<p><span class="img-gone">Фото [осмотр] · Файл недоступен в пульте</span></p>');
});

test('чат принимает только адреса вложений этой темы и существующие адреса отчётов', () => {
  const chat = { projectId: 'general', chatId: '6a370646-87ca-4fd7-9783-fa58bb80a8cc' };
  const id = '0b7e2c3a-1f4d-4e6a-9c8b-2d5f7a9e1c30';
  const picture = 'api/reports/image?project=Demo+Lab&id=' + id + '&index=0';
  const out = renderMarkdown([
    `![Вложение](${UP})`,
    `[Чужой снимок](${UP}?projectId=general&chatId=${id})`,
    `[Отчёт](#report=${id})`,
    `![Снимок из отчёта](${picture})`,
    `[Неизвестный адрес](api/reports/image?project=Demo+Lab&id=${id}&index=0&path=/tmp/a)`,
  ].join('\n'), { chat });
  assert.ok(out.includes(`src="${UP}?projectId=general&amp;chatId=${chat.chatId}"`));
  assert.match(out, /Чужой снимок · Файл недоступен в пульте/);
  assert.ok(out.includes(`href="#report=${id}"`));
  assert.ok(out.includes(`src="${picture.replaceAll('&', '&amp;')}"`));
  assert.doesNotMatch(out, /(?:src|href)="[^"]*(?:path=|chatId=0b7e2c3a)/);
});
