/*
 * Side panel UI (Chinese). Talks to the background worker for all data.
 * Downloads are created here (extension page) from Markdown strings
 * returned by the background worker or the content script.
 */
(function () {
  'use strict';

  var MD = globalThis.CAO_markdown;
  var state = { folders: [], assignments: {}, pins: {}, statuses: {}, proIntent: null, conversations: [] };
  var activeFolder = '__all__';
  var titleQuery = '';

  function $(id) { return document.getElementById(id); }

  function toast(text) {
    $('toast').textContent = text || '';
    if (text) setTimeout(function () { $('toast').textContent = ''; }, 4000);
  }

  function send(msg) {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage(msg, function (resp) {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: false, error: '无响应' });
        }
      });
    });
  }

  function downloadMarkdown(filename, markdown) {
    var blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    chrome.downloads.download({ url: url, filename: filename, saveAs: false }, function () {
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    });
  }

  function fallbackCopyText(text) {
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) resolve();
        else reject(new Error('copy failed'));
      } catch (e) {
        reject(e);
      }
    });
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(function () {
        return fallbackCopyText(text);
      });
    }
    return fallbackCopyText(text);
  }

  function formatDiagnosisReport(d) {
    var sel = d.selectors || {};
    var timeStr = new Date(d.checkedAt || Date.now()).toISOString();
    var adapterStatus = d.error
      ? '异常（' + d.error + '）'
      : (d.needsUpdate ? '可能需要更新' : '正常');
    var lines = [
      '中文 AI 对话整理 - 适配器诊断报告',
      '时间：' + timeStr,
      '站点：' + (d.siteLabel ? d.siteLabel + ' (' + d.site + ')' : (d.site || '未知')),
      '页面路径：' + (d.pathname || '（无）'),
      '适配器状态：' + adapterStatus + '（needsUpdate=' + (!!d.needsUpdate) + '，在对话页=' + (d.onConversation ? '是' : '否') + '，列表=' + (d.listCount || 0) + '，消息=' + (d.messageCount || 0) + '）',
      '选择器命中数：',
      '- 对话列表锚点 (listAnchors): ' + (sel.listAnchors || 0),
      '- 回退列表项 (fallbackListItems): ' + (sel.fallbackListItems || 0),
      '- 消息节点 (messageNodes): ' + (sel.messageNodes || 0),
      '- assistant 标记 (assistantMarkers): ' + (sel.assistantMarkers || 0),
      '- user 标记 (userMarkers): ' + (sel.userMarkers || 0),
      '- DeepSeek think 内容 (thinkContent): ' + (sel.thinkContent || 0),
      '- 当前标题元素 (titleElements): ' + (sel.titleElements || 0)
    ];
    return lines.join('\n');
  }

  function formatProIntentReport(intent) {
    var timeStr = new Date(intent.updatedAt || intent.createdAt || Date.now()).toISOString();
    return [
      '中文 AI 对话整理 - Pro 付费意向',
      '方案：' + intent.priceLabel + '（' + intent.planName + '）',
      '时间：' + timeStr,
      '说明：我愿意在 Pro 上线时按此方案付费。当前版本尚未收费，本报告由我主动复制发送，不含对话标题或正文。'
    ].join('\n');
  }

  function renderProIntent() {
    var intent = state.proIntent || null;
    var annualBtn = $('proAnnualBtn');
    var lifetimeBtn = $('proLifetimeBtn');
    var copyBtn = $('copyProIntentBtn');
    var clearBtn = $('clearProIntentBtn');
    if (!annualBtn || !lifetimeBtn || !copyBtn || !clearBtn) return;
    annualBtn.classList.toggle('selected', !!intent && intent.plan === 'annual39');
    lifetimeBtn.classList.toggle('selected', !!intent && intent.plan === 'lifetime99');
    copyBtn.disabled = !intent;
    clearBtn.disabled = !intent;
    $('proIntentStatus').textContent = intent
      ? '已记录付费意向：' + intent.priceLabel + '。可复制后发给开发者。'
      : '尚未记录付费意向。';
  }

  function renderStatus() {
    var box = $('statusList');
    var sites = [
      { id: 'deepseek', label: 'DeepSeek' },
      { id: 'kimi', label: 'Kimi' }
    ];
    box.innerHTML = '';
    sites.forEach(function (s) {
      var st = state.statuses[s.id];
      var div = document.createElement('div');
      if (!st) {
        div.textContent = s.label + '：尚未检测（打开站点页面后自动检测）';
      } else if (st.error) {
        div.innerHTML = s.label + '：<span class="status-warn">适配器异常</span>（' + escapeHtml(st.error) + '）';
      } else if (st.needsUpdate) {
        div.innerHTML = s.label + '：<span class="status-warn">未识别到页面结构，适配器可能需要更新</span>';
      } else {
        div.textContent = s.label + '：正常（列表 ' + st.listCount + ' 条，当前页消息 ' + st.messageCount + ' 条）';
      }
      box.appendChild(div);
    });
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function renderFolders() {
    var box = $('folderChips');
    box.innerHTML = '';
    var all = [{ id: '__all__', name: '全部' }, { id: '__pinned__', name: '置顶' }, { id: '__unfiled__', name: '未分类' }]
      .concat(state.folders);
    all.forEach(function (f) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip' + (activeFolder === f.id ? ' active' : '');
      chip.textContent = f.name;
      chip.addEventListener('click', function () {
        activeFolder = f.id;
        renderFolders();
        renderConversations();
      });
      box.appendChild(chip);
    });
  }

  function visibleConversations() {
    var q = titleQuery.trim().toLowerCase();
    return state.conversations.filter(function (c) {
      if (q && c.title.toLowerCase().indexOf(q) < 0) return false;
      if (activeFolder === '__pinned__') return !!state.pins[c.key];
      if (activeFolder === '__unfiled__') return !state.assignments[c.key];
      if (activeFolder !== '__all__') return state.assignments[c.key] === activeFolder;
      return true;
    }).sort(function (a, b) {
      var pa = state.pins[a.key] ? 0 : 1;
      var pb = state.pins[b.key] ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return b.updatedAt - a.updatedAt;
    });
  }

  function renderConversations() {
    var box = $('convList');
    box.innerHTML = '';
    var list = visibleConversations();
    if (!list.length) {
      box.innerHTML = '<p class="empty">暂无对话。打开 DeepSeek 或 Kimi 页面后，侧边栏对话会自动导入到这里。</p>';
      return;
    }
    list.forEach(function (c) {
      var div = document.createElement('div');
      div.className = 'conv';

      var title = document.createElement('div');
      title.className = 'title';
      var check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'batch-check';
      check.value = c.key;
      check.disabled = !c.indexed;
      title.appendChild(check);
      title.appendChild(document.createTextNode(' ' + c.title));
      div.appendChild(title);

      var meta = document.createElement('div');
      meta.className = 'meta';
      meta.innerHTML = '<span class="badge">' + escapeHtml(c.siteLabel) + '</span> ' +
        (c.indexed
          ? '<span class="badge indexed">已索引 ' + c.messageCount + ' 条</span>'
          : '<span class="badge">未索引</span>');
      div.appendChild(meta);

      var controls = document.createElement('div');
      controls.className = 'controls';

      var pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.textContent = state.pins[c.key] ? '取消置顶' : '置顶';
      pinBtn.addEventListener('click', function () {
        send({ type: 'CAO_SET_PIN', key: c.key, pinned: !state.pins[c.key] }).then(refresh);
      });
      controls.appendChild(pinBtn);

      var select = document.createElement('select');
      var none = document.createElement('option');
      none.value = '';
      none.textContent = '未分类';
      select.appendChild(none);
      state.folders.forEach(function (f) {
        var opt = document.createElement('option');
        opt.value = f.id;
        opt.textContent = f.name;
        select.appendChild(opt);
      });
      select.value = state.assignments[c.key] || '';
      select.addEventListener('change', function () {
        send({ type: 'CAO_SET_FOLDER', key: c.key, folderId: select.value }).then(refresh);
      });
      controls.appendChild(select);

      if (c.url) {
        var openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.textContent = '打开';
        openBtn.addEventListener('click', function () {
          chrome.tabs.create({ url: c.url });
        });
        controls.appendChild(openBtn);
      }

      var exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.textContent = '导出';
      exportBtn.disabled = !c.indexed;
      exportBtn.addEventListener('click', function () {
        send({ type: 'CAO_EXPORT_BATCH', keys: [c.key] }).then(function (resp) {
          if (resp.ok && resp.docs.length) {
            var doc = resp.docs[0];
            downloadMarkdown(MD.safeFilename(doc.title), MD.conversationToMarkdown(doc));
            toast('已导出：' + doc.title);
          } else {
            toast('该对话尚未索引，请先打开它一次。');
          }
        });
      });
      controls.appendChild(exportBtn);

      div.appendChild(controls);
      box.appendChild(div);
    });
  }

  function renderFullResults(results) {
    var box = $('fullResults');
    box.innerHTML = '';
    if (!results.length) {
      box.innerHTML = '<p class="empty">没有找到匹配的已索引内容。</p>';
      return;
    }
    results.forEach(function (r) {
      var div = document.createElement('div');
      div.className = 'result';
      div.innerHTML = '<div><strong>' + escapeHtml(r.title) + '</strong> <span class="badge">' +
        escapeHtml(r.siteLabel) + '</span></div><div class="snippet">' + escapeHtml(r.snippet) + '</div>';
      div.addEventListener('click', function () {
        if (r.url) chrome.tabs.create({ url: r.url });
      });
      box.appendChild(div);
    });
  }

  function refresh() {
    return send({ type: 'CAO_GET_STATE' }).then(function (resp) {
      if (resp.ok) {
        state = resp;
        renderStatus();
        renderProIntent();
        renderFolders();
        renderConversations();
      } else {
        toast('读取数据失败：' + (resp.error || '未知错误'));
      }
    });
  }

  $('titleSearch').addEventListener('input', function (e) {
    titleQuery = e.target.value;
    renderConversations();
  });

  $('fullSearchBtn').addEventListener('click', function () {
    var q = $('fullSearch').value;
    send({ type: 'CAO_SEARCH_FULLTEXT', query: q }).then(function (resp) {
      if (resp.ok) renderFullResults(resp.results);
      else toast('搜索失败：' + (resp.error || '未知错误'));
    });
  });

  $('createFolderBtn').addEventListener('click', function () {
    var name = $('newFolderName').value;
    send({ type: 'CAO_CREATE_FOLDER', name: name }).then(function (resp) {
      if (resp.ok) {
        $('newFolderName').value = '';
        toast('已创建文件夹：' + resp.folder.name);
        refresh();
      } else {
        toast(resp.error || '创建失败');
      }
    });
  });

  $('exportCurrentBtn').addEventListener('click', function () {
    send({ type: 'CAO_EXPORT_CURRENT' }).then(function (resp) {
      if (resp.ok) {
        downloadMarkdown(resp.filename || MD.safeFilename(resp.title), resp.markdown);
        toast('已导出当前对话（' + resp.messageCount + ' 条消息）。长对话若未完全加载，可滚动加载后再次导出。');
      } else {
        toast(resp.error || '导出失败');
      }
    });
  });

  $('exportBatchBtn').addEventListener('click', function () {
    var keys = Array.prototype.slice.call(document.querySelectorAll('.batch-check:checked'))
      .map(function (el) { return el.value; });
    if (!keys.length) {
      toast('请先勾选已索引的对话。');
      return;
    }
    send({ type: 'CAO_EXPORT_BATCH', keys: keys }).then(function (resp) {
      if (resp.ok && resp.docs.length) {
        resp.docs.forEach(function (doc) {
          downloadMarkdown(MD.safeFilename(doc.title), MD.conversationToMarkdown(doc));
        });
        toast('已批量导出 ' + resp.docs.length + ' 条对话。');
      } else {
        toast('没有可导出的已索引对话。');
      }
    });
  });

  $('refreshBtn').addEventListener('click', refresh);

  function setProIntent(plan) {
    send({ type: 'CAO_SET_PRO_INTENT', plan: plan }).then(function (resp) {
      if (resp.ok) {
        toast('已记录付费意向：' + resp.proIntent.priceLabel + '。当前不会收费。');
        refresh();
      } else {
        toast(resp.error || '记录付费意向失败');
      }
    });
  }

  $('proAnnualBtn').addEventListener('click', function () { setProIntent('annual39'); });
  $('proLifetimeBtn').addEventListener('click', function () { setProIntent('lifetime99'); });

  $('copyProIntentBtn').addEventListener('click', function () {
    if (!state.proIntent) {
      toast('请先选择一个 Pro 方案。');
      return;
    }
    copyText(formatProIntentReport(state.proIntent)).then(function () {
      toast('已复制付费意向，可粘贴发给开发者。');
    }, function () {
      toast('复制付费意向失败，请重试。');
    });
  });

  $('clearProIntentBtn').addEventListener('click', function () {
    send({ type: 'CAO_CLEAR_PRO_INTENT' }).then(function (resp) {
      if (resp.ok) {
        toast('已撤销付费意向。');
        refresh();
      } else {
        toast(resp.error || '撤销失败');
      }
    });
  });

  $('copyDiagnoseBtn').addEventListener('click', function () {
    send({ type: 'CAO_DIAGNOSE' }).then(function (resp) {
      if (!resp.ok || !resp.diagnosis) {
        toast(resp.error || '获取诊断信息失败，请确认已打开 DeepSeek 或 Kimi 页面。');
        return;
      }
      var report = formatDiagnosisReport(resp.diagnosis);
      copyText(report).then(function () {
        toast('已复制诊断信息（' + (resp.diagnosis.siteLabel || resp.diagnosis.site) + '）。');
      }, function () {
        toast('复制诊断信息失败，请重试。');
      });
    });
  });

  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function () { refresh(); });
  }

  refresh();
})();
