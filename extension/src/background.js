/*
 * Background service worker.
 * Owns all local persistence:
 * - IndexedDB (extension origin): conversation metadata + indexed messages.
 * - chrome.storage.local: folders, pins, folder assignments, adapter status.
 * - chrome.storage.session: live tab registry (which tab runs which adapter).
 * No network requests are made anywhere in this extension.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'cao-db';
  var DB_VERSION = 1;
  var STORE = 'conversations';
  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }

  function tx(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode);
        var store = t.objectStore(STORE);
        var out;
        try { out = fn(store); } catch (e) { reject(e); return; }
        t.oncomplete = function () { resolve(out); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error); };
      });
    });
  }

  function getRecord(key) {
    return tx('readonly', function (store) {
      return new Promise(function (resolve, reject) {
        var r = store.get(key);
        r.onsuccess = function () { resolve(r.result || null); };
        r.onerror = function () { reject(r.error); };
      });
    }).then(function (p) { return p; });
  }

  function putRecord(record) {
    return tx('readwrite', function (store) { store.put(record); });
  }

  function allRecords() {
    return tx('readonly', function (store) {
      return new Promise(function (resolve, reject) {
        var r = store.getAll();
        r.onsuccess = function () { resolve(r.result || []); };
        r.onerror = function () { reject(r.error); };
      });
    }).then(function (p) { return p; });
  }

  function storageGet(area, keys) {
    return new Promise(function (resolve) {
      chrome.storage[area].get(keys, function (res) { resolve(res || {}); });
    });
  }

  function storageSet(area, obj) {
    return new Promise(function (resolve) {
      chrome.storage[area].set(obj, function () { resolve(); });
    });
  }

  function convKey(site, id) { return site + ':' + id; }

  function mergeMessages(existing, incoming) {
    var byKey = {};
    var order = [];
    (existing || []).forEach(function (m) {
      if (!m || !m.key) return;
      byKey[m.key] = m;
      order.push(m.key);
    });
    (incoming || []).forEach(function (m) {
      if (!m || !m.key) return;
      if (!byKey[m.key]) order.push(m.key);
      byKey[m.key] = m;
    });
    return order.map(function (k) { return byKey[k]; });
  }

  function publicRecord(r) {
    return {
      key: r.key,
      site: r.site,
      siteLabel: r.siteLabel,
      id: r.id,
      title: r.title,
      url: r.url,
      indexed: !!(r.messages && r.messages.length),
      messageCount: r.messages ? r.messages.length : 0,
      updatedAt: r.updatedAt || 0
    };
  }

  function handleImportList(msg) {
    var site = msg.site;
    var siteLabel = msg.siteLabel || site;
    var items = msg.conversations || [];
    var chain = Promise.resolve();
    items.forEach(function (c) {
      chain = chain.then(function () {
        var key = convKey(site, c.id);
        return getRecord(key).then(function (existing) {
          var rec = existing || { key: key, site: site, siteLabel: siteLabel, id: c.id, messages: [] };
          rec.title = c.title || rec.title;
          rec.url = c.url || rec.url;
          rec.updatedAt = Date.now();
          return putRecord(rec);
        });
      });
    });
    return chain.then(function () { return { ok: true, count: items.length }; });
  }

  function handleIndexMessages(msg) {
    var conv = msg.conversation || {};
    if (!conv.site || !conv.id) return Promise.resolve({ ok: false, error: 'missing conversation identity' });
    var key = convKey(conv.site, conv.id);
    return getRecord(key).then(function (existing) {
      var rec = existing || { key: key, site: conv.site, siteLabel: conv.siteLabel, id: conv.id, messages: [] };
      rec.title = conv.title || rec.title || '未命名对话';
      rec.url = conv.url || rec.url;
      rec.messages = mergeMessages(rec.messages, msg.messages || []);
      rec.updatedAt = Date.now();
      return putRecord(rec).then(function () {
        return { ok: true, key: key, messageCount: rec.messages.length };
      });
    });
  }

  function handleSearchFulltext(msg) {
    var q = String(msg.query || '').trim().toLowerCase();
    if (!q) return Promise.resolve({ ok: true, results: [] });
    return allRecords().then(function (records) {
      var results = [];
      records.forEach(function (r) {
        (r.messages || []).forEach(function (m) {
          var text = String(m.text || '');
          var idx = text.toLowerCase().indexOf(q);
          if (idx >= 0) {
            var start = Math.max(0, idx - 40);
            results.push({
              key: r.key,
              site: r.site,
              siteLabel: r.siteLabel,
              title: r.title,
              url: r.url,
              role: m.role,
              snippet: (start > 0 ? '…' : '') + text.slice(start, idx + q.length + 60).replace(/\s+/g, ' ') + '…'
            });
          }
        });
      });
      return { ok: true, results: results.slice(0, 100) };
    });
  }

  var PRO_PLANS = {
    annual39: { id: 'annual39', priceLabel: '¥39/年', name: '年付' },
    lifetime99: { id: 'lifetime99', priceLabel: '¥99 早鸟买断', name: '早鸟买断' }
  };

  function getUiState() {
    return Promise.all([
      storageGet('local', ['folders', 'assignments', 'pins', 'statuses', 'proIntent']),
      allRecords()
    ]).then(function (parts) {
      var s = parts[0];
      var records = parts[1].map(publicRecord).sort(function (a, b) { return b.updatedAt - a.updatedAt; });
      return {
        ok: true,
        folders: s.folders || [],
        assignments: s.assignments || {},
        pins: s.pins || {},
        statuses: s.statuses || {},
        proIntent: s.proIntent || null,
        conversations: records
      };
    });
  }

  function handleSetProIntent(msg) {
    var plan = PRO_PLANS[msg.plan];
    if (!plan) return Promise.resolve({ ok: false, error: '未知的 Pro 方案' });
    var now = Date.now();
    return storageGet('local', ['proIntent']).then(function (s) {
      var existing = s.proIntent || {};
      var intent = {
        plan: plan.id,
        planName: plan.name,
        priceLabel: plan.priceLabel,
        createdAt: existing.createdAt || now,
        updatedAt: now,
        source: 'sidepanel'
      };
      return storageSet('local', { proIntent: intent }).then(function () {
        return { ok: true, proIntent: intent };
      });
    });
  }

  function handleClearProIntent() {
    return storageSet('local', { proIntent: null }).then(function () {
      return { ok: true, proIntent: null };
    });
  }

  function setFolderAssignment(key, folderId) {
    return storageGet('local', ['assignments']).then(function (s) {
      var assignments = s.assignments || {};
      if (folderId) assignments[key] = folderId;
      else delete assignments[key];
      return storageSet('local', { assignments: assignments });
    }).then(function () { return { ok: true }; });
  }

  function handleCreateFolder(msg) {
    var name = String(msg.name || '').trim().slice(0, 40);
    if (!name) return Promise.resolve({ ok: false, error: '文件夹名称不能为空' });
    return storageGet('local', ['folders']).then(function (s) {
      var folders = s.folders || [];
      var id = 'f' + Date.now().toString(36);
      folders.push({ id: id, name: name });
      return storageSet('local', { folders: folders }).then(function () {
        return { ok: true, folder: { id: id, name: name } };
      });
    });
  }

  function handleDeleteFolder(msg) {
    return storageGet('local', ['folders', 'assignments']).then(function (s) {
      var folders = (s.folders || []).filter(function (f) { return f.id !== msg.folderId; });
      var assignments = s.assignments || {};
      Object.keys(assignments).forEach(function (k) {
        if (assignments[k] === msg.folderId) delete assignments[k];
      });
      return storageSet('local', { folders: folders, assignments: assignments });
    }).then(function () { return { ok: true }; });
  }

  function handleSetPin(msg) {
    return storageGet('local', ['pins']).then(function (s) {
      var pins = s.pins || {};
      if (msg.pinned) pins[msg.key] = true;
      else delete pins[msg.key];
      return storageSet('local', { pins: pins });
    }).then(function () { return { ok: true }; });
  }

  function handleExportBatch(msg) {
    var keys = msg.keys || [];
    return allRecords().then(function (records) {
      var byKey = {};
      records.forEach(function (r) { byKey[r.key] = r; });
      var docs = [];
      keys.forEach(function (k) {
        var r = byKey[k];
        if (r && r.messages && r.messages.length) {
          docs.push({
            key: r.key,
            title: r.title,
            siteLabel: r.siteLabel,
            url: r.url,
            messages: r.messages
          });
        }
      });
      return { ok: true, docs: docs };
    });
  }

  function registerTab(tabId, info) {
    if (tabId == null) return Promise.resolve({ ok: false });
    return storageGet('session', ['tabs']).then(function (s) {
      var tabs = s.tabs || {};
      tabs[String(tabId)] = {
        site: info.site,
        siteLabel: info.siteLabel,
        url: info.url,
        updatedAt: Date.now()
      };
      return storageSet('session', { tabs: tabs });
    }).then(function () { return { ok: true }; });
  }

  function handleStatus(msg) {
    return storageGet('local', ['statuses']).then(function (s) {
      var statuses = s.statuses || {};
      if (msg.status && msg.status.site) statuses[msg.status.site] = msg.status;
      return storageSet('local', { statuses: statuses });
    }).then(function () { return { ok: true }; });
  }

  function relayExtractCurrent() {
    return storageGet('session', ['tabs']).then(function (s) {
      var tabs = s.tabs || {};
      var entries = Object.keys(tabs).map(function (id) {
        return { tabId: parseInt(id, 10), info: tabs[id] };
      }).sort(function (a, b) { return b.info.updatedAt - a.info.updatedAt; });
      if (!entries.length) {
        return { ok: false, error: '未检测到已打开的 DeepSeek/Kimi 页面，请先打开对话页面再导出。' };
      }
      var target = entries[0];
      return new Promise(function (resolve) {
        chrome.tabs.sendMessage(target.tabId, { type: 'CAO_EXTRACT_CURRENT' }, function (resp) {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: '页面未响应，请刷新对话页面后重试。' });
          } else {
            resolve(resp || { ok: false, error: '页面未返回内容。' });
          }
        });
      });
    });
  }

  function getActiveTab() {
    return new Promise(function (resolve) {
      if (!chrome.tabs || typeof chrome.tabs.query !== 'function') {
        resolve(null);
        return;
      }
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          if (chrome.runtime.lastError || !tabs || !tabs.length || tabs[0].id == null) {
            resolve(null);
          } else {
            resolve(tabs[0]);
          }
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function isSupportedSiteUrl(url) {
    return /^https:\/\/(chat\.deepseek\.com|(www\.)?kimi\.com)(\/|$)/i.test(String(url || ''));
  }

  function relayDiagnose() {
    return Promise.all([
      storageGet('session', ['tabs']),
      getActiveTab()
    ]).then(function (parts) {
      var tabs = parts[0].tabs || {};
      var activeTab = parts[1];
      var entries = Object.keys(tabs).map(function (id) {
        return { tabId: parseInt(id, 10), info: tabs[id] };
      }).sort(function (a, b) { return b.info.updatedAt - a.info.updatedAt; });

      var candidates = [];
      if (activeTab && activeTab.id != null && (tabs[String(activeTab.id)] || isSupportedSiteUrl(activeTab.url))) {
        candidates.push(activeTab.id);
      }
      entries.forEach(function (entry) {
        if (candidates.indexOf(entry.tabId) < 0) candidates.push(entry.tabId);
      });

      if (!candidates.length) {
        return { ok: false, error: '未检测到已打开的 DeepSeek/Kimi 页面，请先打开页面后再获取诊断信息。' };
      }

      function tryAt(idx) {
        if (idx >= candidates.length) {
          return Promise.resolve({ ok: false, error: '页面未响应，请刷新 DeepSeek/Kimi 页面后重试。' });
        }
        return new Promise(function (resolve) {
          chrome.tabs.sendMessage(candidates[idx], { type: 'CAO_DIAGNOSE' }, function (resp) {
            if (chrome.runtime.lastError || !resp) {
              resolve(null);
            } else {
              resolve(resp);
            }
          });
        }).then(function (resp) {
          if (resp) return resp;
          return tryAt(idx + 1);
        });
      }

      return tryAt(0);
    });
  }

  function handleMessage(msg, sender) {
    if (!msg || !msg.type) return Promise.resolve({ ok: false, error: 'bad message' });
    switch (msg.type) {
      case 'CAO_REGISTER_TAB':
        return registerTab(sender && sender.tab && sender.tab.id, msg);
      case 'CAO_IMPORT_LIST':
        return handleImportList(msg);
      case 'CAO_INDEX_MESSAGES':
        return handleIndexMessages(msg);
      case 'CAO_STATUS':
        return handleStatus(msg);
      case 'CAO_GET_STATE':
        return getUiState();
      case 'CAO_CREATE_FOLDER':
        return handleCreateFolder(msg);
      case 'CAO_DELETE_FOLDER':
        return handleDeleteFolder(msg);
      case 'CAO_SET_FOLDER':
        return setFolderAssignment(msg.key, msg.folderId);
      case 'CAO_SET_PIN':
        return handleSetPin(msg);
      case 'CAO_SEARCH_FULLTEXT':
        return handleSearchFulltext(msg);
      case 'CAO_EXPORT_BATCH':
        return handleExportBatch(msg);
      case 'CAO_EXPORT_CURRENT':
        return relayExtractCurrent();
      case 'CAO_DIAGNOSE':
        return relayDiagnose();
      case 'CAO_SET_PRO_INTENT':
        return handleSetProIntent(msg);
      case 'CAO_CLEAR_PRO_INTENT':
        return handleClearProIntent();
      default:
        return Promise.resolve({ ok: false, error: 'unknown message type' });
    }
  }

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      handleMessage(msg, sender).then(sendResponse, function (err) {
        sendResponse({ ok: false, error: String(err && err.message || err) });
      });
      return true;
    });

    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(function () { /* older browsers */ });
    }
  }

  // Exposed for Node tests only; harmless in the browser.
  global.__CAO_BACKGROUND__ = {
    handleMessage: handleMessage,
    mergeMessages: mergeMessages,
    _openDb: openDb
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
