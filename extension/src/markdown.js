/*
 * Markdown conversion helpers.
 * Pure DOM -> Markdown/text conversion. No network, no eval.
 * Loaded in content scripts, the side panel, and Node tests (via vm).
 */
(function (global) {
  'use strict';

  var SKIP_TAGS = {
    SCRIPT: 1, STYLE: 1, SVG: 1, BUTTON: 1, INPUT: 1, TEXTAREA: 1,
    SELECT: 1, NOSCRIPT: 1, IFRAME: 1, CANVAS: 1, VIDEO: 1, AUDIO: 1
  };

  function cleanText(s) {
    return String(s == null ? '' : s).replace(/ /g, ' ').replace(/[ \t]+/g, ' ');
  }

  function normalizeBlock(s) {
    return String(s == null ? '' : s)
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function texFromKatex(node) {
    if (!node || !node.querySelector) return '';
    var ann = node.querySelector('annotation[encoding="application/x-tex"]');
    if (ann && ann.textContent) return ann.textContent.trim();
    return '';
  }

  function codeLanguage(pre) {
    var code = pre && pre.querySelector ? pre.querySelector('code') : null;
    var cls = ((code && code.className) || '') + ' ' + ((pre && pre.className) || '');
    var m = cls.match(/(?:language|lang)-([A-Za-z0-9_+-]+)/);
    if (m) return m[1];
    // DeepSeek code banner: look for a short banner label inside the block.
    if (pre && pre.querySelector) {
      var banner = pre.querySelector('[class*="banner"], [class*="header"], [class*="lang"]');
      if (banner) {
        var t = cleanText(banner.textContent).trim().split(/\s+/)[0];
        if (t && t.length <= 20 && !/copy|复制/i.test(t)) return t.toLowerCase();
      }
    }
    return '';
  }

  function codeText(pre) {
    var code = pre && pre.querySelector ? pre.querySelector('code') : null;
    var raw = code ? code.textContent : (pre ? pre.textContent : '');
    return String(raw || '').replace(/\n+$/, '');
  }

  function tableToMarkdown(table) {
    var rows = [];
    var trs = table.querySelectorAll('tr');
    for (var i = 0; i < trs.length; i++) {
      var cells = trs[i].querySelectorAll('th, td');
      var row = [];
      for (var j = 0; j < cells.length; j++) {
        row.push(normalizeBlock(inlineToMarkdown(cells[j])).replace(/\|/g, '\\|').replace(/\n+/g, ' '));
      }
      if (row.length) rows.push(row);
    }
    if (!rows.length) return '';
    var width = Math.max.apply(null, rows.map(function (r) { return r.length; }));
    rows = rows.map(function (r) {
      while (r.length < width) r.push('');
      return r;
    });
    var out = ['| ' + rows[0].join(' | ') + ' |'];
    out.push('| ' + rows[0].map(function () { return '---'; }).join(' | ') + ' |');
    for (var k = 1; k < rows.length; k++) out.push('| ' + rows[k].join(' | ') + ' |');
    return out.join('\n');
  }

  function inlineToMarkdown(node) {
    if (!node) return '';
    if (node.nodeType === 3) return cleanText(node.nodeValue);
    if (node.nodeType !== 1) return '';
    var tag = node.tagName;
    if (SKIP_TAGS[tag]) return '';
    if (node.getAttribute && node.getAttribute('aria-hidden') === 'true' && !node.classList.contains('katex')) {
      // KaTeX visual layer is aria-hidden but carries an annotation sibling; handled below.
      if (!node.querySelector || !node.querySelector('annotation')) return '';
    }
    if (node.classList && (node.classList.contains('katex') || node.classList.contains('katex-display'))) {
      var tex = texFromKatex(node);
      if (tex) return node.classList.contains('katex-display') ? '\n\n$$' + tex + '$$\n\n' : '$' + tex + '$';
    }
    var inner = childrenInline(node);
    switch (tag) {
      case 'BR': return '\n';
      case 'STRONG': case 'B': return inner.trim() ? '**' + inner.trim() + '**' : inner;
      case 'EM': case 'I': return inner.trim() ? '*' + inner.trim() + '*' : inner;
      case 'DEL': case 'S': return inner.trim() ? '~~' + inner.trim() + '~~' : inner;
      case 'CODE': return '`' + String(node.textContent || '').replace(/`/g, '\\`') + '`';
      case 'A': {
        var href = node.getAttribute('href') || '';
        var label = inner.trim() || href;
        return href ? '[' + label + '](' + href + ')' : label;
      }
      case 'IMG': {
        var alt = node.getAttribute('alt') || '';
        var src = node.getAttribute('src') || '';
        return src ? '![' + alt + '](' + src + ')' : alt;
      }
      default: return inner;
    }
  }

  function childrenInline(node) {
    var out = '';
    var kids = node.childNodes || [];
    for (var i = 0; i < kids.length; i++) out += inlineToMarkdown(kids[i]);
    return out;
  }

  function listToMarkdown(list, depth) {
    var ordered = list.tagName === 'OL';
    var items = [];
    var start = parseInt(list.getAttribute && list.getAttribute('start'), 10) || 1;
    var lis = list.children || [];
    var idx = 0;
    for (var i = 0; i < lis.length; i++) {
      var li = lis[i];
      if (!li || li.tagName !== 'LI') continue;
      var marker = ordered ? (start + idx) + '. ' : '- ';
      idx++;
      var parts = [];
      var kids = li.childNodes || [];
      for (var j = 0; j < kids.length; j++) {
        var child = kids[j];
        if (child.nodeType === 1 && (child.tagName === 'UL' || child.tagName === 'OL')) {
          parts.push(listToMarkdown(child, depth + 1));
        } else {
          parts.push(inlineToMarkdown(child));
        }
      }
      var body = normalizeBlock(parts.join(' '));
      var indent = '  '.repeat(depth);
      var lines = body.split('\n');
      items.push(indent + marker + (lines[0] || ''));
      for (var k = 1; k < lines.length; k++) {
        items.push(indent + '  ' + lines[k]);
      }
    }
    return items.join('\n');
  }

  function blockToMarkdown(node) {
    if (!node) return '';
    if (node.nodeType === 3) return cleanText(node.nodeValue);
    if (node.nodeType !== 1) return '';
    var tag = node.tagName;
    if (SKIP_TAGS[tag]) return '';
    if (node.classList && node.classList.contains('katex-display')) {
      var tex = texFromKatex(node);
      if (tex) return '$$' + tex + '$$';
    }
    switch (tag) {
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': {
        var level = parseInt(tag.slice(1), 10);
        return '#'.repeat(level) + ' ' + normalizeBlock(childrenInline(node));
      }
      case 'PRE': {
        var lang = codeLanguage(node);
        var text = codeText(node);
        var fence = text.indexOf('```') >= 0 ? '````' : '```';
        return fence + lang + '\n' + text + '\n' + fence;
      }
      case 'TABLE': return tableToMarkdown(node);
      case 'UL': case 'OL': return listToMarkdown(node, 0);
      case 'BLOCKQUOTE': {
        var inner = childrenBlocks(node);
        return inner.split('\n').map(function (l) { return l ? '> ' + l : '>'; }).join('\n');
      }
      case 'HR': return '---';
      case 'P': return normalizeBlock(childrenInline(node));
      default: return childrenBlocks(node);
    }
  }

  function childrenBlocks(node) {
    var parts = [];
    var kids = node.childNodes || [];
    var inlineBuffer = '';
    function flush() {
      var t = normalizeBlock(inlineBuffer);
      if (t) parts.push(t);
      inlineBuffer = '';
    }
    for (var i = 0; i < kids.length; i++) {
      var child = kids[i];
      if (child.nodeType === 1 && isBlockTag(child.tagName)) {
        flush();
        var md = blockToMarkdown(child);
        if (normalizeBlock(md)) parts.push(normalizeBlock(md));
      } else {
        inlineBuffer += inlineToMarkdown(child);
      }
    }
    flush();
    return parts.join('\n\n');
  }

  function isBlockTag(tag) {
    return /^(P|DIV|SECTION|ARTICLE|H1|H2|H3|H4|H5|H6|UL|OL|PRE|TABLE|BLOCKQUOTE|HR|FIGURE|FIGCAPTION|HEADER|FOOTER|MAIN|ASIDE|NAV|LI)$/.test(tag || '');
  }

  function elementToMarkdown(el) {
    if (!el) return '';
    return normalizeBlock(childrenBlocks(el));
  }

  function elementToText(el) {
    if (!el) return '';
    var t = el.innerText != null ? el.innerText : el.textContent;
    return normalizeBlock(t || '');
  }

  function roleLabel(role, siteLabel) {
    if (role === 'user') return '用户';
    if (role === 'assistant') return siteLabel || 'AI';
    return role || '消息';
  }

  function conversationToMarkdown(conv) {
    conv = conv || {};
    var lines = [];
    lines.push('# ' + (conv.title || '未命名对话'));
    lines.push('');
    lines.push('- 来源：' + (conv.siteLabel || conv.site || ''));
    if (conv.url) lines.push('- 链接：' + conv.url);
    lines.push('- 导出时间：' + new Date(conv.exportedAt || Date.now()).toISOString());
    lines.push('');
    var messages = conv.messages || [];
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      lines.push('## ' + roleLabel(m.role, conv.siteLabel));
      lines.push('');
      lines.push(normalizeBlock(m.markdown || m.text || ''));
      lines.push('');
    }
    return normalizeBlock(lines.join('\n')) + '\n';
  }

  function safeFilename(title, fallback) {
    var name = String(title || fallback || 'conversation')
      .replace(/[\\/:*?"<>| -]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    return (name || 'conversation') + '.md';
  }

  global.CAO_markdown = {
    elementToMarkdown: elementToMarkdown,
    elementToText: elementToText,
    conversationToMarkdown: conversationToMarkdown,
    safeFilename: safeFilename,
    normalizeBlock: normalizeBlock,
    _internals: { tableToMarkdown: tableToMarkdown, listToMarkdown: listToMarkdown }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
