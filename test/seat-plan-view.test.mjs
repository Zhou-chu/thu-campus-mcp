import assert from "node:assert/strict";
import { test } from "node:test";
import { anchoredScroll, groupSeats } from "../webui/seat-view.js";

test("座位图：相邻座位按几何聚成同一组，孤立座位不强行合并", () => {
  const positions = [
    { id: 1, x: 10, y: 10, width: 2, height: 4 },
    { id: 2, x: 13, y: 10, width: 2, height: 4 },
    { id: 3, x: 16, y: 10, width: 2, height: 4 },
    { id: 4, x: 60, y: 10, width: 2, height: 4 },
    { id: 5, x: 10, y: 40, width: 2, height: 4 },
  ];
  const groups = groupSeats(positions);
  assert.equal(groups.length, 1, "只有左侧那一排是相邻组");
  assert.deepEqual(groups[0].seats.map(seat => seat.id), [1, 2, 3]);
  assert.equal(groups[0].x, 10);
  assert.equal(groups[0].width, 8);
});

test("座位图：不同行的座位不会被并成一组", () => {
  const groups = groupSeats([
    { id: 1, x: 10, y: 10, width: 2, height: 4 },
    { id: 2, x: 13, y: 30, width: 2, height: 4 },
  ]);
  assert.deepEqual(groups, []);
});

test("座位图：Ctrl+滚轮缩放以光标为中心，锚点图形不移动", () => {
  // 光标在视口 (200,150)，滚动位置 (100,50)，2x → 2.25x
  const result = anchoredScroll({ scrollLeft: 100, scrollTop: 50, originX: 200, originY: 150, fromZoom: 2, toZoom: 2.25 });
  const ratio = 2.25 / 2;
  // 光标下的内容坐标 * 新倍率 - 光标位置 == 新滚动位置
  const contentX = (100 + 200) / 2;
  const contentY = (50 + 150) / 2;
  assert.equal(Math.round(contentX * 2.25 - 200), Math.round(result.left));
  assert.equal(Math.round(contentY * 2.25 - 150), Math.round(result.top));
  assert.ok(result.left > 100 && result.top > 50, "放大后滚动位置应增加，保持光标下的点不动");
  assert.equal(ratio, 1.125);
});
