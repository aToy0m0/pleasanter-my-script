(function () {
  'use strict';

  /*
   * ガントUX拡張
   * 公開場所：https://github.com/aToy0m0/pleasanter-my-script
   *
   * コピー利用時の注意:
   * - このクライアントスクリプトは、ガントチャートを有効にした別サイトへコピーして使う想定です。
   * - このスクリプト内には SiteId、親 SiteId、API キー、特定テーブルの参照 ID は固定していません。
   * - コピー先サイトには Pleasanter 標準のガント DOM が必要です:
   *   #Gantt、#GanttBody、#GanttJson、#GanttMinDate、#GanttPeriod。
   * - レコード側には StartTime / CompletionTime が必要です。
   * - 編集は標準の /items/{IssueId} を iframe で開きます。
   *   URL 形式が異なる環境だけ EDIT_PATH_PREFIX を変更してください。
   * - 非常に短いバーでも開始/終了ハンドルを表示したい場合は SHORT_BAR_HANDLE_MIN_WIDTH を小さくしてください。
   * - 成功メッセージの表示時間や、ドラッグ保存後の補助 UI 再生成タイミングを変える場合は、
   *   SUCCESS_MESSAGE_VISIBLE_MS と DRAG_SAVE_REBIND_MS を変更してください。
   */
  var SCRIPT_ID = 'codex-gantt-ux';
  var DAY_MS = 86400000;
  var EDIT_PATH_PREFIX = '/items/';
  var SUCCESS_MESSAGE_VISIBLE_MS = 1000;
  var DRAG_SAVE_REBIND_MS = 80;
  var SHORT_BAR_HANDLE_MIN_WIDTH = 16;
  var IFRAME_SAVE_POLL_INTERVAL_MS = 500;
  var IFRAME_SAVE_POLL_MAX_TRIES = 30;
  var REDRAW_DEBOUNCE_MS = 80;
  var pendingIframeSave = false;
  var iframeSavePollTimer = null;
  var ganttRefreshTimer = null;
  var ganttObserver = null;
  var isBindingGantt = false;

  function showMessage(css, text) {
    if (css === 'alert-success') {
      $('#Message .body.alert-success').parent().remove();
    }
    $p.setMessage('#Message', JSON.stringify({ Css: css, Text: text }));
    if (css === 'alert-success') {
      window.setTimeout(function () {
        $('#Message .body.alert-success').parent().remove();
      }, SUCCESS_MESSAGE_VISIBLE_MS);
    }
  }

  function parseDate(value) {
    if (value instanceof Date) return new Date(value.getFullYear(), value.getMonth(), value.getDate());
    var text = String(value || '').slice(0, 10).replace(/-/g, '/');
    var parts = text.split('/').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) throw new Error('日付形式が不正です: ' + value);
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }

  function formatDate(date) {
    var y = date.getFullYear();
    var m = String(date.getMonth() + 1).padStart(2, '0');
    var d = String(date.getDate()).padStart(2, '0');
    return y + '/' + m + '/' + d;
  }

  function addDays(value, days) {
    var date = parseDate(value);
    date.setDate(date.getDate() + days);
    return formatDate(date);
  }

  function daysBetween(start, end) {
    return Math.round((parseDate(end).getTime() - parseDate(start).getTime()) / DAY_MS);
  }

  function addMonths(date, months) {
    return new Date(date.getFullYear(), date.getMonth() + months, 1);
  }

  function monthLabel(date) {
    return date.getFullYear() + '年' + (date.getMonth() + 1) + '月';
  }

  function rows() {
    try {
      return JSON.parse($('#GanttJson').val() || '[]').filter(function (row) { return row.Id > 0; });
    } catch (e) {
      showMessage('alert-error', 'ガントデータの読み取りに失敗しました: ' + e.message);
      return [];
    }
  }

  function rowId(row) {
    if (!row) return null;
    var value = row.Id;
    if (value === undefined || value === null) value = row.IssueId;
    if (value === undefined || value === null) value = row.ResultId;
    var number = Number(value);
    return isFinite(number) ? number : null;
  }

  function rowTitle(row) {
    return String((row && (row.Title || row.ItemTitle)) || '');
  }

  function rowGroup(row) {
    return String((row && row.GroupBy) || '');
  }

  function rowKey(row, index) {
    var id = rowId(row);
    if (id === 0) return 'summary:' + rowGroup(row) + ':' + index;
    return 'id:' + id;
  }

  function keyValue(value) {
    if (value === undefined || value === null || String(value) === '') return '';
    if (typeof value === 'object') {
      var candidates = [value.Id, value.IssueId, value.ResultId, value.Title, value.ItemTitle];
      for (var i = 0; i < candidates.length; i += 1) {
        if (candidates[i] !== undefined && candidates[i] !== null && String(candidates[i]) !== '') return String(candidates[i]);
      }
      return '';
    }
    return String(value);
  }

  function parentKey(row) {
    if (!row) return '';
    var candidates = [
      row.ParentId,
      row.ParentID,
      row.Parent,
      row.ClassA,
      row.ClassHash && row.ClassHash.ClassA
    ];
    for (var i = 0; i < candidates.length; i += 1) {
      var value = keyValue(candidates[i]);
      if (value) return value;
    }
    return '';
  }

  function snapshotDates(row) {
    return {
      StartTime: row.StartTime,
      CompletionTime: row.CompletionTime,
      DisplayCompletionTime: row.DisplayCompletionTime
    };
  }

  function datesChanged(before, after) {
    return String(before.StartTime || '') !== String(after.StartTime || '') ||
      String(before.CompletionTime || '') !== String(after.CompletionTime || '') ||
      String(before.DisplayCompletionTime || '') !== String(after.DisplayCompletionTime || '');
  }

  function recalculateParentDates(data) {
    var maxPasses = data.length + 1;
    for (var pass = 0; pass < maxPasses; pass += 1) {
      var changed = false;
      data.forEach(function (parent) {
        var parentId = rowId(parent);
        var title = rowTitle(parent);
        var children = data.filter(function (row) {
          if (row === parent || !row.StartTime || !row.CompletionTime) return false;
          if (parentId === 0) {
            var group = rowGroup(parent);
            if (group) return rowId(row) > 0 && rowGroup(row) === group;
            return rowId(row) > 0;
          }
          var key = parentKey(row);
          if (!key) return false;
          return String(parentId) === key || title === key;
        });
        if (!children.length) return;

        var minStart = null;
        var maxCompletion = null;
        children.forEach(function (child) {
          var start = parseDate(child.StartTime);
          var completion = parseDate(child.DisplayCompletionTime || child.CompletionTime);
          if (!minStart || start < minStart) minStart = start;
          if (!maxCompletion || completion > maxCompletion) maxCompletion = completion;
        });
        var nextStart = formatDate(minStart);
        var nextCompletion = formatDate(maxCompletion);
        if (String(parent.StartTime || '') !== nextStart ||
            String(parent.CompletionTime || '') !== nextCompletion ||
            String(parent.DisplayCompletionTime || '') !== nextCompletion) {
          parent.StartTime = nextStart;
          parent.CompletionTime = nextCompletion;
          parent.DisplayCompletionTime = nextCompletion;
          changed = true;
        }
      });
      if (!changed) break;
    }
  }

  function updateGanttJsonRecord(id, next) {
    var field = $('#GanttJson');
    if (!field.length) return [];
    var data;
    try {
      data = JSON.parse(field.val() || '[]');
    } catch (e) {
      throw new Error('保存後のガントデータ更新に失敗しました: ' + e.message);
    }
    var beforeById = {};
    data.forEach(function (row, index) {
      var idValue = rowId(row);
      if (idValue !== null) beforeById[rowKey(row, index)] = snapshotDates(row);
    });
    var found = false;
    data.forEach(function (row) {
      if (rowId(row) !== Number(id)) return;
      row.StartTime = next.StartTime;
      row.CompletionTime = next.CompletionTime;
      row.DisplayCompletionTime = next.CompletionTime;
      found = true;
    });
    if (!found) {
      throw new Error('保存後のガントデータ更新対象が見つかりません: ' + id);
    }
    recalculateParentDates(data);
    field.val(JSON.stringify(data));
    return data.map(function (row, index) {
      var idValue = rowId(row);
      var key = rowKey(row, index);
      return {
        id: idValue,
        groupBy: rowGroup(row),
        summaryIndex: idValue === 0 ? data.slice(0, index + 1).filter(function (candidate) { return rowId(candidate) === 0; }).length - 1 : null,
        before: beforeById[key],
        after: snapshotDates(row)
      };
    }).filter(function (change) {
      return change.id !== null && change.before && datesChanged(change.before, change.after);
    });
  }

  function apiUpdateRecord(id, data, callbacks) {
    var payload = $.extend({ ApiVersion: 1.1 }, data);
    $p.apiUpdate({
      id: id,
      data: payload,
      done: function () {
        showMessage('alert-success', 'タスクを更新しました。');
        if (callbacks && typeof callbacks.done === 'function') callbacks.done();
      },
      fail: function (res) {
        showMessage('alert-error', 'タスク更新に失敗しました: ' + JSON.stringify(res));
        if (callbacks && typeof callbacks.fail === 'function') callbacks.fail(res);
      }
    });
  }

  function ensureStyle() {
    if ($('#' + SCRIPT_ID + '-style').length) return;
    $('<style/>', { id: SCRIPT_ID + '-style', text: [
      '.' + SCRIPT_ID + '-drag-line{position:absolute;top:0;bottom:0;width:3px;background:#2563eb;border-left:1px dashed #fff;border-right:1px dashed #fff;z-index:12;pointer-events:none;display:none;}',
      '.' + SCRIPT_ID + '-drag-label{position:absolute;top:6px;transform:translateX(8px);background:#2563eb;color:#fff;border-radius:3px;padding:2px 6px;font-size:11px;line-height:1.3;white-space:nowrap;}',
      '.' + SCRIPT_ID + '-drag-tip{position:fixed;z-index:10000;background:#1f2937;color:#fff;border-radius:4px;padding:7px 9px;font-size:12px;line-height:1.45;box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:none;display:none;}',
      '.' + SCRIPT_ID + '-hover-line{position:absolute;top:0;bottom:0;width:2px;background:#0f766e;z-index:11;pointer-events:none;display:none;}',
      '.' + SCRIPT_ID + '-hover-tip{position:fixed;z-index:10000;background:#0f766e;color:#fff;border-radius:4px;padding:5px 7px;font-size:12px;line-height:1.35;box-shadow:0 2px 8px rgba(0,0,0,.22);pointer-events:none;display:none;white-space:nowrap;}',
      '#Gantt [data-codex-grippable="1"]{stroke:#0b74de;stroke-width:1.5px;filter:drop-shadow(0 1px 1px rgba(0,0,0,.25));cursor:grab;}',
      '#Gantt text[data-id]{cursor:grab;}',
      '#Gantt [data-codex-handle]{cursor:ew-resize;}',
      '#Gantt [data-codex-edit]{cursor:pointer;}',
      '#' + SCRIPT_ID + '-modal{display:none;position:fixed;inset:5vh 5vw;z-index:10001;background:#fff;border:1px solid #9aa4b2;box-shadow:0 8px 28px rgba(0,0,0,.32);}',
      '#' + SCRIPT_ID + '-modal-head{height:42px;display:flex;align-items:center;justify-content:space-between;padding:0 12px;border-bottom:1px solid #d5dbe1;background:#f8f9fa;font-weight:600;}',
      '#' + SCRIPT_ID + '-modal iframe{width:100%;height:calc(100% - 43px);border:0;}',
      '#' + SCRIPT_ID + '-modal-close{min-width:72px;}',
      '#' + SCRIPT_ID + '-backdrop{display:none;position:fixed;inset:0;z-index:10000;background:rgba(17,24,39,.35);}'
    ].join('\n') }).appendTo('head');
  }

  function ensureDragHelpers() {
    ensureStyle();
    if (!$('#' + SCRIPT_ID + '-drag-line').length) {
      var line = $('<div/>', { id: SCRIPT_ID + '-drag-line', class: SCRIPT_ID + '-drag-line' });
      line.append($('<div/>', { class: SCRIPT_ID + '-drag-label', text: '変更先' }));
      $('#GanttBody').css('position', 'relative').append(line);
    }
    if (!$('#' + SCRIPT_ID + '-drag-tip').length) {
      $('body').append($('<div/>', { id: SCRIPT_ID + '-drag-tip', class: SCRIPT_ID + '-drag-tip' }));
    }
    if (!$('#' + SCRIPT_ID + '-hover-line').length) {
      $('#GanttBody').append($('<div/>', { id: SCRIPT_ID + '-hover-line', class: SCRIPT_ID + '-hover-line' }));
    }
    if (!$('#' + SCRIPT_ID + '-hover-tip').length) {
      $('body').append($('<div/>', { id: SCRIPT_ID + '-hover-tip', class: SCRIPT_ID + '-hover-tip' }));
    }
  }

  function ensureEditModal() {
    ensureStyle();
    if ($('#' + SCRIPT_ID + '-modal').length) return;
    $('body').append($('<div/>', { id: SCRIPT_ID + '-backdrop' }));
    var modal = $('<div/>', { id: SCRIPT_ID + '-modal' });
    var head = $('<div/>', { id: SCRIPT_ID + '-modal-head' });
    head.append($('<span/>', { text: 'タスク編集' }));
    head.append($('<button/>', {
      id: SCRIPT_ID + '-modal-close',
      type: 'button',
      class: 'button button-icon',
      text: '閉じる'
    }).on('click', closeEditModal));
    modal.append(head);
    modal.append($('<iframe/>', { id: SCRIPT_ID + '-iframe', title: 'タスク編集' }).on('load', handleIframeLoad));
    $('body').append(modal);
  }

  function openEditModal(id) {
    ensureEditModal();
    pendingIframeSave = false;
    stopIframeSavePoll();
    $('#' + SCRIPT_ID + '-iframe').attr('src', EDIT_PATH_PREFIX + id);
    $('#' + SCRIPT_ID + '-backdrop').show();
    $('#' + SCRIPT_ID + '-modal').show();
  }

  function closeEditModal() {
    stopIframeSavePoll();
    $('#' + SCRIPT_ID + '-modal').hide();
    $('#' + SCRIPT_ID + '-backdrop').hide();
    $('#' + SCRIPT_ID + '-iframe').attr('src', 'about:blank');
    window.location.reload();
  }

  function stopIframeSavePoll() {
    if (iframeSavePollTimer) {
      clearInterval(iframeSavePollTimer);
      iframeSavePollTimer = null;
    }
  }

  function isSaveControl(target) {
    var control = target && target.closest ? target.closest('button,input[type="button"],input[type="submit"],a') : null;
    if (!control) return false;
    var text = String(control.textContent || control.value || control.id || control.name || '');
    return /保存|更新|作成|Update|Create|Save/i.test(text);
  }

  function iframeHasSaveSuccess(doc) {
    var text = doc && doc.body ? doc.body.innerText || '' : '';
    if (/失敗|エラー|不正|入力してください|必須|確認してください/.test(text)) return false;
    return /更新しました|保存しました|作成しました|完了しました/.test(text);
  }

  function maybeCloseAfterIframeSave() {
    var iframe = document.getElementById(SCRIPT_ID + '-iframe');
    if (!pendingIframeSave || !iframe || iframe.getAttribute('src') === 'about:blank') return false;
    var doc;
    try {
      doc = iframe.contentDocument || iframe.contentWindow.document;
    } catch (e) {
      showMessage('alert-error', '編集 iframe の内容にアクセスできないため、保存完了を自動検知できません: ' + e.message);
      stopIframeSavePoll();
      return false;
    }
    if (iframeHasSaveSuccess(doc)) {
      pendingIframeSave = false;
      stopIframeSavePoll();
      $('#' + SCRIPT_ID + '-modal').hide();
      $('#' + SCRIPT_ID + '-backdrop').hide();
      $('#' + SCRIPT_ID + '-iframe').attr('src', 'about:blank');
      window.location.reload();
      return true;
    }
    return false;
  }

  function startIframeSavePoll() {
    stopIframeSavePoll();
    var tries = 0;
    iframeSavePollTimer = setInterval(function () {
      tries += 1;
      if (maybeCloseAfterIframeSave() || tries >= IFRAME_SAVE_POLL_MAX_TRIES) stopIframeSavePoll();
    }, IFRAME_SAVE_POLL_INTERVAL_MS);
  }

  function handleIframeLoad() {
    var iframe = document.getElementById(SCRIPT_ID + '-iframe');
    if (!iframe || iframe.getAttribute('src') === 'about:blank') return;
    var doc;
    try {
      doc = iframe.contentDocument || iframe.contentWindow.document;
    } catch (e) {
      showMessage('alert-error', '編集 iframe の内容にアクセスできないため、保存完了を自動検知できません: ' + e.message);
      return;
    }
    if (!doc || !doc.body) return;
    if (!doc.body.dataset.codexSaveWatcher) {
      doc.body.dataset.codexSaveWatcher = '1';
      doc.addEventListener('click', function (ev) {
        if (isSaveControl(ev.target)) {
          pendingIframeSave = true;
          startIframeSavePoll();
        }
      }, true);
      doc.addEventListener('submit', function () {
        pendingIframeSave = true;
        startIframeSavePoll();
      }, true);
    }
    maybeCloseAfterIframeSave();
  }

  function svgNode(name, attrs) {
    var node = document.createElementNS('http://www.w3.org/2000/svg', name);
    Object.keys(attrs).forEach(function (key) { node.setAttribute(key, attrs[key]); });
    return node;
  }

  function appendTitle(node, text) {
    var title = svgNode('title', {});
    title.textContent = text;
    node.appendChild(title);
    return node;
  }

  function numericAttr(el, attr) {
    var value = parseFloat(el.getAttribute(attr) || '');
    return isFinite(value) ? value : null;
  }

  function parseVerticalGridX(path) {
    var d = path.getAttribute('d') || '';
    var match = d.match(/^M(-?\d+(?:\.\d+)?),10L\1,/);
    return match ? Number(match[1]) : null;
  }

  function standardScale(period) {
    var xs = $('#Gantt path').toArray()
      .map(parseVerticalGridX)
      .filter(function (x) { return x !== null && isFinite(x); })
      .sort(function (a, b) { return a - b; });
    if (xs.length >= 2) {
      var left = xs[0];
      var right = xs[xs.length - 1];
      return {
        left: left,
        right: right,
        width: right - left,
        dayWidth: (right - left) / Math.max(1, period)
      };
    }
    var svg = document.getElementById('Gantt');
    var fallbackWidth = svg ? svg.getBoundingClientRect().width : 0;
    return {
      left: 0,
      right: fallbackWidth,
      width: fallbackWidth,
      dayWidth: Math.max(1, fallbackWidth / Math.max(1, period))
    };
  }

  function chartStartDate() {
    var value = $('#GanttMinDate').val() || $('#GanttStartDate').val();
    return value ? parseDate(value) : null;
  }

  function moveElement(el, dx) {
    ['x', 'x1', 'x2', 'cx'].forEach(function (attr) {
      var value = numericAttr(el, attr);
      if (value !== null) el.setAttribute(attr, String(value + dx));
    });
    var points = el.getAttribute('points');
    if (points) {
      el.setAttribute('points', points.replace(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g, function (_, x, y) {
        return (Number(x) + dx) + ',' + y;
      }));
    }
  }

  function findMainBars() {
    var selected = {};
    $('#Gantt rect[data-id]').not('[data-codex-handle],[data-codex-edit]').each(function () {
      var id = Number(this.getAttribute('data-id'));
      var w = numericAttr(this, 'width') || 0;
      var h = numericAttr(this, 'height') || 0;
      if (!id || w < 1 || h < 6) return;
      if (!selected[id] || w > selected[id].w) selected[id] = { el: this, w: w, h: h };
    });
    return selected;
  }

  function previewElements(id) {
    return $('#Gantt [data-id="' + id + '"]').toArray();
  }

  function previewSummaryElements(summaryIndex) {
    var groups = {};
    $('#Gantt [data-id="0"]').each(function () {
      var y = numericAttr(this, 'y');
      if (y === null) return;
      var tag = this.tagName.toLowerCase();
      var rowY = tag === 'text' ? y - 16 : y;
      var key = String(Math.round(rowY * 1000) / 1000);
      groups[key] = groups[key] || [];
      groups[key].push(this);
    });
    var keys = Object.keys(groups).sort(function (a, b) { return Number(a) - Number(b); });
    return groups[keys[summaryIndex]] || [];
  }

  function resizeElement(el, dx, mode) {
    var handle = el.getAttribute('data-codex-handle');
    var isEdit = el.getAttribute('data-codex-edit') || el.getAttribute('data-codex-edit-icon');
    var isGenerated = handle || isEdit;
    var tag = el.tagName.toLowerCase();

    if (mode === 'move') {
      moveElement(el, dx);
      return;
    }
    if (mode === 'start') {
      if (handle === 'end') return;
      if (isEdit || handle === 'start' || tag === 'text') {
        moveElement(el, dx);
        return;
      }
      if (!isGenerated && tag === 'rect') {
        var x = numericAttr(el, 'x');
        var width = numericAttr(el, 'width');
        if (x !== null) el.setAttribute('x', String(x + dx));
        if (width !== null) el.setAttribute('width', String(Math.max(1, width - dx)));
      }
      return;
    }
    if (mode === 'end') {
      if (handle === 'end') {
        moveElement(el, dx);
        return;
      }
      if (!isGenerated && tag === 'rect') {
        var endWidth = numericAttr(el, 'width');
        if (endWidth !== null) el.setAttribute('width', String(Math.max(1, endWidth + dx)));
      }
    }
  }

  function applyDateDeltaToElements(change, dayWidth) {
    var id = change.id;
    var before = change.before;
    var after = change.after;
    var startDx = daysBetween(before.StartTime, after.StartTime) * dayWidth;
    var beforeEnd = before.DisplayCompletionTime || before.CompletionTime;
    var afterEnd = after.DisplayCompletionTime || after.CompletionTime;
    var endDx = daysBetween(beforeEnd, afterEnd) * dayWidth;
    if (!startDx && !endDx) return;
    var nodes = Number(id) === 0 ? previewSummaryElements(change.summaryIndex) : previewElements(id);
    nodes.forEach(function (node) {
      if (startDx) resizeElement(node, startDx, 'start');
      if (endDx) resizeElement(node, endDx, 'end');
    });
  }

  function clearGeneratedHandles() {
    $('#Gantt [data-codex-handle], #Gantt [data-codex-edit], #Gantt [data-codex-edit-icon]').remove();
  }

  function clearMonthGuide() {
    $('#Gantt [data-codex-month-line], #Gantt [data-codex-month-label]').remove();
    $('#' + SCRIPT_ID + '-month-guide').remove();
  }

  function ensureMonthGuide() {
    clearMonthGuide();
  }

  function bindHoverDateGuide() {
    var body = $('#GanttBody');
    var svg = $('#Gantt');
    var line = $('#' + SCRIPT_ID + '-hover-line');
    var tip = $('#' + SCRIPT_ID + '-hover-tip');
    if (!body.length || !svg.length || !line.length || !tip.length) return;
    body.off('mousemove.' + SCRIPT_ID + ' mouseleave.' + SCRIPT_ID);
    body.on('mousemove.' + SCRIPT_ID, function (ev) {
      var period = Math.max(1, Number($('#GanttPeriod').text() || $('#GanttPeriod').val() || 1));
      var scale = standardScale(period);
      var start = chartStartDate();
      if (!start) {
        line.hide();
        tip.hide();
        return;
      }
      var target = ev.target;
      if (target && target.closest && target.closest('[data-id]')) {
        line.hide();
        tip.hide();
        return;
      }
      var svgBox = svg.get(0).getBoundingClientRect();
      var bodyBox = body.get(0).getBoundingClientRect();
      var x = ev.clientX - svgBox.left;
      if (x < scale.left || x > scale.right) {
        line.hide();
        tip.hide();
        return;
      }
      var days = Math.max(0, Math.min(period, Math.round((x - scale.left) / scale.dayWidth)));
      var snapX = scale.left + (days * scale.dayWidth);
      var date = addDays(start, days);
      line.css({ left: (svgBox.left - bodyBox.left + snapX) + 'px', display: 'block' });
      tip.text(date).css({ left: (ev.clientX + 12) + 'px', top: (ev.clientY + 12) + 'px', display: 'block' });
    });
    body.on('mouseleave.' + SCRIPT_ID, function () {
      line.hide();
      tip.hide();
    });
  }

  function addVisibleHandles() {
    var g = document.getElementById('Gantt');
    if (!g) return;
    clearGeneratedHandles();
    var selected = findMainBars();
    Object.keys(selected).forEach(function (idText) {
      var id = Number(idText);
      var bar = selected[id].el;
      var x = numericAttr(bar, 'x');
      var y = numericAttr(bar, 'y');
      var w = numericAttr(bar, 'width');
      var h = numericAttr(bar, 'height');
      if (x === null || y === null || w === null || h === null) return;
      bar.setAttribute('data-codex-grippable', '1');
      appendTitle(bar, 'バー本体をドラッグ: 期間移動 / 左右端: 開始日・完了日変更 / 編集ボタンまたはダブルクリック: 編集');
      if (w >= SHORT_BAR_HANDLE_MIN_WIDTH) {
        g.appendChild(appendTitle(svgNode('rect', {
          x: x - 3, y: y + 2, width: 7, height: Math.max(8, h - 4), rx: 2,
          fill: '#fff', stroke: '#0b74de', 'stroke-width': 1.5,
          'data-id': id, 'data-codex-handle': 'start'
        }), '開始日を変更'));
        g.appendChild(appendTitle(svgNode('rect', {
          x: x + w - 4, y: y + 2, width: 7, height: Math.max(8, h - 4), rx: 2,
          fill: '#fff', stroke: '#0b74de', 'stroke-width': 1.5,
          'data-id': id, 'data-codex-handle': 'end'
        }), '完了日を変更'));
      }
      g.appendChild(appendTitle(svgNode('rect', {
        x: Math.max(0, x - 24), y: y + Math.max(0, (h / 2) - 8), width: 18, height: 16, rx: 3,
        fill: '#0f766e', stroke: '#0f766e', 'stroke-width': 1.4,
        'data-id': id, 'data-codex-edit': '1'
      }), '編集'));
      g.appendChild(svgNode('text', {
        x: Math.max(0, x - 15), y: y + (h / 2) + 4, 'text-anchor': 'middle',
        fill: '#fff', 'font-size': '13', 'font-weight': '700',
        'data-id': id, 'data-codex-edit-icon': '1', 'pointer-events': 'none'
      })).textContent = '✎';
    });
  }

  function stopGanttObserver() {
    if (ganttObserver) {
      ganttObserver.disconnect();
      ganttObserver = null;
    }
  }

  function scheduleBindGantt() {
    if (isBindingGantt) return;
    if (ganttRefreshTimer) clearTimeout(ganttRefreshTimer);
    ganttRefreshTimer = window.setTimeout(function () {
      ganttRefreshTimer = null;
      bindGantt();
    }, REDRAW_DEBOUNCE_MS);
  }

  function observeGanttChanges() {
    stopGanttObserver();
    var body = document.getElementById('GanttBody');
    if (!body || typeof MutationObserver !== 'function') return;
    ganttObserver = new MutationObserver(function (mutations) {
      if (isBindingGantt) return;
      var shouldRefresh = mutations.some(function (mutation) {
        var nodes = Array.prototype.slice.call(mutation.addedNodes || []).concat(Array.prototype.slice.call(mutation.removedNodes || []));
        return nodes.some(function (node) {
          if (!node || node.nodeType !== 1) return false;
          if (node.getAttribute && (
            node.getAttribute('data-codex-handle') ||
            node.getAttribute('data-codex-edit') ||
            node.getAttribute('data-codex-edit-text') ||
            node.getAttribute('data-codex-month-line') ||
            node.getAttribute('data-codex-month-label') ||
            node.id === SCRIPT_ID + '-drag-line'
          )) return false;
          return true;
        });
      });
      if (shouldRefresh) scheduleBindGantt();
    });
    ganttObserver.observe(body, { childList: true, subtree: true });
  }

  function bindStandardRedrawEvents() {
    if (document.body.dataset.codexGanttRedrawBound) return;
    document.body.dataset.codexGanttRedrawBound = '1';
    $(document).ajaxComplete(function () {
      scheduleBindGantt();
    });
    $(window).on('resize.' + SCRIPT_ID, function () {
      scheduleBindGantt();
    });
    $(document).on('click.' + SCRIPT_ID, '#ViewModeContainer button,#ViewModeContainer a,#GanttCommands button,#GanttCommands a,.command-left,.command-right', function () {
      window.setTimeout(scheduleBindGantt, 250);
    });
  }

  function bindGantt() {
    stopGanttObserver();
    isBindingGantt = true;

    try {
      ensureDragHelpers();
      ensureEditModal();
      bindStandardRedrawEvents();

      var data = rows();
      var byId = {};
      data.forEach(function (row) { byId[row.Id] = row; });
      var svg = document.getElementById('Gantt');
      if (!svg || !data.length) return;

      var period = Math.max(1, Number($('#GanttPeriod').text() || $('#GanttPeriod').val() || 1));
      var scale = standardScale(period);
      var width = Math.max(scale.right, scale.width);
      var dayWidth = Math.max(1, scale.dayWidth);
      var bodyBox = $('#GanttBody').get(0).getBoundingClientRect();
      var selected = findMainBars();
      ensureMonthGuide();
      bindHoverDateGuide();
      addVisibleHandles();

      $('#Gantt [data-codex-edit]').each(function () {
      var id = Number(this.getAttribute('data-id'));
      if (!id || this.dataset.codexEditBound) return;
      this.dataset.codexEditBound = '1';
      this.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        openEditModal(id);
      });
    });

      $('#Gantt [data-id]').not('[data-codex-edit-icon]').each(function () {
      var el = this;
      var id = Number(el.getAttribute('data-id'));
      if (!id || !byId[id] || el.dataset.codexBound) return;
      el.dataset.codexBound = '1';

      el.addEventListener('dblclick', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        openEditModal(id);
      });

      el.addEventListener('click', function (ev) {
        if (el.getAttribute('data-codex-edit')) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      }, true);

      el.addEventListener('mousedown', function (ev) {
        if (ev.button !== 0 || el.getAttribute('data-codex-edit')) return;
        ev.preventDefault();
        ev.stopPropagation();

        var handleMode = el.getAttribute('data-codex-handle');
        var mode = handleMode || 'move';
        var modeText = mode === 'move' ? '期間移動' : (mode === 'start' ? '開始日変更' : '完了日変更');
        var startX = ev.clientX;
        var original = byId[id];
        var line = $('#' + SCRIPT_ID + '-drag-line');
        var tip = $('#' + SCRIPT_ID + '-drag-tip');
        var moving = previewElements(id);
        var appliedPreviewDx = 0;

        el.style.cursor = 'grabbing';

        function calc(days) {
          var start = original.StartTime;
          var completion = original.DisplayCompletionTime || original.CompletionTime;
          if (mode === 'move') {
            start = addDays(start, days);
            completion = addDays(completion, days);
          } else if (mode === 'start') {
            start = addDays(start, days);
          } else {
            completion = addDays(completion, days);
          }
          return { StartTime: start, CompletionTime: completion };
        }

        function setPreview(dx) {
          var delta = dx - appliedPreviewDx;
          if (!delta) return;
          moving.forEach(function (node) { resizeElement(node, delta, mode); });
          appliedPreviewDx = dx;
        }

        function render(moveEv) {
          var rawDx = moveEv.clientX - startX;
          var days = Math.round(rawDx / dayWidth);
          var snapDx = days * dayWidth;
          var next = calc(days);
          var lineX = Math.max(0, Math.min(bodyBox.width, (startX - bodyBox.left) + snapDx));
          line.css({ left: lineX + 'px', display: 'block' });
          tip.text(modeText + '\n開始: ' + next.StartTime + '\n完了: ' + next.CompletionTime)
             .css({ left: (moveEv.clientX + 12) + 'px', top: (moveEv.clientY + 12) + 'px', whiteSpace: 'pre', display: 'block' });
          setPreview(snapDx);
        }

        function move(moveEv) { render(moveEv); }
        function up(upEv) {
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
          el.style.cursor = '';
          line.hide();
          tip.hide();

          var days = Math.round((upEv.clientX - startX) / dayWidth);
          var snapDx = days * dayWidth;
          setPreview(snapDx);
          if (!days) {
            setPreview(0);
            return;
          }

          var next = calc(days);
          try {
            if (parseDate(next.StartTime) > parseDate(next.CompletionTime)) {
              setPreview(0);
              showMessage('alert-error', '開始日が完了日を超える変更はできません。');
              return;
            }
          } catch (e) {
            setPreview(0);
            showMessage('alert-error', e.message);
            return;
          }

          apiUpdateRecord(id, next, {
            done: function () {
              original.StartTime = next.StartTime;
              original.CompletionTime = next.CompletionTime;
              original.DisplayCompletionTime = next.CompletionTime;
              try {
                updateGanttJsonRecord(id, next).forEach(function (change) {
                  if (Number(change.id) !== Number(id)) {
                    applyDateDeltaToElements(change, dayWidth);
                  }
                });
              } catch (e) {
                showMessage('alert-error', e.message);
                return;
              }
              window.setTimeout(scheduleBindGantt, DRAG_SAVE_REBIND_MS);
            },
            fail: function () {
              setPreview(0);
            }
          });
        }

        render(ev);
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      });
      });
    } finally {
      isBindingGantt = false;
      window.setTimeout(observeGanttChanges, 0);
    }
  }

  var original = $p.events.on_gantt_load;
  $p.events.on_gantt_load = function () {
    if (typeof original === 'function') original.apply(this, arguments);
    setTimeout(bindGantt, 0);
  };
  $(bindGantt);
}());