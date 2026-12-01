/*
 * DesmosFS page bridge
 * --------------------
 * Runs in the page's own JavaScript world (injected by content.js as a
 * <script src="moz-extension://.../page_bridge.js"> or chrome-extension://
 * equivalent). It is the only part of DesmosFS that can see window.Calc,
 * which avoids Firefox's Xray vision restrictions on content scripts.
 *
 * Protocol (all messages stay inside this window):
 *   content.js -> page:  { type: "DESMOSFS_REQUEST", id, action, payload }
 *   page -> content.js:  { type: "DESMOSFS_RESPONSE", id, action, ok, result|error }
 *   page -> content.js:  { type: "DESMOSFS_BRIDGE_READY" }
 *
 * Actions: IS_READY, GET_STATE, SET_STATE, MARK_DIRTY, TAP_SAVE,
 * SUBMIT_SAVE_DIALOG, DETECT.
 */
(function (window) {
  'use strict';

  if (window.__DESMOSFS_BRIDGE__) return;
  window.__DESMOSFS_BRIDGE__ = true;

  var NAMESPACE = 'DESMOSFS_';
  var REQUEST = 'DESMOSFS_REQUEST';
  var RESPONSE = 'DESMOSFS_RESPONSE';
  var READY = 'DESMOSFS_BRIDGE_READY';
  var HEADER_PREFIX = 'DESMOSFS::';
  var FOLDER_TITLE = 'DesmosFS Payload (Do Not Edit)';
  var ACTIONS = [
    'IS_READY', 'GET_STATE', 'SET_STATE', 'MARK_DIRTY',
    'TAP_SAVE', 'SUBMIT_SAVE_DIALOG', 'DETECT'
  ];

  function hasCalculator() {
    var Calc = window.Calc;
    return !!Calc &&
      typeof Calc.getState === 'function' &&
      typeof Calc.setState === 'function';
  }

  function send(message) {
    try {
      window.postMessage(message, window.location.origin);
    } catch (error) {
      /* The window may be tearing down during navigation. */
    }
  }

  function reply(request, ok, body) {
    send(Object.assign({
      type: RESPONSE,
      id: request.id,
      action: request.action,
      ok: ok
    }, body));
  }

  function summarize(state) {
    var list = state && state.expressions && Array.isArray(state.expressions.list)
      ? state.expressions.list
      : [];
    var note = null;
    var folderSeen = false;

    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item) continue;
      if (item.type === 'folder' && item.title === FOLDER_TITLE) folderSeen = true;
      if (item.type === 'text' && typeof item.text === 'string' &&
          item.text.indexOf(HEADER_PREFIX) === 0) {
        note = item;
      }
    }

    if (!note) return { present: false, expressionCount: list.length };

    var header = null;
    var error = null;
    try {
      header = JSON.parse(note.text.slice(HEADER_PREFIX.length));
    } catch (parseError) {
      error = 'The DesmosFS header note is not valid JSON.';
    }

    return {
      present: true,
      header: header,
      error: error,
      folderId: note.folderId || null,
      folderSeen: folderSeen,
      expressionCount: list.length
    };
  }

  /**
   * Calc.setState() resets Desmos's unsaved-changes flag, and Desmos keeps its
   * native Save button disabled (`dcg-disabled`) until that flag is set again —
   * even for a signed-in account. Any ordinary API edit sets the flag, so add a
   * throwaway hidden expression and remove it. The graph ends up exactly as we
   * wrote it, but Desmos now enables Save.
   */
  function markUnsavedChanges() {
    var Calc = window.Calc;
    var controller = Calc.controller;

    if (controller && typeof controller.hasUnsavedChanges === 'function' &&
        controller.hasUnsavedChanges()) {
      return true;
    }

    var id = '__desmosfs_dirty_' + Math.random().toString(36).slice(2);
    Calc.setExpression({ id: id, latex: '1=1', hidden: true });
    if (typeof Calc.removeExpression === 'function') {
      Calc.removeExpression({ id: id });
    }

    return Boolean(controller && typeof controller.hasUnsavedChanges === 'function' &&
      controller.hasUnsavedChanges());
  }

  function findSaveButton() {
    var buttons = document.querySelectorAll('button.dcg-action-save');
    for (var i = 0; i < buttons.length; i++) {
      var button = buttons[i];
      if (button.closest && button.closest('.dcg-save-dialog')) continue;
      if (button.disabled || button.classList.contains('dcg-disabled')) continue;
      return button;
    }
    return null;
  }

  function findSaveDialog() {
    return document.querySelector('.dcg-save-dialog') || document.querySelector('#save-dialog');
  }

  function eventInit(element) {
    var rect = element.getBoundingClientRect();
    return {
      bubbles: true,
      cancelable: true,
      view: window,
      button: 0,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2
    };
  }

  /**
   * Desmos binds its toolbar buttons with onTap, which is a jQuery handler for
   * a "dcg-tap" event, not a click handler: element.click() never saves the
   * graph. Dispatch the tap the way Desmos's own tap tracker does. If the tap
   * event does nothing, fall back to the mousedown/mouseup pair that Desmos's
   * global tracker converts into a tap.
   */
  function tapSaveButton(useMouse) {
    var button = findSaveButton();
    if (!button) return { tapped: false, enabled: false };

    var init = eventInit(button);
    if (useMouse) {
      button.dispatchEvent(new MouseEvent('mousedown', init));
      button.dispatchEvent(new MouseEvent('mouseup', init));
    } else {
      button.dispatchEvent(new MouseEvent('dcg-tap', init));
    }
    return { tapped: true, enabled: true, mouse: Boolean(useMouse) };
  }

  function setInputValue(input, value) {
    var descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /**
   * A graph saved for the first time opens Desmos's title dialog. Fill in the
   * title and submit the dialog's form so saving needs no typing or clicking.
   */
  function submitSaveDialog(title) {
    var dialog = findSaveDialog();
    if (!dialog) return { submitted: false, reason: 'no-dialog' };

    var input = dialog.querySelector('input.dcg-save-dialog__title-input, input[name="title"]');
    var filled = false;
    if (input && title && !String(input.value).trim()) {
      setInputValue(input, title);
      filled = true;
    }

    var form = dialog.querySelector('form');
    var button = dialog.querySelector('button.dcg-action-save[type="submit"]') ||
      dialog.querySelector('button[type="submit"]');

    if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
    else if (button) button.click();
    else return { submitted: false, reason: 'no-form' };

    return { submitted: true, filled: filled };
  }

  function handleMessage(event) {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;

    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (typeof data.type !== 'string' || data.type.indexOf(NAMESPACE) !== 0) return;
    if (data.type !== REQUEST) return;
    if (typeof data.id !== 'string' || !data.id) return;
    if (typeof data.action !== 'string' || ACTIONS.indexOf(data.action) === -1) return;

    if (!hasCalculator()) {
      reply(data, false, { error: 'Desmos is still loading.', notReady: true });
      return;
    }

    if (data.action === 'IS_READY') {
      reply(data, true, { result: { ready: true } });
      return;
    }

    try {
      if (data.action === 'GET_STATE') {
        reply(data, true, { result: { state: window.Calc.getState() } });
        return;
      }

      if (data.action === 'DETECT') {
        reply(data, true, { result: summarize(window.Calc.getState()) });
        return;
      }

      if (data.action === 'MARK_DIRTY') {
        reply(data, true, { result: { dirty: markUnsavedChanges() } });
        return;
      }

      if (data.action === 'TAP_SAVE') {
        var useMouse = Boolean(data.payload && data.payload.mouse);
        reply(data, true, { result: tapSaveButton(useMouse) });
        return;
      }

      if (data.action === 'SUBMIT_SAVE_DIALOG') {
        var title = data.payload && typeof data.payload.title === 'string'
          ? data.payload.title
          : '';
        reply(data, true, { result: submitSaveDialog(title) });
        return;
      }

      if (data.action === 'SET_STATE') {
        var state = data.payload && data.payload.state;
        if (!state || typeof state !== 'object' ||
            !state.expressions || !Array.isArray(state.expressions.list)) {
          throw new Error('The requested graph state is invalid.');
        }

        var result = window.Calc.setState(state);
        if (result && typeof result.then === 'function') {
          result.then(
            function () { reply(data, true, { result: { applied: true } }); },
            function (error) {
              reply(data, false, { error: error && error.message ? error.message : String(error) });
            }
          );
        } else {
          reply(data, true, { result: { applied: true } });
        }
      }
    } catch (error) {
      reply(data, false, { error: error && error.message ? error.message : String(error) });
    }
  }

  window.addEventListener('message', handleMessage);

  /* Wait for Desmos to expose window.Calc, then announce readiness. */
  var announced = false;
  var poll = window.setInterval(function () {
    if (announced) {
      window.clearInterval(poll);
      return;
    }
    if (!hasCalculator()) return;
    announced = true;
    window.clearInterval(poll);
    send({ type: READY });
  }, 300);

  if (hasCalculator()) {
    announced = true;
    window.clearInterval(poll);
    window.setTimeout(function () { send({ type: READY }); }, 0);
  }
})(window);
