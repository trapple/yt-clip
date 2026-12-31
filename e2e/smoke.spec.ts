import { chromium, expect, test, type BrowserContext } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_PATH = fileURLToPath(new URL("../dist", import.meta.url));

/** 短く安定した公開動画。広告が挟まると録画に混入するため失敗しうる */
const TEST_VIDEO = "https://www.youtube.com/watch?v=aqz-KE-bpKQ";

let context: BrowserContext;
let userDataDir: string;
let extensionId: string;

test.beforeAll(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), "yt-clip-e2e-"));
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      "--autoplay-policy=no-user-gesture-required",
    ],
    // ブラウザ起動が固まったまま待ち続けないようにする
    timeout: 60_000,
  });

  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 30_000 }));
  extensionId = new URL(worker.url()).host;
});

test.afterAll(async () => {
  await context?.close();
  await rm(userDataDir, { recursive: true, force: true });
});

test("拡張がロードされ service worker が起動する", () => {
  expect(extensionId).toMatch(/^[a-z]{32}$/);
});

test("YouTube の再生画面に IN/OUT UI が注入される", async () => {
  const page = await context.newPage();
  await page.goto(TEST_VIDEO, { waitUntil: "domcontentloaded", timeout: 60_000 });

  const bar = page.locator("#yt-clip-bar");
  await expect(bar).toBeVisible({ timeout: 30_000 });
  await expect(bar.getByRole("button", { name: "IN" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "OUT" })).toBeVisible();

  await page.close();
});

test("IN を指定するとページ内で録画を始められる", async () => {
  const page = await context.newPage();
  await page.goto(TEST_VIDEO, { waitUntil: "domcontentloaded", timeout: 60_000 });

  const bar = page.locator("#yt-clip-bar");
  await expect(bar).toBeVisible({ timeout: 30_000 });

  // バーの表示とタイトルの読み込みは別々に進む。バーはプレイヤーのコントロールが
  // 出た時点で挿入されるが、IN を押すと読まれる動画タイトルはもう少し後に埋まる。
  // 待たずに押すとメタ情報を取れず「操作できませんでした」で終わる
  await expect(
    page.locator("h1.ytd-watch-metadata yt-formatted-string"),
  ).not.toBeEmpty({ timeout: 30_000 });

  /** 再生位置を動かす。UI 操作ではシークバーの精度が出ないため直接指定する */
  const seek = (sec: number) =>
    page.evaluate((target: number) => {
      const video = document.querySelector<HTMLVideoElement>(
        "video.html5-main-video",
      );
      if (video === null) throw new Error("video 要素が見つかりません");
      video.currentTime = target;
    }, sec);

  // IN を押すと既定 15 秒の範囲ができる
  await seek(5);
  await bar.getByRole("button", { name: "IN" }).click();

  await expect(page.locator("#yt-clip-bar-status")).toHaveText(
    "0:05 〜 0:20 (15秒)",
  );

  // 操作はページ内で完結する。録画はここから始められる
  await expect(bar.getByRole("button", { name: "● 録画" })).toBeEnabled();

  // popup は状態の表示と、オン / オフ・設定を持つ。切り抜きの操作は持たない
  const popup = await context.newPage();
  await popup.goto(
    `chrome-extension://${extensionId}/src/popup/popup.html`,
    { timeout: 30_000 },
  );
  await expect(popup.locator("#message")).toHaveText(
    "0:05 〜 0:20 (15秒) を録画できます",
  );
  await expect(popup.getByRole("button")).toHaveText(["保存"]);

  // オフにすると YouTube のページから消え、戻すと読み込み直さずに範囲ごと戻る
  const ours = page.locator("[id^='yt-clip']");
  await popup.getByRole("switch").uncheck();
  await expect(ours).toHaveCount(0);
  await expect(popup.locator("#message")).toContainText("オフです");
  await popup.getByRole("switch").check();
  await expect(page.locator("#yt-clip-bar-status")).toHaveText(
    "0:05 〜 0:20 (15秒)",
  );

  // popup で保存した設定が、開いたままのタブに効く (保存すると popup は閉じる)
  const closed = popup.waitForEvent("close");
  await popup.getByLabel("モード").selectOption("edit");
  await popup.getByRole("button", { name: "保存" }).click();
  await closed;
  await expect(bar.getByRole("button", { name: "＋ 区間を追加" })).toBeVisible();

  // ここから先 (実際の録画) は自動化していない。録画は実時間かかるうえ、
  // 生成された動画の中身 (音声トラックの有無・解像度など) は目や耳で確認
  // するしかない。録画以降は docs/manual-check.md の手動確認で担保する。

  await page.close();
});
