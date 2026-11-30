const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });

/**
 * 相邻座位分组：只依据坐标做几何聚类（同一行 y 重叠、横向间隙不超过半个座位），
 * 用来给“同一排/同一张长桌”的座位画一个底衬。不推断官网没有给的桌号与朝向。
 */
export function groupSeats(positions, { gapRatio = 0.6 } = {}) {
  const rows = [];
  for (const seat of [...positions].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.find(entry => Math.abs(entry.y - seat.y) <= Math.min(entry.height, seat.height) * 0.5);
    if (row) {
      row.seats.push(seat);
      row.y = Math.min(row.y, seat.y);
      row.height = Math.max(row.height, seat.height);
    } else {
      rows.push({ y: seat.y, height: seat.height, seats: [seat] });
    }
  }
  const groups = [];
  for (const row of rows) {
    const sorted = row.seats.sort((a, b) => a.x - b.x);
    let current = null;
    for (const seat of sorted) {
      const minGap = Math.min(seat.width, row.height) * gapRatio;
      if (current && seat.x - (current.x + current.width) <= minGap) {
        current.seats.push(seat);
        current.x = Math.min(current.x, seat.x);
        current.width = Math.max(current.x + current.width, seat.x + seat.width) - current.x;
        current.y = Math.min(current.y, seat.y);
        current.height = Math.max(current.y + current.height, seat.y + seat.height) - current.y;
      } else {
        current = { x: seat.x, y: seat.y, width: seat.width, height: seat.height, seats: [seat] };
        groups.push(current);
      }
    }
  }
  return groups.filter(group => group.seats.length > 1);
}

/**
 * 以视口某点为中心缩放：返回新的滚动位置，保证光标下的那个图形点不动。
 * 纯函数，便于单测。
 */
export function anchoredScroll({ scrollLeft, scrollTop, originX, originY, fromZoom, toZoom }) {
  const ratio = toZoom / fromZoom;
  return {
    left: (scrollLeft + originX) * ratio - originX,
    top: (scrollTop + originY) * ratio - originY,
  };
}

function drawSeatPlan(seats, makeButton, el, zoom = 1, zones = []) {
  const positioned = seats.filter(seat => seat.position);
  if (!positioned.length) return null;
  const positions = positioned.map(seat => seat.position);
  const minX = Math.min(...positions.map(p => p.x));
  const minY = Math.min(...positions.map(p => p.y));
  const width = Math.max(...positions.map(p => p.x + p.width)) - minX;
  const height = Math.max(...positions.map(p => p.y + p.height)) - minY;
  // Scale the two axes from the measured seats—not the viewport—so touch targets remain usable.
  const sx = 64 / Math.min(...positions.map(p => p.width));
  const sy = 54 / Math.min(...positions.map(p => p.height));
  const baseWidth = width * sx + 24;
  const baseHeight = height * sy + 24;
  const plan = el("div", { class: "seat-plan", role: "group", "aria-label": "座位分布图" });
  plan.style.width = baseWidth + "px";
  plan.style.height = baseHeight + "px";
  plan.style.transform = "scale(" + zoom + ")";
  plan.style.transformOrigin = "top left";
  // 官网的分区多边形（真实数据）：先画成底衬并标注名称，同一片的座位自然成组。
  for (const zone of zones) {
    if (!zone || !Number.isFinite(zone.x) || !Number.isFinite(zone.y)) continue;
    const box = el("div", { class: "seat-zone", "aria-hidden": "true" });
    box.style.left = ((zone.x - minX) * sx + 8) + "px";
    box.style.top = ((zone.y - minY) * sy + 8) + "px";
    box.style.width = Math.max(8, zone.width * sx) + "px";
    box.style.height = Math.max(8, zone.height * sy) + "px";
    if (zone.name) box.append(el("span", { class: "seat-zone-name", text: zone.name }));
    plan.append(box);
  }
  for (const [index, group] of groupSeats(positions).entries()) {
    const desk = el("div", { class: "seat-desk", "aria-hidden": "true", title: "相邻座位组 " + (index + 1) });
    desk.style.left = ((group.x - minX) * sx + 4) + "px";
    desk.style.top = ((group.y - minY) * sy + 4) + "px";
    desk.style.width = (group.width * sx + 16) + "px";
    desk.style.height = (group.height * sy + 16) + "px";
    plan.append(desk);
  }
  for (const seat of positioned) {
    const p = seat.position;
    const button = makeButton(seat, true);
    button.style.left = ((p.x - minX) * sx + 12) + "px";
    button.style.top = ((p.y - minY) * sy + 12) + "px";
    plan.append(button);
  }
  const scaler = el("div", { class: "seat-plan-scaler" }, [plan]);
  scaler.style.width = Math.ceil(baseWidth * zoom) + "px";
  scaler.style.height = Math.ceil(baseHeight * zoom) + "px";
  const frame = el("div", { class: "seat-plan-frame", tabIndex: 0, "aria-label": "可滚动的座位分布图，可用缩放按钮；Ctrl+滚轮以光标为中心缩放" }, [scaler]);
  frame.addEventListener("wheel", event => {
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const rect = frame.getBoundingClientRect();
    const originX = event.clientX - rect.left;
    const originY = event.clientY - rect.top;
    const next = Math.min(3, Math.max(0.25, Math.round((zoom + (event.deltaY < 0 ? 0.25 : -0.25)) * 100) / 100));
    if (next === zoom) return;
    const anchored = anchoredScroll({ scrollLeft: frame.scrollLeft, scrollTop: frame.scrollTop, originX, originY, fromZoom: zoom, toZoom: next });
    frame.dataset.pendingZoom = String(next);
    frame.dataset.pendingScrollLeft = String(Math.max(0, anchored.left));
    frame.dataset.pendingScrollTop = String(Math.max(0, anchored.top));
    frame.dispatchEvent(new CustomEvent("seat-zoom", { bubbles: true, detail: { zoom: next } }));
  });
  return frame;
}

export function createSeatView({ el, api }) {
  const state = {
    libraries: [], floors: [], areas: [], seats: [], zones: [],
    library: null, floor: null, area: null, seat: null,
    date: today(), days: [], segment: null, segments: [], loading: false, error: "", notice: "", loaded: false, display: "map", queryWindow: null, request: 0, zoom: 1, zoomFit: true, reserveBusy: false,
    bookings: [], bookingsLoading: false, bookingsLoaded: false, bookingsError: "", cancelTarget: null, cancelBusy: false,
  };

  return function seatPage() {
    const wrap = el("div", { class: "stack seat-page" });
    const header = el("div", { class: "page-header" });
    const panel = el("div", { class: "seat-panel" });
    wrap.append(header, panel);

    const chips = (items, active, label, onPick) => {
      const group = el("div", { class: "seat-chips", role: "group", "aria-label": label });
      for (const item of items) {
        const isActive = Boolean(active && item.id === active.id);
        group.append(el("button", {
          class: "seat-chip",
          type: "button",
          dataset: { active: String(isActive) },
          "aria-pressed": String(isActive),
          text: item.name,
          onclick: () => onPick(item),
        }));
      }
      return group;
    };

    const seatGrid = () => {
      if (state.loading) return el("p", { class: "seat-empty", text: "正在读取座位…" });
      if (state.error) {
        const box = el("div", { class: "seat-empty" }, [el("span", { text: state.error })]);
        if (/登录/.test(state.error)) {
          box.append(el("button", { class: "seat-chip", type: "button", text: "打开登录窗口", onclick: () => { void openLogin(); } }));
        }
        return box;
      }
      if (!state.seats.length) return el("p", { class: "seat-empty", text: state.area ? "该分区当前没有可约座位。" : "先选择分区。" });
      const count = state.seats.filter(seat => seat.available === true).length;
      const hasMap = state.seats.some(seat => seat.position);
      const usingMap = hasMap && state.display === "map";
      const selection = el("div", { class: "seat-selection" });
      const display = el("div", { class: "seat-results" });
      function updateSelection() {
        selection.replaceChildren();
        const block = confirmBlock();
        if (block) selection.append(block);
      }
      function pickSeat(seat) {
        if (!seat.available) return;
        state.seat = seat;
        state.notice = "";
        panel.querySelector(".seat-notice")?.remove();
        for (const button of display.querySelectorAll(".seat")) {
          const active = button.dataset.seatId === String(seat.id);
          button.dataset.active = String(active);
          button.setAttribute("aria-pressed", String(active));
        }
        updateSelection();
      }
      const makeButton = (seat, onMap = false) => {
        const status = seat.available ? "可预约" : seat.statusLabel || "不可预约";
        const active = seat.id === state.seat?.id;
        return el("button", {
          class: "seat", type: "button", disabled: !seat.available,
          dataset: { seatId: String(seat.id), open: String(seat.available), active: String(active) },
          "aria-pressed": String(active), "aria-label": seat.name + "，" + status,
          title: seat.name + " · " + status,
          onclick: () => pickSeat(seat),
        }, [el("span", { text: seat.name }), el("span", { class: "seat-status", text: onMap && seat.available ? "可选" : status })]);
      };
      const key = el("div", { class: "seat-key", role: "status" }, [
        el("span", { dataset: { open: "true" }, text: `可预约 ${count}` }),
        el("span", { dataset: { open: "false" }, text: `不可预约 ${state.seats.length - count}` }),
      ]);
      const controlBar = el("div", { class: "seat-result-bar" }, [key]);
      if (state.queryWindow) controlBar.append(el("span", { class: "seat-window", text: state.queryWindow.start + "–" + state.queryWindow.end + "（北京时间）" }));
      if (hasMap) controlBar.append(el("div", { class: "seat-view-switch", role: "group", "aria-label": "座位显示方式" }, [
        ["map", "分布图"], ["list", "列表"],
      ].map(([mode, label]) => el("button", { class: "ghost", type: "button", text: label, "aria-pressed": String(state.display === mode),
        onclick: () => { state.display = mode; render(); panel.querySelector('.seat-view-switch [aria-pressed="true"]')?.focus(); },
      }))));
      if (usingMap) {
        const zoomOut = el("button", { class: "ghost", type: "button", text: "－", "aria-label": "缩小座位图", disabled: state.zoom <= 0.25,
          onclick: () => { state.zoomFit = false; state.zoom = Math.max(0.25, Math.round((state.zoom - 0.25) * 100) / 100); render(); } });
        const zoomIn = el("button", { class: "ghost", type: "button", text: "＋", "aria-label": "放大座位图", disabled: state.zoom >= 3,
          onclick: () => { state.zoomFit = false; state.zoom = Math.min(3, Math.round((state.zoom + 0.25) * 100) / 100); render(); } });
        controlBar.append(el("div", { class: "seat-zoom", role: "group", "aria-label": "座位图缩放" }, [
          zoomOut,
          el("span", { class: "seat-zoom-value", role: "status", text: Math.round(state.zoom * 100) + "%" }),
          zoomIn,
          el("button", { class: "ghost", type: "button", text: "适应", "aria-label": "缩放到刚好显示整张座位图",
            onclick: () => { state.zoomFit = true; render(); } }),
          el("button", { class: "ghost", type: "button", text: "重置", disabled: state.zoom === 1,
            onclick: () => { state.zoomFit = false; state.zoom = 1; render(); } }),
        ]));
        const planFrame = drawSeatPlan(state.seats, makeButton, el, state.zoom, state.zones);
        if (planFrame) {
          planFrame.addEventListener("seat-zoom", event => {
            const next = Number(event.detail?.zoom);
            if (!Number.isFinite(next) || next === state.zoom) return;
            const left = Number(planFrame.dataset.pendingScrollLeft || 0);
            const top = Number(planFrame.dataset.pendingScrollTop || 0);
            state.zoomFit = false;
            state.zoom = Math.min(3, Math.max(0.25, next));
            render();
            // 重绘后把滚动位置放回去，视觉上就是“以光标为中心放大/缩小”。
            requestAnimationFrame(() => {
              const frame = display.querySelector(".seat-plan-frame");
              if (frame) { frame.scrollLeft = left; frame.scrollTop = top; }
            });
          });
          display.append(planFrame);
        }
        // 首次或换分区后自动缩放到整张图能放进容器：即使 100% 也放不下，也不该让用户自己找。
        if (state.zoomFit) {
          const frame = display.querySelector(".seat-plan-frame");
          const plan = display.querySelector(".seat-plan");
          if (frame && plan) requestAnimationFrame(() => {
            const ratio = Math.min(
              1,
              (frame.clientWidth - 2) / Math.max(1, plan.offsetWidth),
              (frame.clientHeight - 2) / Math.max(1, plan.offsetHeight),
            );
            const next = Math.min(1, Math.max(0.25, Math.round(ratio * 100) / 100));
            state.zoomFit = false;
            if (frame.clientWidth && plan.offsetWidth && Math.abs(next - state.zoom) > 0.01) state.zoom = next;
            render();
          });
        }
      }
      const listed = usingMap ? state.seats.filter(seat => !seat.position) : state.seats;
      if (listed.length) {
        if (usingMap) display.append(el("h4", { class: "seat-label", text: "无位置数据的座位" }));
        display.append(el("div", { class: "seat-grid" }, listed.map(seat => makeButton(seat))));
      }
      updateSelection();
      return el("div", { class: "stack seat-results-section" }, [controlBar, selection, display]);
    };

    const confirmBlock = () => {
      if (!state.seat) return null;
      const line = [state.library?.name, state.floor?.name, state.area?.name, state.seat.name, state.date, [state.seat.begin, state.seat.end].filter(Boolean).join("-")]
        .filter(Boolean).join(" · ");
      return el("div", { class: "seat-confirm" }, [
        el("p", { class: "seat-confirm-line", text: line }),
        el("button", {
          class: "seat-confirm-button", type: "button",
          text: state.reserveBusy ? "提交中…" : "预约此座位",
          disabled: state.reserveBusy,
          onclick: () => { void submitReserve(); },
        }),
      ]);
    };

    function render() {
      header.replaceChildren(
        el("h2", { text: "座位预约" }),
        el("div", { class: "seat-actions" }, [
          el("button", { class: "ghost", type: "button", text: state.loading ? "读取中…" : "刷新", disabled: state.loading, onclick: () => { void (state.area ? state.days.length ? loadSeats() : loadSegments() : state.floor ? loadAreas() : state.library ? loadFloors() : loadLibraries()); } }),
        ]),
      );
      const children = [];
      children.push(el("h3", { class: "seat-label", text: "馆区" }));
      children.push(state.libraries.length
        ? chips(state.libraries, state.library, "馆区", item => { state.library = item; void loadFloors(); })
        : el("p", { class: "seat-empty", text: state.loading ? "正在读取馆区…" : state.error || "暂无馆区。" }));
      children.push(el("h3", { class: "seat-label", text: "楼层" }));
      children.push(state.floors.length
        ? chips(state.floors, state.floor, "楼层", item => { state.floor = item; void loadAreas(); })
        : el("p", { class: "seat-empty", text: state.library ? "该馆区没有可读楼层。" : "先选择馆区。" }));
      children.push(el("h3", { class: "seat-label", text: "分区" }));
      children.push(state.areas.length
        ? el("select", {
            class: "seat-select",
            "aria-label": "分区",
            onchange: event => {
              const picked = state.areas.find(item => String(item.id) === event.target.value);
              if (picked) { state.area = picked; void loadSegments(); }
            },
          }, state.areas.map(item => el("option", {
            value: String(item.id),
            text: item.name,
            selected: state.area !== null && item.id === state.area.id,
          })))
        : el("p", { class: "seat-empty", text: state.floor ? "该楼层没有分区。" : "先选择楼层。" }));
      children.push(el("h3", { class: "seat-label", text: "日期" }));
      const strip = el("div", { class: "seat-dates", role: "group", "aria-label": "日期" });
      const candidates = state.days;
      for (const value of candidates) {
        strip.append(el("button", {
          class: "seat-chip",
          type: "button",
          dataset: { active: String(value === state.date) },
          "aria-pressed": String(value === state.date),
          text: value.slice(5),
          onclick: () => { state.date = value; state.seat = null; state.segment = null; state.segments = []; state.notice = ""; void loadSeats(); },
        }));
      }
      children.push(candidates.length ? strip : el("p", { class: "seat-empty", text: state.area ? "未取得可预约日期。" : "先选择分区。" }));
      if (state.segments.length > 1) {
        children.push(el("h3", { class: "seat-label", text: "时段" }));
        children.push(chips(state.segments.map(item => ({ id: item.id, name: item.start + "–" + item.end })), state.segment ? { id: state.segment } : null, "时段", item => {
          state.segment = item.id;
          state.seat = null;
          void loadSeats(item.id);
        }));
      }
      children.push(el("h3", { class: "seat-label", text: "座位" }));
      children.push(seatGrid());
      if (state.notice) children.push(el("p", { class: "seat-notice", text: state.notice }));
      const bookingLabel = item => [item.title || "座位预约", item.start, item.end, item.status === 2 ? "已预约" : "状态码 " + item.status].filter(Boolean).join(" · ");
      const bookingBody = state.bookingsError
        ? el("p", { class: "seat-empty", text: state.bookingsError })
        : state.bookings.length
          ? el("ul", { class: "seat-bookings-list" }, state.bookings.map(item => {
              const active = state.cancelTarget === item.id;
              return el("li", {}, [
                el("span", { text: bookingLabel(item) }),
                el("button", {
                  class: "ghost danger",
                  type: "button",
                  text: active ? "取消中…" : "取消预约",
                  disabled: state.cancelBusy,
                  "aria-expanded": active ? "true" : "false",
                  onclick: () => { state.cancelTarget = active ? null : item.id; render(); },
                }),
              ]);
            }))
          : el("p", { class: "seat-empty", text: state.bookingsLoaded ? "没有预约记录。" : "读取后显示预约状态与历史。" });
      const target = state.bookings.find(item => item.id === state.cancelTarget);
      children.push(el("div", { class: "seat-bookings stack" }, [
        el("div", { class: "seat-result-bar" }, [
          el("h3", { class: "seat-label", text: "我的预约" }),
          el("button", { class: "ghost", type: "button", text: state.bookingsLoading ? "读取中…" : "读取预约记录", disabled: state.bookingsLoading, onclick: () => { void loadBookings(); } }),
        ]),
        bookingBody,
        target ? el("div", { class: "seat-confirm seat-cancel" }, [
          el("p", { class: "seat-confirm-line", text: "确认取消这条预约？" + bookingLabel(target) + "。取消后座位释放，无法撤销。" }),
          el("button", { class: "seat-chip ghost danger", type: "button", text: state.cancelBusy ? "取消中…" : "确认取消", disabled: state.cancelBusy, onclick: () => { void cancelBooking(); } }),
          el("button", { class: "ghost", type: "button", text: "保留", disabled: state.cancelBusy, onclick: () => { state.cancelTarget = null; render(); } }),
        ]) : null,
      ]));
      panel.replaceChildren(...children);
    }

    async function loadBookings() {
      state.bookingsLoading = true;
      state.bookingsError = "";
      render();
      try {
        const data = await api("/api/seat/bookings");
        state.bookings = Array.isArray(data.bookings) ? data.bookings : [];
        state.bookingsLoaded = true;
        if (state.cancelTarget !== null && !state.bookings.some(item => item.id === state.cancelTarget)) state.cancelTarget = null;
      } catch (error) {
        state.bookingsError = error?.code === "SEAT_LOGIN_REQUIRED" ? "需要先登录图书馆座位系统。" : "读取预约记录失败：" + (error?.message || "请稍后重试。");
      } finally {
        state.bookingsLoading = false;
        render();
      }
    }

    /**
     * 取消一条预约：先取一次性确认令牌再提交；结果不明时提示核对，不自动重发。
     * 提交期间禁用按钮，避免双击产生第二次写入。
     */
    async function cancelBooking() {
      const id = state.cancelTarget;
      if (state.cancelBusy || id === null) return;
      state.cancelBusy = true;
      state.notice = "";
      render();
      try {
        const prepared = await api("/api/seat/bookings/cancel/prepare", { method: "POST", body: { id } });
        await api("/api/seat/bookings/cancel", { method: "POST", headers: { "x-campus-approval": prepared.token }, body: { id } });
        state.cancelTarget = null;
        state.notice = "已取消预约 #" + id + "。";
      } catch (error) {
        state.cancelTarget = null;
        state.notice = error?.code === "SEAT_LOGIN_REQUIRED"
          ? "登录已过期，请重新登录后再取消。"
          : error?.code === "SEAT_CANCEL_UNKNOWN"
            ? "取消结果未确认，请点「读取预约记录」核对，不要立即重复取消。"
            : error?.code === "SEAT_CANCEL_FAILED"
              ? "取消没有生效：" + (error.message || "预约仍在。")
              : "取消失败：" + (error?.message || "请稍后重试。");
      } finally {
        state.cancelBusy = false;
        render();
        await loadBookings();
      }
    }

    async function openLogin() {
      try {
        await api("/api/tools/campus_browser_open", { method: "POST", body: { service: "seat" } });
        state.notice = "已打开登录窗口，登录后回来点刷新。";
      } catch {
        state.notice = "打开登录窗口失败，请稍后重试。";
      }
      render();
    }

    function beginRead() {
      const request = ++state.request;
      state.loading = true;
      state.seat = null;
      state.error = "";
      state.queryWindow = null;
      state.seats = [];
      state.zones = [];
      return request;
    }

    async function readScoped(path, apply, fallback) {
      const request = beginRead();
      render();
      try {
        const data = await api(path);
        if (request !== state.request) return false;
        apply(data);
        return true;
      } catch (error) {
        if (request !== state.request) return false;
        const hints = {
          SEAT_LOGIN_REQUIRED: "需要先登录图书馆座位系统。",
          SEAT_WINDOW_CLOSED: "系统开放预约时间为06:00-23:00（北京时间）。",
          SEAT_SEGMENT_INVALID: "这个分区的时段已变化，已重置筛选，请重新选座。",
          BROWSER_BUSY: "浏览器正被其它任务占用，请稍后重试。",
          SEAT_UNREACHABLE: "无法启动浏览器读取座位，请检查运行实例。",
          SEAT_LOGIN_UNCONFIRMED: "未能确认座位登录，请核对清华账号或到运行实例完成验证。",
          CAS_CAPTCHA_REQUIRED: "校方登录要求人工验证；远程访问时需在运行实例的电脑上完成。",
        };
        state.error = hints[error?.code] ?? (["SEAT_EMPTY", "ACCOUNT_NOT_CONFIGURED"].includes(error?.code) ? error.message : fallback);
        return false;
      } finally {
        if (request === state.request) { state.loading = false; render(); }
      }
    }

    async function loadLibraries() {
      state.loaded = true;
      const ok = await readScoped("/api/seat/libraries", data => {
        state.libraries = (Array.isArray(data.libraries) ? data.libraries : []).filter(item => item.valid !== false);
        state.library = state.libraries.find(item => item.id === 35) ?? state.libraries[0] ?? null;
      }, "暂时读不到馆区。");
      if (ok && state.library) await loadFloors();
    }

    async function loadFloors() {
      // 换馆区：旧的楼层/分区/时段/座位都失效，先清空，避免把旧 segment 带进新分区查询。
      Object.assign(state, { floors: [], areas: [], days: [], floor: null, area: null, segment: null, segments: [], seats: [], seat: null });
      if (!state.library) return;
      const ok = await readScoped("/api/seat/floors?library=" + state.library.id, data => {
        state.floors = (Array.isArray(data.floors) ? data.floors : []).filter(item => item.valid !== false);
        state.floor = state.floors[0] ?? null;
      }, "暂时读不到楼层。");
      if (ok && state.floor) await loadAreas();
    }

    async function loadAreas() {
      Object.assign(state, { areas: [], days: [], area: null, segment: null, segments: [], seats: [], seat: null });
      if (!state.floor) return;
      const ok = await readScoped("/api/seat/areas?floor=" + state.floor.id, data => {
        state.areas = (Array.isArray(data.areas) ? data.areas : []).filter(item => item.valid !== false && (item.total ?? 1) > 0);
        state.area = state.areas[0] ?? null;
      }, "暂时读不到分区。");
      if (ok && state.area) await loadSegments();
    }

    async function loadSegments() {
      // 换分区：旧的 segment 与座位属于上一个分区，必须先清掉。
      Object.assign(state, { days: [], segment: null, segments: [], seats: [], seat: null });
      if (!state.area) return;
      const ok = await readScoped("/api/seat/segments?section=" + state.area.id, data => {
        const segments = Array.isArray(data.segments) ? data.segments : [];
        state.days = [...new Set(segments.map(item => item.day))].filter(day => day >= today());
        if (state.days.length && !state.days.includes(state.date)) state.date = state.days[0];
      }, "暂时读不到预约日期。");
      if (ok && state.days.length) await loadSeats();
    }

    async function loadSeats(segmentId = state.segment) {
      if (!state.area || !state.days.includes(state.date)) return;
      const { id } = state.area;
      const date = state.date;
      const params = { section: id, date };
      if (segmentId) params.segment = String(segmentId);
      await readScoped("/api/seat/seats?" + new URLSearchParams(params), data => {
        if (data.sectionId !== id || data.date !== date) throw new Error("Seat scope mismatch");
        state.seats = Array.isArray(data.seats) ? data.seats : [];
        state.zones = Array.isArray(data.zones) ? data.zones : [];
        state.zoomFit = true;
        state.segments = Array.isArray(data.segments) ? data.segments : [];
        state.segment = data.segment?.id ?? segmentId ?? null;
        state.queryWindow = data.queryWindow ?? null;
      }, "暂时读不到座位。");
    }

    async function submitReserve() {
      if (!state.seat || state.reserveBusy) return;
      // 提交前冻结目标：按钮点下之后切换选区不会改变这次预约的座位/时段/日期。
      const target = {
        space: state.seat.id,
        segment: state.seat.segment,
        day: state.date,
        name: state.seat.name,
        begin: state.seat.begin,
        end: state.seat.end,
      };
      state.reserveBusy = true;
      state.notice = "";
      render();
      try {
        const body = { space: target.space, segment: target.segment, day: target.day };
        const prepared = await api("/api/seat/reserve/prepare", { method: "POST", body });
        const result = await api("/api/seat/reserve", { method: "POST", body: { ...body, confirmToken: prepared.token } });
        state.notice = result.ok
          ? `已提交预约：${target.name} ${target.day} ${[target.begin, target.end].filter(Boolean).join("-")}`
          : result.message || "预约未成功。";
        if (result.ok) await loadSeats();
      } catch (error) {
        const hints = {
          SEAT_LOGIN_REQUIRED: "登录已过期，请重新登录后再预约。",
          SEAT_ALREADY_BOOKED: "你在这个时段已有预约，先去「我的预约」取消后再试。",
          SEAT_WINDOW_CLOSED: "当前不在预约时段内（系统 23:00 截止），请在开放时间再试。",
          SEAT_TAKEN: "这个座位刚被占用了，换一个再试。",
          SEAT_SEGMENT_INVALID: "该时段已失效，刷新后重选。",
        };
        state.notice = hints[error?.code] ?? error?.message ?? "预约请求失败。";
      } finally {
        state.reserveBusy = false;
        render();
      }
    }

    render();
    if (!state.loaded) void loadLibraries();
    return wrap;
  };
}