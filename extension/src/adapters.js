/*
 * Site adapters for DeepSeek and Kimi.
 *
 * Defensive by design:
 * - Multiple selector fallbacks per concept (stable semantic classes first,
 *   hashed/structural classes last).
 * - Conversation identity comes from the URL whenever possible; title-hash
 *   ids are only a fallback for non-anchor sidebar items.
 * - Every extraction returns a status object so the UI can show
 *   "adapter needs update" instead of failing silently.
 *
 * Public DOM references used (checked 2026-11-29):
 * - DeepSeek: .ds-message, .ds-assistant-message-main-content, .ds-markdown,
 *   .ds-think-content, .ds-virtual-list-visible-items,
 *   [data-virtual-list-item-key] (krkn-s/userscripts DeepSeek export docs;
 *   Greasyfork DeepSeek Chat Exporter config).
 * - Kimi: .chat-content-item, .chat-content-item-user, .user-content,
 *   .markdown (shenlan-ai/PolyQuery scraping config); /chat/{id} URLs.
 */
(function (global) {
  'use strict';

  var MD = global.CAO_markdown;

  function qsa(root, selector) {
    if (!root || !root.querySelectorAll) return [];
    try {
      return Array.prototype.slice.call(root.querySelectorAll(selector));
    } catch (e) {
      return [];
    }
  }

  function qs(root, selector) {
    if (!root || !root.querySelector) return null;
    try { return root.querySelector(selector); } catch (e) { return null; }
  }

  function firstMatch(root, selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var el = qs(root, selectors[i]);
      if (el) return el;
    }
    return null;
  }

  function countSelectorGroup(root, selectors) {
    if (!selectors || !selectors.length) return 0;
    for (var i = 0; i < selectors.length; i++) {
      var n = qsa(root, selectors[i]).length;
      if (n > 0) return n;
    }
    return 0;
  }

  function cleanTitle(raw) {
    var t = String(raw || '').replace(/\s+/g, ' ').trim();
    // Strip common sidebar date-group labels that sometimes get concatenated.
    t = t.replace(/^(今天|昨天|前天|最近\s*\d+\s*天|7\s*天内|30\s*天内|更早)\s*/, '');
    return t.slice(0, 200);
  }

  function hashId(str) {
    var h = 5381;
    var s = String(str || '');
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return 'h' + h.toString(36);
  }

  function titleFromAnchor(a) {
    var labelled = firstMatch(a, ['[class*="title"]', '[class*="name"]', '.title', '.chat-title']);
    var raw = labelled ? labelled.textContent : a.textContent;
    return cleanTitle(raw);
  }

  function dedupeConversations(list) {
    var seen = {};
    var out = [];
    list.forEach(function (c) {
      if (!c || !c.id || !c.title) return;
      if (seen[c.id]) return;
      seen[c.id] = 1;
      out.push(c);
    });
    return out;
  }

  /* ---------------- DeepSeek ---------------- */

  var deepseek = {
    id: 'deepseek',
    label: 'DeepSeek',
    hosts: ['chat.deepseek.com'],
    diagnosticSelectors: {
      listAnchors: ['a[href*="/a/chat/"], a[href*="/chat/"]'],
      fallbackListItems: ['[data-testid*="chat"] [role="button"], [class*="sidebar"] [class*="item"], [class*="history"] [class*="item"]'],
      messageNodes: ['[data-virtual-list-item-key]', '.ds-message'],
      assistantMarkers: ['.ds-assistant-message-main-content', '[data-message-author-role="assistant"], [data-author="assistant"]', '.ds-markdown'],
      userMarkers: ['[data-message-author-role="user"], [data-author="user"]', '.ds-message._9663006', '._9663006'],
      thinkContent: ['.ds-think-content'],
      titleElements: ['.afa34042.e37a04e4.e0a1edb7, [class*="chat-title"], header [class*="title"]']
    },

    conversationIdFromUrl: function (url) {
      try {
        var u = new URL(url);
        var m = u.pathname.match(/\/a\/chat\/(?:s\/)?([A-Za-z0-9_-]+)/);
        if (m) return m[1];
        m = u.pathname.match(/\/chat\/([A-Za-z0-9_-]+)/);
        return m ? m[1] : '';
      } catch (e) { return ''; }
    },

    listConversations: function (doc) {
      var out = [];
      var anchors = qsa(doc, 'a[href*="/a/chat/"], a[href*="/chat/"]');
      anchors.forEach(function (a) {
        var href = a.getAttribute('href') || '';
        var abs = href;
        try { abs = new URL(href, doc.location.href).href; } catch (e) { /* keep raw */ }
        var id = deepseek.conversationIdFromUrl(abs);
        var title = titleFromAnchor(a);
        if (id && title) out.push({ id: id, title: title, url: abs });
      });
      if (!out.length) {
        // Fallback: non-anchor sidebar items (clickable divs). Identity falls
        // back to a title hash; opening relies on the site sidebar itself.
        var items = qsa(doc, '[data-testid*="chat"] [role="button"], [class*="sidebar"] [class*="item"], [class*="history"] [class*="item"]');
        items.forEach(function (el) {
          var title = cleanTitle(el.textContent);
          if (title && title.length > 1 && title.length < 120) {
            out.push({ id: hashId(title), title: title, url: '' });
          }
        });
      }
      return dedupeConversations(out);
    },

    messageNodes: function (doc) {
      var wrappers = qsa(doc, '[data-virtual-list-item-key]');
      var nodes = [];
      if (wrappers.length) {
        wrappers.forEach(function (w) {
          var msg = qs(w, '.ds-message') || w;
          nodes.push({ key: w.getAttribute('data-virtual-list-item-key') || '', el: msg });
        });
        return nodes;
      }
      qsa(doc, '.ds-message').forEach(function (el, i) {
        nodes.push({ key: 'idx-' + i, el: el });
      });
      return nodes;
    },

    parseMessage: function (node) {
      var el = node.el;
      var roleAttr = el.getAttribute && (el.getAttribute('data-message-author-role') || el.getAttribute('data-author'));
      var assistantContent = firstMatch(el, [
        '.ds-assistant-message-main-content',
        '.ds-markdown.ds-assistant-message-main-content'
      ]);
      var role = 'assistant';
      var contentEl = assistantContent;
      if (roleAttr === 'user') {
        role = 'user';
        contentEl = el;
      } else if (roleAttr === 'assistant') {
        role = 'assistant';
        contentEl = assistantContent || qs(el, '.ds-markdown') || el;
      } else if (assistantContent) {
        role = 'assistant';
        contentEl = assistantContent;
      } else if (qs(el, '.ds-markdown')) {
        // A .ds-message with markdown but no assistant marker: treat as
        // assistant only if it is not the known user-row shape.
        var userRow = el.classList && (el.classList.contains('_9663006'));
        role = userRow ? 'user' : 'assistant';
        contentEl = userRow ? el : qs(el, '.ds-markdown');
      } else {
        role = 'user';
        contentEl = el;
      }
      // Exclude thinking chain from the exported/indexed main text.
      var clone = contentEl;
      if (contentEl && contentEl.querySelector && qs(contentEl, '.ds-think-content')) {
        clone = contentEl.cloneNode(true);
        qsa(clone, '.ds-think-content').forEach(function (t) { t.remove(); });
      }
      var text = MD ? MD.elementToText(clone) : String((clone && clone.textContent) || '').trim();
      var markdown = MD ? MD.elementToMarkdown(clone) : text;
      if (!text && !markdown) return null;
      return { key: node.key || hashId(role + text.slice(0, 80)), role: role, text: text, markdown: markdown };
    },

    currentTitle: function (doc) {
      var el = firstMatch(doc, [
        '.afa34042.e37a04e4.e0a1edb7',
        '[class*="chat-title"]',
        'header [class*="title"]'
      ]);
      var t = el ? cleanTitle(el.textContent) : '';
      if (t) return t;
      return cleanTitle(String(doc.title || '').replace(/\s*[-|]\s*DeepSeek.*$/i, ''));
    }
  };

  /* ---------------- Kimi ---------------- */

  var kimi = {
    id: 'kimi',
    label: 'Kimi',
    hosts: ['kimi.com', 'www.kimi.com'],
    diagnosticSelectors: {
      listAnchors: ['a[href*="/chat/"]'],
      fallbackListItems: ['[class*="history"] [class*="item"], [class*="conversation"] [class*="item"], [data-testid*="conversation"], .history-item'],
      messageNodes: ['.chat-content-item', '[class*="chat-content"] [class*="item"], [data-sender], [class*="message-list"] [class*="message"]'],
      assistantMarkers: ['.markdown', '[data-sender="assistant"], [data-role="assistant"]', '[class*="markdown"]'],
      userMarkers: ['.chat-content-item-user', '.user-content', '[data-sender="user"], [data-role="user"]'],
      thinkContent: [],
      titleElements: ['[class*="chat-title"], header [class*="title"], [class*="conversation-title"]']
    },

    conversationIdFromUrl: function (url) {
      try {
        var u = new URL(url);
        var m = u.pathname.match(/\/chat\/([A-Za-z0-9_-]+)/);
        if (m && m[1] !== 'history') return m[1];
        return '';
      } catch (e) { return ''; }
    },

    listConversations: function (doc) {
      var out = [];
      var anchors = qsa(doc, 'a[href*="/chat/"]');
      anchors.forEach(function (a) {
        var href = a.getAttribute('href') || '';
        var abs = href;
        try { abs = new URL(href, doc.location.href).href; } catch (e) { /* keep raw */ }
        var id = kimi.conversationIdFromUrl(abs);
        var title = titleFromAnchor(a);
        if (id && title) out.push({ id: id, title: title, url: abs });
      });
      if (!out.length) {
        var items = qsa(doc, '[class*="history"] [class*="item"], [class*="conversation"] [class*="item"], [data-testid*="conversation"], .history-item');
        items.forEach(function (el) {
          var titleEl = firstMatch(el, ['[class*="title"]', '[class*="name"]', 'span', 'div']);
          var title = cleanTitle(titleEl ? titleEl.textContent : el.textContent);
          if (title && title.length > 1 && title.length < 120) {
            out.push({ id: hashId(title), title: title, url: '' });
          }
        });
      }
      return dedupeConversations(out);
    },

    messageNodes: function (doc) {
      var nodes = [];
      var items = qsa(doc, '.chat-content-item');
      if (!items.length) {
        items = qsa(doc, '[class*="chat-content"] [class*="item"], [data-sender], [class*="message-list"] [class*="message"]');
      }
      items.forEach(function (el, i) {
        var key = el.getAttribute('data-message-id') || el.getAttribute('data-id') || ('idx-' + i);
        nodes.push({ key: key, el: el });
      });
      return nodes;
    },

    parseMessage: function (node) {
      var el = node.el;
      var sender = el.getAttribute && (el.getAttribute('data-sender') || el.getAttribute('data-role'));
      var isUser = sender === 'user' ||
        (el.classList && el.classList.contains('chat-content-item-user')) ||
        !!qs(el, '.user-content');
      var role = isUser ? 'user' : 'assistant';
      var contentEl = isUser
        ? (qs(el, '.user-content') || el)
        : (qs(el, '.markdown') || qs(el, '[class*="markdown"]') || el);
      var text = MD ? MD.elementToText(contentEl) : String((contentEl && contentEl.textContent) || '').trim();
      var markdown = MD ? MD.elementToMarkdown(contentEl) : text;
      if (!text && !markdown) return null;
      return { key: node.key || hashId(role + text.slice(0, 80)), role: role, text: text, markdown: markdown };
    },

    currentTitle: function (doc) {
      var el = firstMatch(doc, ['[class*="chat-title"]', 'header [class*="title"]', '[class*="conversation-title"]']);
      var t = el ? cleanTitle(el.textContent) : '';
      if (t) return t;
      return cleanTitle(String(doc.title || '').replace(/\s*[-|]\s*Kimi.*$/i, ''));
    }
  };

  var adapters = [deepseek, kimi];

  function adapterForHost(hostname) {
    for (var i = 0; i < adapters.length; i++) {
      if (adapters[i].hosts.indexOf(hostname) >= 0) return adapters[i];
    }
    return null;
  }

  function extractCurrent(adapter, doc) {
    var url = doc.location ? doc.location.href : '';
    var id = adapter.conversationIdFromUrl(url);
    var nodes = adapter.messageNodes(doc);
    var messages = [];
    nodes.forEach(function (n) {
      var parsed = adapter.parseMessage(n);
      if (parsed) messages.push(parsed);
    });
    var title = adapter.currentTitle(doc);
    if (!id && messages.length) id = hashId(title + (messages[0].text || '').slice(0, 60));
    return {
      site: adapter.id,
      siteLabel: adapter.label,
      id: id,
      key: adapter.id + ':' + id,
      title: title || '未命名对话',
      url: url,
      messages: messages
    };
  }

  function statusFor(adapter, doc) {
    var list = [];
    var messages = 0;
    var error = '';
    try {
      list = adapter.listConversations(doc);
      messages = adapter.messageNodes(doc).length;
    } catch (e) {
      error = String(e && e.message || e);
    }
    var onConversation = !!adapter.conversationIdFromUrl(doc.location ? doc.location.href : '');
    var needsUpdate = !error && list.length === 0 && messages === 0;
    return {
      site: adapter.id,
      siteLabel: adapter.label,
      listCount: list.length,
      messageCount: messages,
      onConversation: onConversation,
      needsUpdate: needsUpdate,
      error: error,
      checkedAt: Date.now()
    };
  }

  function diagnose(adapter, doc) {
    var st = statusFor(adapter, doc);
    var pathname = '';
    try {
      pathname = (doc && doc.location && doc.location.pathname) ? String(doc.location.pathname) : '';
    } catch (e) { pathname = ''; }
    var groups = (adapter && adapter.diagnosticSelectors) || {};
    var selectors = {
      listAnchors: countSelectorGroup(doc, groups.listAnchors),
      fallbackListItems: countSelectorGroup(doc, groups.fallbackListItems),
      messageNodes: countSelectorGroup(doc, groups.messageNodes),
      assistantMarkers: countSelectorGroup(doc, groups.assistantMarkers),
      userMarkers: countSelectorGroup(doc, groups.userMarkers),
      thinkContent: countSelectorGroup(doc, groups.thinkContent),
      titleElements: countSelectorGroup(doc, groups.titleElements)
    };
    return {
      site: st.site,
      siteLabel: st.siteLabel,
      pathname: pathname,
      onConversation: st.onConversation,
      listCount: st.listCount,
      messageCount: st.messageCount,
      needsUpdate: st.needsUpdate,
      error: st.error,
      checkedAt: st.checkedAt,
      selectors: selectors
    };
  }

  global.CAO_adapters = {
    all: adapters,
    adapterForHost: adapterForHost,
    extractCurrent: extractCurrent,
    statusFor: statusFor,
    diagnose: diagnose,
    _internals: { cleanTitle: cleanTitle, hashId: hashId }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
