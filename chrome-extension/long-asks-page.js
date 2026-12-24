// An answer of Gemini as Markdown, for the long questions (12/24/2026): code comes out letter by letter, with its language,
// its indentation and its blank lines; titles, lists and tables stay what they are. The text the documentary's orders read
// (gemini-content.js, cleanDomFragmentToText) is another one and does not change.
//
// Put in the tab of a long question by long-asks.js, beside gemini-content.js, which calls it. It only reads the nodes it
// is given, so it can be tested without a browser (tests/geminiLongAsks.test.ts).
(function () {
  const SKIP_TAGS = new Set([
    'MODEL-THOUGHTS',
    'THINKING-PANEL',
    'MESSAGE-ACTIONS',
    'SOURCES-CAROUSEL',
    'SOURCES-LIST',
    'SOURCE-INLINE-CHIPS',
    'SOURCE-INLINE-CHIP',
    'RESPONSE-FAILURE-NOTICE',
    'BUTTON',
    'MAT-ICON',
    'SCRIPT',
    'STYLE',
    'SVG',
  ]);
  const SKIP_CLASSES =
    /(?:^|\s)(?:thoughts-container|thoughts-content|message-actions|response-container-footer|response-container-header|code-block-decoration|code-block-header|buttons-container|action-buttons|citation-marker|cdk-visually-hidden|visually-hidden)(?:\s|$)/;
  const BLOCKS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'MESSAGE-CONTENT', 'RESPONSE-ELEMENT', 'FIGURE', 'DETAILS', 'SUMMARY']);
  const LANGUAGES = {
    'c++': 'cpp',
    'c#': 'csharp',
    'f#': 'fsharp',
    'objective-c': 'objectivec',
    shell: 'bash',
    'plain text': '',
    plaintext: '',
    text: '',
    texto: '',
    code: '',
    'código': '',
    'code snippet': '',
    'fragmento de código': '',
  };
  const TICK = '`';

  const kids = (n) => Array.from(n.childNodes || []);
  const tagOf = (n) => String(n.tagName || '').toUpperCase();
  const attr = (n, name) => String((n.getAttribute && n.getAttribute(name)) || '');
  const raw = (n) => {
    if (n.nodeType === 3) return n.nodeValue || '';
    if (n.nodeType !== 1) return '';
    return tagOf(n) === 'BR' ? '\n' : kids(n).map(raw).join('');
  };
  const find = (n, test) => {
    for (const k of kids(n)) {
      if (k.nodeType !== 1) continue;
      if (test(k)) return k;
      const deeper = find(k, test);
      if (deeper) return deeper;
    }
    return null;
  };
  // what the header of a code block says, without its buttons
  const words = (n) => {
    if (n.nodeType === 3) return n.nodeValue || '';
    return n.nodeType !== 1 || SKIP_TAGS.has(tagOf(n)) ? '' : kids(n).map(words).join(' ');
  };

  function languageOf(block, code) {
    const cls = /(?:^|\s)lang(?:uage)?-([\w+#-]+)/i.exec(code ? attr(code, 'class') : '');
    const header = find(block, (n) => /code-block-(?:decoration|header)/.test(attr(n, 'class')));
    const said = String((cls && cls[1]) || (header ? words(header) : ''))
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (Object.prototype.hasOwnProperty.call(LANGUAGES, said)) return LANGUAGES[said];
    return /^[\w+#.-]{1,20}$/.test(said) ? said : '';
  }

  /** opts.cites: the numbers of the sources of an investigation stay as [3]. */
  function toMarkdown(root, opts = {}) {
    const kept = []; // what nothing below may touch
    const keepBlock = (s) => `\n\n\uE000${kept.push(s) - 1}\uE001\n\n`;
    const keepInline = (s) => `\uE002${kept.push(s) - 1}\uE003`;
    const fenced = (code, language) => {
      const longest = Math.max(2, ...(code.match(/`+/g) || []).map((x) => x.length));
      const mark = TICK.repeat(longest + 1);
      return keepBlock(`${mark}${language}\n${code.replace(/\s+$/, '')}\n${mark}`);
    };
    const tidy = (s) =>
      s
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n (?=\S)/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    const oneLine = (s) => tidy(s).replace(/\s*\n\s*/g, ' ');

    const table = (n) => {
      const rows = [];
      const cellsOf = (tr) =>
        kids(tr)
          .filter((c) => c.nodeType === 1 && /^T[DH]$/.test(tagOf(c)))
          .map((c) => oneLine(inside(c)).replace(/\|/g, '\\|'));
      const gather = (x) => {
        for (const k of kids(x)) {
          if (k.nodeType !== 1) continue;
          if (tagOf(k) === 'TR') rows.push(cellsOf(k));
          else gather(k);
        }
      };
      gather(n);
      const full = rows.filter((r) => r.length);
      if (!full.length) return '';
      const width = Math.max(...full.map((r) => r.length));
      const line = (r) => `| ${Array.from({ length: width }, (_, i) => r[i] || '').join(' | ')} |`;
      return `\n\n${[line(full[0]), `|${' --- |'.repeat(width)}`, ...full.slice(1).map(line)].join('\n')}\n\n`;
    };

    const list = (n) => {
      let number = Number(attr(n, 'start')) || 1;
      const ordered = tagOf(n) === 'OL';
      const items = kids(n)
        .filter((k) => k.nodeType === 1 && !SKIP_TAGS.has(tagOf(k)))
        .map((li) => {
          const mark = ordered ? `${number++}. ` : '- ';
          const body = tidy(tagOf(li) === 'LI' ? inside(li) : walk(li)).replace(/\n\n(?=\s*(?:- |\d+\. ))/g, '\n');
          return mark + body.split('\n').join(`\n${' '.repeat(mark.length)}`);
        });
      return `\n\n${items.join('\n')}\n\n`;
    };

    const inside = (n) => kids(n).map(walk).join('');

    const walk = (n) => {
      if (n.nodeType === 3) return (n.nodeValue || '').replace(/\s+/g, ' ');
      if (n.nodeType !== 1) return '';
      const tag = tagOf(n);
      const source = attr(n, 'data-turn-source-index');
      if (tag === 'SOURCE-FOOTNOTE' || source) {
        if (!opts.cites) return '';
        const from = source ? n : find(n, (x) => Boolean(attr(x, 'data-turn-source-index')));
        const number = from ? attr(from, 'data-turn-source-index').trim() : '';
        return number ? `[${number}]` : '';
      }
      if (SKIP_TAGS.has(tag) || SKIP_CLASSES.test(attr(n, 'class'))) return '';
      const math = attr(n, 'data-math');
      if (math) return /math-block/.test(attr(n, 'class')) ? keepBlock(`$$${math}$$`) : keepInline(`$${math}$`);
      if (tag === 'CODE-BLOCK' || tag === 'PRE') {
        const code = find(n, (x) => tagOf(x) === 'CODE') || find(n, (x) => tagOf(x) === 'PRE') || n;
        return fenced(raw(code), languageOf(n, code));
      }
      if (tag === 'CODE') {
        const code = raw(n);
        if (/\n/.test(code.trim())) return fenced(code, languageOf(n, n));
        if (!code.trim()) return '';
        return keepInline(code.includes(TICK) ? `${TICK}${TICK} ${code} ${TICK}${TICK}` : `${TICK}${code}${TICK}`);
      }
      if (tag === 'BR') return '\n';
      if (tag === 'HR') return '\n\n---\n\n';
      if (/^H[1-6]$/.test(tag)) {
        const title = oneLine(inside(n));
        return title ? `\n\n${'#'.repeat(Number(tag[1]))} ${title}\n\n` : '';
      }
      if (tag === 'UL' || tag === 'OL') return list(n);
      if (tag === 'TABLE') return table(n);
      if (tag === 'BLOCKQUOTE') {
        const quoted = tidy(inside(n))
          .split('\n')
          .map((l) => `> ${l}`.trimEnd());
        return `\n\n${quoted.join('\n')}\n\n`;
      }
      const text = inside(n);
      if (tag === 'STRONG' || tag === 'B' || tag === 'EM' || tag === 'I') {
        const mark = tag === 'STRONG' || tag === 'B' ? '**' : '*';
        const [, before, middle, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
        return middle && !/\n/.test(middle) ? `${before}${mark}${middle}${mark}${after}` : text;
      }
      if (tag === 'A') {
        const href = attr(n, 'href');
        const label = oneLine(text);
        const useful = /^https?:\/\//.test(href) && !/^https:\/\/(?:www\.)?google\.com\/search/.test(href);
        return useful && label && label !== href ? `[${label}](${href})` : text;
      }
      if (BLOCKS.has(tag)) return `\n\n${text}\n\n`;
      return text;
    };

    return tidy(walk(root))
      .replace(/^(?:Gemini said|Gemini dijo)\s*/i, '')
      .replace(/[ \t]*\uE000(\d+)\uE001/g, (_, i) => kept[Number(i)])
      .replace(/\uE002(\d+)\uE003/g, (_, i) => kept[Number(i)])
      .trim();
  }

  globalThis.huellasLongAskMarkdown = toMarkdown;
})();
