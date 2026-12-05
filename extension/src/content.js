/*
 * Content script: runs on DeepSeek/Kimi pages.
 * Reads the rendered DOM only. Never sends messages, never clicks site
 * controls, never deletes anything. Sends extracted list/messages to the
 * background worker for local storage.
 */
(function () {
  'use strict';

  var adapters = globalThis.CAO_adapters;
  var MD = globalThis.CAO_markdown;
  if (!adapters) return;

  var adapter = adapters.adapterForHost(location.hostname);
  if (!adapter) return;

  var lastUrl = location.href;
  var lastListSignature = '';
  var lastIndexSignature = '';
  var debounceTimer = null;

  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) { /* extension reloaded; ignore */ }
  }

  function register() {
    send({
      type: 'CAO_REGISTER_TAB',
      site: adapter.id,
      siteLabel: adapter.label,
      url: location.href
    });
  }

  function sync() {
    register();
    var status = adapters.statusFor(adapter, document);
    send({ type: 'CAO_STATUS', status: status });

    var list = adapter.listConversations(document);
    var listSig = list.map(function (c) { return c.id + '|' + c.title; }).join(';');
    if (listSig !== lastListSignature) {
      lastListSignature = listSig;
      send({ type: 'CAO_IMPORT_LIST', site: adapter.id, siteLabel: adapter.label, conversations: list });
    }

    if (status.onConversation) {
      var conv = adapters.extractCurrent(adapter, document);
      if (conv.id && conv.messages.length) {
        var sig = conv.key + ':' + conv.messages.map(function (m) { return m.key + ':' + m.text.length; }).join(',');
        if (sig !== lastIndexSignature) {
          lastIndexSignature = sig;
          send({
            type: 'CAO_INDEX_MESSAGES',
            conversation: {
              site: conv.site,
              siteLabel: conv.siteLabel,
              id: conv.id,
              title: conv.title,
              url: conv.url
            },
            messages: conv.messages
          });
        }
      }
    }
  }

  function scheduleSync() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(sync, 700);
  }

  var observer = new MutationObserver(function () {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      lastIndexSignature = '';
    }
    scheduleSync();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // SPA navigations that do not mutate much still need a re-check.
  setInterval(function () {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      lastIndexSignature = '';
      scheduleSync();
    }
  }, 1500);

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return;
    if (msg.type === 'CAO_DIAGNOSE') {
      sendResponse({
        ok: true,
        diagnosis: adapters.diagnose(adapter, document)
      });
      return;
    }
    if (msg.type !== 'CAO_EXTRACT_CURRENT') return;
    var status = adapters.statusFor(adapter, document);
    var conv = adapters.extractCurrent(adapter, document);
    if (!conv.messages.length) {
      sendResponse({
        ok: false,
        error: status.needsUpdate
          ? '适配器未识别到当前页面结构，可能需要更新适配器。'
          : '当前页面未检测到对话内容，请确认已打开一条对话。',
        status: status
      });
      return;
    }
    var markdown = MD.conversationToMarkdown({
      title: conv.title,
      siteLabel: conv.siteLabel,
      url: conv.url,
      messages: conv.messages
    });
    sendResponse({
      ok: true,
      title: conv.title,
      filename: MD.safeFilename(conv.title),
      markdown: markdown,
      messageCount: conv.messages.length,
      status: status
    });
  });

  sync();
})();
