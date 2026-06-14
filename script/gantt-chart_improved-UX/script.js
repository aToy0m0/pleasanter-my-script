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
   * - 新規作成は Pleasanter 標準の新規作成コマンドが持つ URL を iframe で開きます。
   *   URL 形式が異なる環境だけ EDIT_PATH_PREFIX を変更してください。
   * - 非常に短いバーでも開始/終了ハンドルを表示したい場合は SHORT_BAR_HANDLE_MIN_WIDTH を小さくしてください。
   * - 成功メッセージの表示時間や、ドラッグ保存後の補助 UI 再生成タイミングを変える場合は、
   *   SUCCESS_MESSAGE_VISIBLE_MS と DRAG_SAVE_REBIND_MS を変更してください。
   */

  // MARK: 設定値と共有状態

  // 生成する DOM / CSS / イベント名前空間の衝突を避けるための接頭辞。
  var SCRIPT_ID = 'codex-gantt-ux';
  // 日付差分を「日」単位へ変換するための固定値。タイムゾーンをまたぐ時刻は扱わず、日付だけを扱う。
  var DAY_MS = 86400000;
  // 編集モーダルの iframe が開く Pleasanter 標準のレコード編集 URL。
  var EDIT_PATH_PREFIX = '/items/';
  // 新規作成コマンドから取得した URL が Pleasanter の items 新規作成系かを判定する。
  var CREATE_URL_PATTERN = /\/items(?:\/|$).*?(new|create)|(?:new|create).*?\/items/i;
  // 新規作成コマンドらしいボタン・リンクを判定するための文言。
  var CREATE_TEXT_PATTERN = /新規|追加|作成|New|Create|Add/i;
  // 保存ボタンや更新ボタンを新規作成コマンドと誤判定しないための除外文言。
  var CREATE_TEXT_EXCLUDE_PATTERN = /保存|更新|Save|Update/i;
  // API 更新成功メッセージを短時間で消すための表示時間。
  var SUCCESS_MESSAGE_VISIBLE_MS = 1000;
  // ドラッグ保存後、Pleasanter 標準 DOM の再描画が落ち着いてから補助 UI を張り直す待ち時間。
  var DRAG_SAVE_REBIND_MS = 80;
  // 幅が短すぎるバーには左右ハンドルを出さず、バー本体の操作性を優先する。
  var SHORT_BAR_HANDLE_MIN_WIDTH = 16;
  // iframe 内保存後の成功メッセージ検知ポーリング間隔。
  var IFRAME_SAVE_POLL_INTERVAL_MS = 500;
  // iframe の保存完了を待つ最大回数。無限ポーリングを避ける。
  var IFRAME_SAVE_POLL_MAX_TRIES = 30;
  // ガント再描画イベントが連続した場合に bindGantt() をまとめる待ち時間。
  var REDRAW_DEBOUNCE_MS = 80;
  // iframe 内で保存系操作が押されたあとだけ、自動クローズ判定を有効にする。
  var pendingIframeSave = false;
  // iframe 保存完了検知用 setInterval のハンドル。
  var iframeSavePollTimer = null;
  // ガント補助 UI の再バインドを遅延実行する setTimeout のハンドル。
  var ganttRefreshTimer = null;
  // Pleasanter 標準ガント DOM の差し替えを監視する MutationObserver。
  var ganttObserver = null;
  // 自分自身の補助 UI 追加で MutationObserver が再帰的に反応しないようにするフラグ。
  var isBindingGantt = false;

  // MARK: メッセージ表示と日付ユーティリティ

  // Pleasanter 標準の #Message 領域へ結果を表示する。
  // 成功メッセージはドラッグ操作の邪魔にならないよう短時間で消す。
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

  // Pleasanter の日付文字列を Date に変換する。
  // 保存値へ使うため、形式不正や存在しない日付はここで止める。
  function parseDate(value) {
    if (value instanceof Date) return new Date(value.getFullYear(), value.getMonth(), value.getDate());
    var text = String(value || '').slice(0, 10).replace(/-/g, '/');
    var parts = text.split('/').map(Number);
    if (parts.length !== 3 || parts.some(function (part) { return !isFinite(part); })) {
      throw new Error('日付形式が不正です: ' + value);
    }
    var date = new Date(parts[0], parts[1] - 1, parts[2]);
    // レビュー観点: JS Date は 2026/02/31 を 2026/03/03 のように補正するため、保存前に実在日付だけを許可する。
    if (
      date.getFullYear() !== parts[0] ||
      date.getMonth() !== parts[1] - 1 ||
      date.getDate() !== parts[2]
    ) {
      throw new Error('存在しない日付です: ' + value);
    }
    return date;
  }

  // Date を Pleasanter の日付入力で扱いやすい yyyy/MM/dd 形式へ戻す。
  function formatDate(date) {
    var y = date.getFullYear();
    var m = String(date.getMonth() + 1).padStart(2, '0');
    var d = String(date.getDate()).padStart(2, '0');
    return y + '/' + m + '/' + d;
  }

  // yyyy/MM/dd 文字列に日数差分を加算し、同じ形式で返す。
  function addDays(value, days) {
    var date = parseDate(value);
    date.setDate(date.getDate() + days);
    return formatDate(date);
  }

  // 2つの日付文字列の差分日数を返す。
  // 現状では未使用だが、期間表示や検証を戻す場合のため残している。
  function daysBetween(start, end) {
    return Math.round((parseDate(end).getTime() - parseDate(start).getTime()) / DAY_MS);
  }

  // 月単位のガイドを扱うための補助。現状の月ガイド表示は無効化されている。
  function addMonths(date, months) {
    return new Date(date.getFullYear(), date.getMonth() + months, 1);
  }

  // 月ガイド表示用のラベル生成。現状の月ガイド表示は無効化されている。
  function monthLabel(date) {
    return date.getFullYear() + '年' + (date.getMonth() + 1) + '月';
  }

  // MARK: ガントデータ読み書きと API 更新

  // Pleasanter 標準が埋め込む #GanttJson から、実レコード行だけを取り出す。
  // JSON 破損時は画面へ失敗を出し、以降のバインド処理を空配列で止める。
  function rows() {
    try {
      return JSON.parse($('#GanttJson').val() || '[]').filter(function (row) { return row.Id > 0; });
    } catch (e) {
      showMessage('alert-error', 'ガントデータの読み取りに失敗しました: ' + e.message);
      return [];
    }
  }

  // API 保存後に画面内の #GanttJson も更新し、直後の再バインドが古い日付を読まないようにする。
  function updateGanttJsonRecord(id, next) {
    var field = $('#GanttJson');
    if (!field.length) return;
    var data;
    try {
      data = JSON.parse(field.val() || '[]');
    } catch (e) {
      throw new Error('保存後のガントデータ更新に失敗しました: ' + e.message);
    }
    var found = false;
    data.forEach(function (row) {
      if (Number(row.Id) !== Number(id)) return;
      row.StartTime = next.StartTime;
      row.CompletionTime = next.CompletionTime;
      row.DisplayCompletionTime = next.CompletionTime;
      found = true;
    });
    if (!found) {
      throw new Error('保存後のガントデータ更新対象が見つかりません: ' + id);
    }
    field.val(JSON.stringify(data));
  }

  // Pleasanter のクライアント API でレコード日付を更新する。
  // 失敗時はフォールバック保存をせず、API 応答をそのままエラー表示する。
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

  // MARK: 補助 UI の CSS と固定 DOM

  // ドラッグ線、ホバー日付、編集モーダルなど、このスクリプトが追加する UI の CSS を一度だけ注入する。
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

  // ドラッグ中の縦線・ツールチップと、空白ホバー時の日付ガイドを一度だけ配置する。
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

  // 編集用 iframe モーダルを一度だけ生成する。
  // iframe 内の load イベントで保存完了検知を仕込む。
  function ensureEditModal() {
    ensureStyle();
    if ($('#' + SCRIPT_ID + '-modal').length) return;
    $('body').append($('<div/>', { id: SCRIPT_ID + '-backdrop' }));
    var modal = $('<div/>', { id: SCRIPT_ID + '-modal' });
    var head = $('<div/>', { id: SCRIPT_ID + '-modal-head' });
    head.append($('<span/>', { id: SCRIPT_ID + '-modal-title', text: 'タスク編集' }));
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

  // MARK: iframe 編集モーダルと保存完了検知

  // 編集と新規作成で同じ iframe モーダルを使う。
  // URL は呼び出し元で確定済みのものだけを渡し、この関数では推測しない。
  function openItemModal(url, title) {
    ensureEditModal();
    pendingIframeSave = false;
    stopIframeSavePoll();
    $('#' + SCRIPT_ID + '-modal-title').text(title || 'タスク編集');
    $('#' + SCRIPT_ID + '-iframe').attr('title', title || 'タスク編集').attr('src', url);
    $('#' + SCRIPT_ID + '-backdrop').show();
    $('#' + SCRIPT_ID + '-modal').show();
  }

  // 対象レコードの標準編集画面を iframe で開く。
  // 新しい編集開始時は、前回の保存待ち状態とポーリングを必ず破棄する。
  function openEditModal(id) {
    openItemModal(EDIT_PATH_PREFIX + id, 'タスク編集');
  }

  // URL を同一オリジンのパスへ正規化する。
  // 外部サイトを iframe で開く挙動は入れず、異なるオリジンなら明示的に失敗させる。
  function normalizeSameOriginPath(rawUrl) {
    var anchor = document.createElement('a');
    anchor.href = rawUrl;
    var targetOrigin = anchor.protocol + '//' + anchor.host;
    var currentOrigin = window.location.protocol + '//' + window.location.host;
    if (targetOrigin !== currentOrigin) {
      throw new Error('外部URLの新規作成画面は開けません: ' + rawUrl);
    }
    return anchor.pathname + anchor.search + anchor.hash;
  }

  // href や data 属性などから取得した URL が、新規作成画面として使えるかを検証する。
  function normalizeCreateUrl(rawUrl) {
    if (!rawUrl || /^#|^javascript:/i.test(String(rawUrl))) return null;
    var url = normalizeSameOriginPath(rawUrl);
    if (!CREATE_URL_PATTERN.test(url)) return null;
    return url;
  }

  // ボタン・リンクの文字や属性から、新規作成コマンドらしさを判定する。
  // 保存・更新系は iframe 内でも親画面でも別処理なので除外する。
  function createCommandText(control) {
    return String(
      control.textContent ||
      control.value ||
      control.title ||
      control.getAttribute('aria-label') ||
      control.id ||
      control.name ||
      control.className ||
      ''
    );
  }

  function hasCreateCommandText(control) {
    var text = createCommandText(control);
    return CREATE_TEXT_PATTERN.test(text) && !CREATE_TEXT_EXCLUDE_PATTERN.test(text);
  }

  // onclick へ直書きされた遷移 URL があれば取り出す。
  // URL が読めない onclick は推測せず、呼び出し側で失敗表示にする。
  function createUrlFromOnclick(control) {
    var onclick = control.getAttribute && control.getAttribute('onclick');
    if (!onclick) return null;
    var match = onclick.match(/['"]([^'"]*\/items[^'"]*(?:new|create)[^'"]*)['"]/i) ||
      onclick.match(/['"]([^'"]*(?:new|create)[^'"]*\/items[^'"]*)['"]/i);
    return match ? match[1] : null;
  }

  // 標準の新規作成コマンドが持つ URL を取得する。
  // 取れない場合は URL を作らない。間違ったサイトへ作成する方が危険なため。
  function resolveCreateUrl(control) {
    var candidates = [
      control.getAttribute && control.getAttribute('href'),
      control.getAttribute && control.getAttribute('data-url'),
      control.getAttribute && control.getAttribute('data-href'),
      control.getAttribute && control.getAttribute('data-action'),
      createUrlFromOnclick(control)
    ];
    var form = control.form || (control.closest && control.closest('form'));
    if (form && (!form.method || String(form.method).toLowerCase() === 'get')) {
      candidates.push(form.getAttribute('action'));
    }
    for (var i = 0; i < candidates.length; i += 1) {
      var normalized = normalizeCreateUrl(candidates[i]);
      if (normalized) return normalized;
    }
    return null;
  }

  // 新規作成コマンドとして扱う範囲を絞る。
  // URL を取得できない場合でも、この範囲なら画面遷移させずエラーにする。
  function isLikelyCreateCommand(control) {
    if (!hasCreateCommandText(control)) return false;
    if (control.getAttribute && normalizeCreateUrl(control.getAttribute('href'))) return true;
    if (/New|Create|Add|新規|追加|作成/i.test(String(control.id || control.name || control.className || ''))) return true;
    return !!(control.closest && control.closest('#MainCommands,#GanttCommands,#ViewModeContainer,#Commands,.command-left,.command-right'));
  }

  // 親画面の新規作成操作を捕捉し、標準遷移の代わりに iframe モーダルで開く。
  function handleCreateCommandClick(ev) {
    var target = ev.target;
    var control = target && target.closest ? target.closest('a,button,input[type="button"],input[type="submit"]') : null;
    var modal = document.getElementById(SCRIPT_ID + '-modal');
    if (!control || (modal && modal.contains(control))) return;
    if (!isLikelyCreateCommand(control)) return;

    var url;
    try {
      url = resolveCreateUrl(control);
    } catch (e) {
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      showMessage('alert-error', e.message);
      return;
    }

    ev.preventDefault();
    ev.stopPropagation();
    if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();

    if (!url) {
      showMessage('alert-error', '新規作成画面のURLを取得できないため、画面遷移なしでは開けません。');
      return;
    }
    openItemModal(url, 'タスク新規作成');
  }

  // 編集モーダルを閉じる。
  // 既存挙動維持のため、保存有無にかかわらずページ全体を再読み込みする。
  function closeEditModal() {
    stopIframeSavePoll();
    $('#' + SCRIPT_ID + '-modal').hide();
    $('#' + SCRIPT_ID + '-backdrop').hide();
    $('#' + SCRIPT_ID + '-iframe').attr('src', 'about:blank');
    window.location.reload();
  }

  // iframe 保存完了検知のポーリングを停止する。
  // モーダルを閉じる時と、成功検知または最大試行到達時に呼ぶ。
  function stopIframeSavePoll() {
    if (iframeSavePollTimer) {
      clearInterval(iframeSavePollTimer);
      iframeSavePollTimer = null;
    }
  }

  // iframe 内でクリックされた要素が保存・更新系の操作かを文字列で判定する。
  // Pleasanter の環境差を吸収するため、表示文字・value・id・name を見る。
  function isSaveControl(target) {
    var control = target && target.closest ? target.closest('button,input[type="button"],input[type="submit"],a') : null;
    if (!control) return false;
    var text = String(control.textContent || control.value || control.id || control.name || '');
    return /保存|更新|作成|Update|Create|Save/i.test(text);
  }

  // iframe 内のメッセージ文面から保存成功を推定する。
  // エラー系の文言がある場合は成功扱いにしない。
  function iframeHasSaveSuccess(doc) {
    var text = doc && doc.body ? doc.body.innerText || '' : '';
    if (/失敗|エラー|不正|入力してください|必須|確認してください/.test(text)) return false;
    return /更新しました|保存しました|作成しました|完了しました/.test(text);
  }

  // 保存ボタン押下後の iframe を確認し、成功メッセージを見つけたら閉じて再読み込みする。
  // クロスオリジン等で iframe に触れない場合は自動検知を諦め、失敗を明示する。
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

  // iframe の保存成功を一定間隔で監視する。
  // 最大回数を超えた場合は黙って監視だけ止め、画面上の編集状態は残す。
  function startIframeSavePoll() {
    stopIframeSavePoll();
    var tries = 0;
    iframeSavePollTimer = setInterval(function () {
      tries += 1;
      if (maybeCloseAfterIframeSave() || tries >= IFRAME_SAVE_POLL_MAX_TRIES) stopIframeSavePoll();
    }, IFRAME_SAVE_POLL_INTERVAL_MS);
  }

  // iframe 読み込み完了時に、保存系クリックと submit を監視する。
  // 同じ iframe body に複数回リスナーを付けないよう dataset でガードする。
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

  // MARK: SVG 操作とガント座標計算

  // SVG 名前空間でノードを生成し、指定属性をまとめて付与する。
  function svgNode(name, attrs) {
    var node = document.createElementNS('http://www.w3.org/2000/svg', name);
    Object.keys(attrs).forEach(function (key) { node.setAttribute(key, attrs[key]); });
    return node;
  }

  // SVG 要素へ title を追加し、ブラウザ標準ツールチップで操作説明を出す。
  function appendTitle(node, text) {
    var title = svgNode('title', {});
    title.textContent = text;
    node.appendChild(title);
    return node;
  }

  // SVG 属性を数値として読む。存在しない・数値でない属性は null にして呼び出し側で無視する。
  function numericAttr(el, attr) {
    var value = parseFloat(el.getAttribute(attr) || '');
    return isFinite(value) ? value : null;
  }

  // Pleasanter 標準ガントの縦グリッド path から x 座標を取り出す。
  // 想定外の path 形式は null を返し、標準スケール計算側で明示的に失敗させる。
  function parseVerticalGridX(path) {
    var d = path.getAttribute('d') || '';
    var match = d.match(/^M(-?\d+(?:\.\d+)?),10L\1,/);
    return match ? Number(match[1]) : null;
  }

  // #GanttPeriod から表示期間の日数を取得する。
  // 日付保存計算に直結する値なので、取れない場合は推定せず例外にする。
  function ganttPeriod() {
    var raw = $('#GanttPeriod').text() || $('#GanttPeriod').val();
    var period = Number(raw);
    // レビュー観点: 期間が取れない状態でドラッグ日数を推定すると、誤った日付を保存するため明示的に止める。
    if (!isFinite(period) || period <= 0) {
      throw new Error('ガント期間が取得できません: ' + raw);
    }
    return period;
  }

  // SVG の縦グリッド座標から、ガント左端・右端・1日あたり幅を算出する。
  // DOM 仕様変更で座標が取れない場合は、見た目上の幅で代用せず処理を止める。
  function standardScale(period) {
    var xs = $('#Gantt path').toArray()
      .map(parseVerticalGridX)
      .filter(function (x) { return x !== null && isFinite(x); })
      .sort(function (a, b) { return a - b; });
    // レビュー観点: グリッド座標が取れない場合の幅フォールバックは禁止。日付保存に直結するため失敗を表示する。
    if (xs.length < 2) {
      throw new Error('ガントの縦グリッド座標が取得できないため、日付計算を中止しました。');
    }
    var left = xs[0];
    var right = xs[xs.length - 1];
    var width = right - left;
    if (!isFinite(width) || width <= 0) {
      throw new Error('ガントの縦グリッド幅が不正なため、日付計算を中止しました。');
    }
    var dayWidth = width / period;
    if (!isFinite(dayWidth) || dayWidth <= 0) {
      throw new Error('ガントの日幅が不正なため、日付計算を中止しました。');
    }
    return {
      left: left,
      right: right,
      width: width,
      dayWidth: dayWidth
    };
  }

  // ガント表示の基準日を Pleasanter 標準 hidden/input から読む。
  // 環境差に備えて #GanttMinDate を優先し、なければ #GanttStartDate を使う。
  function chartStartDate() {
    var value = $('#GanttMinDate').val() || $('#GanttStartDate').val();
    return value ? parseDate(value) : null;
  }

  // SVG 要素を x 方向へ平行移動する。
  // rect/text/line/circle 系属性と polyline/polygon の points を対象にする。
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

  // 各レコードのメインバーを探す。
  // 同じ data-id の rect が複数あるため、幅が最大の rect を操作対象として選ぶ。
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

  // ドラッグプレビューで同時に動かす、同じ data-id の SVG 要素一式を返す。
  function previewElements(id) {
    return $('#Gantt [data-id="' + id + '"]').toArray();
  }

  // ドラッグモードに応じて SVG 要素の見た目だけを移動・伸縮する。
  // API 保存前のプレビュー用であり、実データはここでは変更しない。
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

  // MARK: ガント上の補助ハンドルとホバーガイド

  // このスクリプトが生成した開始・終了ハンドルと編集ボタンだけを削除する。
  // Pleasanter 標準のガント要素は消さない。
  function clearGeneratedHandles() {
    $('#Gantt [data-codex-handle], #Gantt [data-codex-edit], #Gantt [data-codex-edit-icon]').remove();
  }

  // 月ガイド系の生成物を削除する。
  // 現状 ensureMonthGuide() はクリアのみで、月ガイドの再生成は行わない。
  function clearMonthGuide() {
    $('#Gantt [data-codex-month-line], #Gantt [data-codex-month-label]').remove();
    $('#' + SCRIPT_ID + '-month-guide').remove();
  }

  // 月ガイド表示の入口。
  // 旧実装の残骸を消すだけにして、既存の見た目を変えない。
  function ensureMonthGuide() {
    clearMonthGuide();
  }

  // ガント空白部分にマウスを置いた時、対応する日付を縦線とツールチップで表示する。
  // バー上ではドラッグ操作と競合するため非表示にする。
  function bindHoverDateGuide() {
    var body = $('#GanttBody');
    var svg = $('#Gantt');
    var line = $('#' + SCRIPT_ID + '-hover-line');
    var tip = $('#' + SCRIPT_ID + '-hover-tip');
    if (!body.length || !svg.length || !line.length || !tip.length) return;
    body.off('mousemove.' + SCRIPT_ID + ' mouseleave.' + SCRIPT_ID);
    body.on('mousemove.' + SCRIPT_ID, function (ev) {
      var period;
      var scale;
      var start;
      try {
        period = ganttPeriod();
        scale = standardScale(period);
        start = chartStartDate();
      } catch (e) {
        line.hide();
        tip.hide();
        // レビュー観点: mousemove で同じエラーを連発しない。初回だけ表示して、操作は止める。
        if (!body.data(SCRIPT_ID + '-hover-error-shown')) {
          body.data(SCRIPT_ID + '-hover-error-shown', '1');
          showMessage('alert-error', e.message);
        }
        return;
      }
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
      // マウス位置を最寄りの日数へ丸め、ガント左端からの日数として日付へ変換する。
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

  // 各バーに開始ハンドル・終了ハンドル・編集ボタンを SVG として追加する。
  // 既存の色・寸法は変えず、操作可能領域だけを重ねている。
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
      // レビュー観点: 再バインド時に同じ title が増殖しないよう、既存の title を再利用する。
      var existingTitle = Array.prototype.slice.call(bar.childNodes).filter(function (node) {
        return node.nodeName && node.nodeName.toLowerCase() === 'title';
      })[0];
      if (existingTitle) {
        existingTitle.textContent = 'バー本体をドラッグ: 期間移動 / 左右端: 開始日・完了日変更 / 編集ボタンまたはダブルクリック: 編集';
      } else {
        appendTitle(bar, 'バー本体をドラッグ: 期間移動 / 左右端: 開始日・完了日変更 / 編集ボタンまたはダブルクリック: 編集');
      }
      // 短いバーに左右ハンドルを出すと本体ドラッグを阻害するため、一定幅以上のみ表示する。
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

  // MARK: Pleasanter 標準再描画への追従

  // ガント DOM の監視を停止する。bindGantt() 中は自分の DOM 追加で監視が発火しないよう一度止める。
  function stopGanttObserver() {
    if (ganttObserver) {
      ganttObserver.disconnect();
      ganttObserver = null;
    }
  }

  // ガント補助 UI の再バインドをデバウンスする。
  // AJAX・リサイズ・DOM差し替えが連続しても bindGantt() を必要以上に呼ばない。
  function scheduleBindGantt() {
    if (isBindingGantt) return;
    if (ganttRefreshTimer) clearTimeout(ganttRefreshTimer);
    ganttRefreshTimer = window.setTimeout(function () {
      ganttRefreshTimer = null;
      bindGantt();
    }, REDRAW_DEBOUNCE_MS);
  }

  // Pleasanter 標準ガントが DOM を差し替えたら補助 UI を張り直す。
  // 自分が追加した補助要素の増減は監視対象から除外する。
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

  // Pleasanter 標準の redraw 契機に追従するイベントを一度だけ登録する。
  // ajaxComplete、画面リサイズ、表示切替・左右移動コマンドを拾う。
  function bindStandardRedrawEvents() {
    if (document.body.dataset.codexGanttRedrawBound) return;
    document.body.dataset.codexGanttRedrawBound = '1';
    document.addEventListener('click', handleCreateCommandClick, true);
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

  // MARK: ガント初期化とドラッグ操作本体

  // ガント DOM に補助 UI とイベントを張る中心処理。
  // Pleasanter の再描画後にも繰り返し呼ばれるため、各バインドは dataset で多重登録を避ける。
  function bindGantt() {
    stopGanttObserver();
    isBindingGantt = true;

    try {
      // 固定 UI と標準 redraw 追従イベントを先に用意する。
      ensureDragHelpers();
      ensureEditModal();
      bindStandardRedrawEvents();

      // #GanttJson を id で引ける形にして、SVG data-id と日付データを結び付ける。
      var data = rows();
      var byId = {};
      data.forEach(function (row) { byId[row.Id] = row; });
      var svg = document.getElementById('Gantt');
      if (!svg || !data.length) return;

      // 日付保存計算に必要な期間・座標系を検証する。
      // ここで失敗した場合、ドラッグ保存イベントは登録しない。
      var period;
      var scale;
      try {
        period = ganttPeriod();
        scale = standardScale(period);
      } catch (e) {
        showMessage('alert-error', e.message);
        return;
      }
      var width = Math.max(scale.right, scale.width);
      // レビュー観点: standardScale() で検証済みの日幅をそのまま使う。1px 未満を 1px に丸めると保存日付がずれる。
      var dayWidth = scale.dayWidth;
      var bodyBox = $('#GanttBody').get(0).getBoundingClientRect();
      var selected = findMainBars();
      // 既存補助 UI を作り直し、標準ガントの最新 DOM 位置に合わせる。
      ensureMonthGuide();
      bindHoverDateGuide();
      addVisibleHandles();

      // SVG 上の編集ボタンはクリックで iframe 編集モーダルを開く。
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

      // data-id を持つガント要素へ、ダブルクリック編集・クリック抑止・ドラッグ操作を付与する。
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

      // Pleasanter 標準のクリック挙動と競合しないよう、バークリックはここで止める。
      // 編集ボタン自体は専用ハンドラを使うため除外する。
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

        // ドラッグ日数から保存予定の StartTime / CompletionTime を計算する。
        // move は両端を同じだけ移動、start/end は片側だけを変更する。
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

        // SVG 上のプレビュー位置を差分適用する。
        // 累積誤差を避けるため、前回適用済み dx との差分だけ動かす。
        function setPreview(dx) {
          var delta = dx - appliedPreviewDx;
          if (!delta) return;
          moving.forEach(function (node) { resizeElement(node, delta, mode); });
          appliedPreviewDx = dx;
        }

        // マウス位置を日幅へスナップし、縦線・ツールチップ・SVGプレビューを更新する。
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
        // mouseup でプレビューを確定し、日付検証後に API 保存する。
        // 保存失敗時はプレビューだけ元に戻し、データは変更しない。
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
            // 開始日が完了日を超える保存は Pleasanter へ送らず、この場で止める。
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
              // API 保存に成功した時点で、手元の JSON とメモリ上の行データも同じ日付へ揃える。
              original.StartTime = next.StartTime;
              original.CompletionTime = next.CompletionTime;
              original.DisplayCompletionTime = next.CompletionTime;
              try {
                updateGanttJsonRecord(id, next);
              } catch (e) {
                showMessage('alert-error', e.message);
                return;
              }
              window.setTimeout(scheduleBindGantt, DRAG_SAVE_REBIND_MS);
            },
            fail: function () {
              // API 失敗時は画面上の一時プレビューを元の位置へ戻す。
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
      // 途中 return や例外があっても監視状態は必ず戻す。
      isBindingGantt = false;
      window.setTimeout(observeGanttChanges, 0);
    }
  }

  // MARK: Pleasanter イベントへの接続

  // 既存の on_gantt_load を壊さず後続で bindGantt() を実行する。
  var original = $p.events.on_gantt_load;
  $p.events.on_gantt_load = function () {
    if (typeof original === 'function') original.apply(this, arguments);
    setTimeout(bindGantt, 0);
  };
  $(bindGantt);
}());
