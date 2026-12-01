// ==UserScript==
// @name         ChatGPT 自动继续（仅对话长度上限自动停止版）
// @namespace    local.chatgpt.autocontinue
// @version      5.2.0
// @description  等待回复结束后发送“继续”；仅当真实红色对话长度上限提示出现时自动停止。其他不确定状态只等待。
// @match        https://chatgpt.com/c/*
// @run-at       document-idle
// @noframes
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @license      MIT
// ==/UserScript==

(() => {
  'use strict';
  if (document.getElementById('local-autocontinue-v52') ||
      document.getElementById('local-autocontinue-v51')) return;

  // ---------- 可调参数 ----------
  const MESSAGE = '继续';
  const CHECK_MS = 1000;
  const IDLE_GRACE_MS = 3000;
  const MIN_SEND_GAP_MS = 5000;
  const BUTTON_SETTLE_MS = 250;

  const EDITOR_SEL =
    'div[contenteditable="true"].ProseMirror,' +
    'div[contenteditable="true"][role="textbox"]';

  // 只匹配已在真实报错 HTML 中确认的红框及文字。
  // 其他错误、超时、回复缺失均不触发自动停止。
  const LIMIT_SEL = 'aside[role="alert"].text-danger';
  const LIMIT_TEXT = '你已达到此对话的长度上限';

  let path = location.pathname;
  let enabled = false;
  let preparing = null;
  let pending = null;
  let idleKey = '';
  let idleSince = 0;
  let lastSend = 0;
  let sendCount = 0;
  let inserting = false;
  const limitedPaths = new Map();

  const log = (...args) => console.log('[自动继续 v5.2]', ...args);
  const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
  function visible(el) {
    return !!(el && el.isConnected && el.getClientRects().length &&
      !el.closest('[hidden],[aria-hidden="true"]') &&
      getComputedStyle(el).visibility !== 'hidden');
  }

  // ---------- 右下角面板 ----------
  const pill = document.createElement('div');
  pill.id = 'local-autocontinue-v52';
  pill.style.cssText =
    'position:fixed;right:14px;bottom:14px;z-index:2147483000;' +
    'display:flex;align-items:center;gap:10px;max-width:440px;' +
    'background:rgba(24,24,26,.94);color:#fff;padding:8px 12px;' +
    'border-radius:16px;box-shadow:0 4px 16px rgba(0,0,0,.35);' +
    'font:500 12.5px/1.4 system-ui,sans-serif;';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.style.cssText =
    'flex:none;border:0;border-radius:999px;padding:8px 16px;' +
    'font:600 13px/1 system-ui,sans-serif;color:#fff;cursor:pointer;';
  const stat = document.createElement('span');
  stat.style.cssText = 'flex:1;min-width:0;overflow-wrap:anywhere;';
  pill.append(btn, stat);

  function status(text) {
    const locked = limitedPaths.has(path);
    const label = locked ? '已达上限' : enabled ? '⏸ 暂停' : '▶ 继续';
    const bg = locked ? '#d93025' : enabled ? '#10a37f' : '#555';
    if (btn.textContent !== label) btn.textContent = label;
    if (btn.disabled !== locked) btn.disabled = locked;
    if (btn.style.backgroundColor !== bg) btn.style.backgroundColor = bg;
    if (stat.textContent !== text) stat.textContent = text;
  }

  function resetIdle() {
    idleKey = '';
    idleSince = 0;
  }

  // 仅手动暂停、切换会话、明确长度上限会关闭 enabled。
  function syncPath() {
    if (location.pathname === path) return;
    path = location.pathname;
    enabled = false;
    preparing = null;
    pending = null;
    lastSend = 0;
    sendCount = 0;
    resetIdle();
    const reason = limitedPaths.get(path);
    status(reason ? '⛔ ' + reason : '⏸ 已切换会话，请手动启动');
  }

  // ---------- 唯一自动停止条件：红框 + 指定文字 ----------
  function currentTranscript() {
    const t = document.querySelector('[data-rail-chat-transcript]');
    if (!t) return null;
    const conversationId = t.getAttribute('data-chatgpt-conversation-selection-target');
    const urlId = path.match(/^\/c\/([^/]+)/)?.[1];
    // 切换会话时，旧会话 DOM 可能暂时尚未卸载。
    if (conversationId && urlId && conversationId !== urlId) return null;
    return t;
  }

  function limitHit() {
    for (const el of document.querySelectorAll(LIMIT_SEL)) {
      if (!visible(el)) continue;
      if (el.closest('[data-user-message-bubble],[data-chatgpt-assistant-response]')) continue;
      const owner = el.closest('[data-rail-chat-transcript]');
      if (owner && owner !== currentTranscript()) continue;
      const text = clean(el.textContent);
      if (text.includes(LIMIT_TEXT)) return text.slice(0, 240);
    }
    return '';
  }

  function checkLimit() {
    const previous = limitedPaths.get(path);
    if (previous) return true;
    const reason = limitHit();
    if (!reason) return false;
    limitedPaths.set(path, reason);
    enabled = false;
    preparing = null;
    pending = null;
    resetIdle();
    status('⛔ ' + reason);
    log('停止：', reason);
    try {
      if (typeof GM_notification === 'function') {
        GM_notification({
          title: 'ChatGPT 自动继续已停止：对话达到长度上限',
          text: reason,
          timeout: 8000
        });
      }
    } catch (_) {}
    return true;
  }

  // ---------- 输入区、发送按钮和停止按钮 ----------
  function getRoot() {
    const form = [...document.querySelectorAll('form[data-chatgpt-composer]')].find(visible);
    if (form) return form;
    const ed = [...document.querySelectorAll(EDITOR_SEL)].find(visible);
    return ed?.closest('[data-composer-body]') || ed?.closest('form') || null;
  }

  function getEditor(root = getRoot()) {
    return root ? [...root.querySelectorAll(EDITOR_SEL)].find(visible) || null : null;
  }

  function getStop(root = getRoot()) {
    if (!root) return null;
    return [...root.querySelectorAll('button')].find(b => {
      const label = clean(b.getAttribute('aria-label'));
      const tid = b.getAttribute('data-testid');
      return visible(b) && (
        tid === 'stop-button' || tid === 'composer-stop-button' ||
        /^(stop|stop generating|stop response|cancel response|停止|停止生成|停止回复|停止回答|中断生成|中止生成|终止生成|停止响应|停止思考)$/i.test(label)
      );
    }) || null;
  }

  function getSend(root = getRoot()) {
    if (!root) return null;
    return [...root.querySelectorAll('button')].find(b => {
      const label = clean(b.getAttribute('aria-label'));
      const tid = b.getAttribute('data-testid');
      return visible(b) && !b.matches(':disabled') &&
        b.getAttribute('aria-disabled') !== 'true' && (
          tid === 'send-button' || tid === 'composer-send-button' ||
          /^(send|send message|send prompt|发送|发送消息|发送信息|提交)$/i.test(label)
        );
    }) || null;
  }

  function hasAttachments(root) {
    if (!root) return false;
    return [...root.querySelectorAll('[data-composer-attachments]')].some(
      el => !el.hasAttribute('hidden') && el.children.length > 0
    ) || [...root.querySelectorAll('input[type="file"]')].some(el => !!el.files?.length);
  }

  // ---------- 回复结束判断（仅决定是否等待，不会停机） ----------
  function latestTurn() {
    const transcript = currentTranscript();
    if (!transcript) return null;
    const turns = transcript.querySelectorAll('[data-turn-key]');
    const el = turns[turns.length - 1];
    if (!el) return null;
    const user = el.querySelector('[data-user-message-bubble]');
    return {
      key: el.getAttribute('data-turn-key') || '',
      userText: clean(user?.textContent),
      state: el.querySelector('[data-talvt-turn-state]')?.getAttribute('data-talvt-turn-state') || '',
      hasAssistant: !!el.querySelector('[data-chatgpt-assistant-response]')
    };
  }

  function replyReady(turn) {
    // 不验证助手回复 ID、正文内容或回复时长。
    // 暂时没有助手回复容器时，保持等待，而不是停止脚本。
    return !!(turn?.key && turn.state === 'complete' && turn.hasAssistant);
  }

  // ---------- 准备发送 ----------
  function trySend(turn) {
    if (!enabled || preparing || pending || checkLimit() || !replyReady(turn) || getStop()) return;
    const root = getRoot();
    const ed = getEditor(root);
    if (!ed) {
      status('⏳ 等待输入框出现');
      return;
    }
    if (hasAttachments(root) || clean(ed.textContent)) {
      status('⏳ 输入框有草稿或附件，等待清空（自动继续仍开启）');
      return;
    }
    preparing = { ed, beforeKey: turn.key, at: Date.now() };
    inserting = true;
    try {
      ed.focus();
      document.execCommand('insertText', false, MESSAGE);
    } catch (e) {
      log('输入文字异常，未发送：', e);
    } finally {
      inserting = false;
    }
    if (clean(ed.textContent) !== MESSAGE) {
      preparing = null;
      resetIdle();
      status('⏳ 暂时无法写入文字，等待恢复');
      return;
    }
    status('✍️ 已写入“继续”，等待发送按钮可用');
  }

  function handlePreparing(now, turn, streaming) {
    if (!enabled || !preparing || checkLimit()) return;
    const p = preparing;
    const root = getRoot();
    const ed = getEditor(root);
    if (!ed) {
      status('⏳ 输入框暂不可用，继续等待');
      return;
    }
    if (ed !== p.ed || clean(ed.textContent) !== MESSAGE || hasAttachments(root) ||
        (turn?.key && turn.key !== p.beforeKey)) {
      preparing = null;
      resetIdle();
      status('⏳ 页面或草稿已变化，等待恢复；不会覆盖现有草稿');
      return;
    }
    if (streaming || !replyReady(turn)) {
      status('⏳ 等待上一轮回复完成');
      return;
    }
    const b = getSend(root);
    if (!b || now - p.at < BUTTON_SETTLE_MS) {
      status('⏳ 等待发送按钮可用（无超时限制）');
      return;
    }
    if (location.pathname !== path || checkLimit()) return;
    pending = { beforeKey: p.beforeKey, ackKey: '', completeSince: 0 };
    preparing = null;
    resetIdle();
    lastSend = now;
    sendCount++;
    try {
      b.click();
    } catch (e) {
      log('点击结果不确定，等待页面确认，不重复发送：', e);
    }
    if (checkLimit()) return;
    status('📤 已点击发送，等待本轮回复');
    log('第 ' + sendCount + ' 次点击发送');
  }

  function handlePending(now, turn, streaming) {
    const p = pending;
    if (!p) return;
    if (!p.ackKey && turn?.key && turn.key !== p.beforeKey && turn.userText === MESSAGE) {
      p.ackKey = turn.key;
    }
    if (!p.ackKey || turn?.key !== p.ackKey || streaming || !replyReady(turn)) {
      p.completeSince = 0;
      status(streaming ? '🔄 正在生成，继续等待' :
        '⏳ 等待本轮回复完成（不设超时，不重复发送）');
      return;
    }
    if (!p.completeSince) p.completeSince = now;
    if (now - p.completeSince < IDLE_GRACE_MS) {
      status('⏳ 核实回复结束状态');
      return;
    }
    if (checkLimit()) return;
    pending = null;
    idleKey = turn.key;
    idleSince = p.completeSince;
    status('✅ 回复已结束，等待下一次发送');
  }

  // ---------- 主循环 ----------
  function evaluate() {
    if (!pill.isConnected && document.body) document.body.appendChild(pill);
    syncPath();
    // 启动前、生成期间、发送前后都检查长度上限。
    if (checkLimit() || !enabled) return;
    const now = Date.now();
    const streaming = !!getStop();
    const turn = latestTurn();
    if (pending) { handlePending(now, turn, streaming); return; }
    if (preparing) { handlePreparing(now, turn, streaming); return; }
    if (streaming || !replyReady(turn)) {
      resetIdle();
      status(streaming ? '🔄 正在生成，继续等待' : '⏳ 等待上一轮回复完成（自动继续仍开启）');
      return;
    }
    if (idleKey !== turn.key) {
      idleKey = turn.key;
      idleSince = now;
    }
    if (now - idleSince >= IDLE_GRACE_MS && now - lastSend >= MIN_SEND_GAP_MS) {
      trySend(turn);
    } else {
      status('✅ 等待发送（已点击 ' + sendCount + ' 次）');
    }
  }

  // ---------- 手动启停 ----------
  function toggle() {
    syncPath();
    if (checkLimit()) {
      status('⛔ ' + limitedPaths.get(path));
      return;
    }
    if (enabled) {
      enabled = false;
      // 保留尚未确认的发送记录，恢复时不会盲目重发。
      status('⏸ 已手动暂停');
      return;
    }
    enabled = true;
    resetIdle();
    status('▶ 已启动，等待回复完成');
    evaluate();
  }
  btn.addEventListener('click', toggle);

  // 用户编辑草稿后取消脚本对该草稿的所有权，但不关闭自动继续。
  document.addEventListener('beforeinput', e => {
    if (inserting || !e.isTrusted || !preparing) return;
    if (preparing.ed.contains(e.target)) {
      preparing = null;
      resetIdle();
    }
  }, true);

  // ---------- 只监听目标红框 ----------
  function relatedToLimit(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    return !!(el && !pill.contains(el) && (el.closest(LIMIT_SEL) || el.querySelector(LIMIT_SEL)));
  }
  const observer = new MutationObserver(records => {
    syncPath();
    if (limitedPaths.has(path)) return;
    if (records.some(r => relatedToLimit(r.target) || [...r.addedNodes].some(relatedToLimit))) {
      checkLimit();
    }
  });
  if (document.body) {
    document.body.appendChild(pill);
    observer.observe(document.body, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['role', 'class', 'hidden', 'aria-hidden', 'style']
    });
  }

  try {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('暂停 / 继续自动发送', toggle);
      GM_registerMenuCommand('显示当前诊断信息', () => {
        syncPath();
        const root = getRoot();
        log('诊断：', {
          enabled, sendCount, lengthLimit: limitedPaths.get(path) || limitHit(),
          editorFound: !!getEditor(root), stopFound: !!getStop(root), sendFound: !!getSend(root),
          latestTurn: latestTurn(), pending, preparing: !!preparing
        });
      });
    }
  } catch (_) {}

  status('⏸ 默认暂停，点击“继续”启动');
  setInterval(evaluate, CHECK_MS);
  evaluate();
  log('v5.2 已加载：只有对话长度上限红框和指定文字同时匹配时才自动停止。');
})();
