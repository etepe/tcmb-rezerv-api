// M-001b gold-client offline birim testi (Faz 11b) — ağ gerektirmez.
// sessionMeanByDate: Yahoo saatlik barlardan İstanbul seansı (06–11 UTC) ortalaması.
// spliceGoldPrices: EVDS yayım gecikmesinde serinin sonuna yedek seriyi ORAN ZİNCİRİYLE ekleme.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionMeanByDate, spliceGoldPrices } from "../src/gold-client.ts";
import { computeFxFlow } from "../src/reserve-engine.ts";
import type { SwapPoint, WeeklyPoint } from "../src/types.ts";

const at = (iso: string, hourUtc: number): number => Math.floor(Date.parse(`${iso}T00:00:00Z`) / 1000) + hourUtc * 3600;

test("sessionMeanByDate: yalnız hafta içi 06:00–11:00 UTC bar başlangıçları ortalanır", () => {
  const ts = [
    at("2026-12-01", 5), // 08 TRT — seans öncesi, hariç
    at("2026-12-01", 6),
    at("2026-12-01", 8),
    at("2026-12-01", 10), // 10:00–11:00 UTC barı dahil
    at("2026-12-01", 11), // seans sonrası, hariç
    at("2026-12-01", 20), // NY kapanışı civarı, hariç
    at("2026-12-02", 7),
    at("2026-12-02", 9),
    at("2026-11-28", 8), // Cumartesi, hariç
  ];
  const cl: (number | null)[] = [9999, 4000, 4030, 4060, 9999, 9999, 4100, null, 9999];
  const m = sessionMeanByDate(ts, cl);
  assert.equal(m.size, 2);
  assert.ok(Math.abs(m.get("2026-12-01")! - 4030) < 1e-9, "(4000+4030+4060)/3");
  assert.equal(m.get("2026-12-02"), 4100, "null kapanış atlanır");
  assert.equal(m.has("2026-11-28"), false, "hafta sonu yok");
});

test("spliceGoldPrices: EVDS son gününden sonrası oran zinciri; seri içi ve öncesi dokunulmaz", () => {
  const evds = new Map([["2026-11-26", 4150], ["2026-11-27", 4200]]);
  // Yahoo vadeli ~%1 primli (baz) + EVDS'te olmayan 30.11 / 01.12.
  const yahoo = new Map([
    ["2026-11-25", 4180],
    ["2026-11-26", 4191.5],
    ["2026-11-27", 4242],
    ["2026-11-30", 4284.42], // +%1 (27.11'e göre)
    ["2026-12-01", 4199.58], // −%1
  ]);
  const { prices, through, filled } = spliceGoldPrices(evds, yahoo);
  assert.equal(through, "2026-11-27");
  assert.deepEqual(filled, ["2026-11-30", "2026-12-01"]);
  assert.equal(prices.get("2026-11-27"), 4200, "EVDS değeri korunur");
  assert.equal(prices.get("2026-11-26"), 4150, "EVDS kapsamı yedekle EZİLMEZ");
  assert.equal(prices.has("2026-11-25"), false, "EVDS başlangıcından önce/içinde yedek eklenmez");
  assert.ok(Math.abs(prices.get("2026-11-30")! - 4242) < 1e-6, "4200 × 4284.42/4242 = 4242 (yalnız getiri yedekten; baz sadeleşir)");
  assert.ok(Math.abs(prices.get("2026-12-01")! - 4200 * (4199.58 / 4242)) < 1e-6);
});

test("spliceGoldPrices: yedekte L yoksa (ABD tatili) en yakın ORTAK güne bağlanır", () => {
  // 27.11.2026: Şükran Günü ertesi — COMEX İstanbul seansında kapalı, Yahoo'da 26/27.11 seans barı yok.
  const evds = new Map([["2026-11-25", 4100], ["2026-11-26", 4150], ["2026-11-27", 4200]]);
  const yahoo = new Map([["2026-11-25", 4141], ["2026-11-30", 4262.2]]); // 25→30: +%2,93
  const { prices, through, link, filled } = spliceGoldPrices(evds, yahoo);
  assert.equal(through, "2026-11-27");
  assert.equal(link, "2026-11-25", "halka = en yakın ortak gün");
  assert.deepEqual(filled, ["2026-11-30"]);
  assert.ok(Math.abs(prices.get("2026-11-30")! - 4100 * (4262.2 / 4141)) < 1e-6);
  assert.equal(prices.get("2026-11-27"), 4200, "EVDS kapsamı değişmez");
});

test("spliceGoldPrices: ortak gün yoksa ekleme yok; birincil boşsa yedek aynen (through null)", () => {
  const evds = new Map([["2026-11-27", 4200]]);
  const noLink = spliceGoldPrices(evds, new Map([["2026-11-30", 4300]]));
  assert.equal(noLink.through, "2026-11-27");
  assert.equal(noLink.link, null);
  assert.deepEqual(noLink.filled, []);
  assert.equal(noLink.prices.has("2026-11-30"), false, "halka yoksa uydurma yok");
  const onlyFb = spliceGoldPrices(new Map(), new Map([["2026-11-30", 4300]]));
  assert.equal(onlyFb.through, null);
  assert.equal(onlyFb.prices.get("2026-11-30"), 4300);
  const none = spliceGoldPrices(new Map(), new Map());
  assert.equal(none.prices.size, 0);
  assert.equal(none.through, null);
});

test("splice + computeFxFlow: EVDS gecikmesinde son seanslar geçici ama DOLU; değerler EVDS ile aynı formül", () => {
  const weekly: WeeklyPoint[] = [{ tarih: "2026-11-20", toplam: 142.0, doviz: 50, altin: 92 }];
  const sp = (tarih: string, netDahil: number, kamu: number): SwapPoint => ({
    tarih, netDahil, yabanciMb: 16.342, yerliBanka: 0, toplamSwap: 16.342, netHaric: netDahil - 16.342, kamu,
  });
  const swap = [sp("2026-11-26", 25, 7.3), sp("2026-11-27", 24, 7.4), sp("2026-11-30", 25, 7.45), sp("2026-12-01", 25.2, 7.43)];
  const evds = new Map([["2026-11-20", 4000], ["2026-11-26", 4150], ["2026-11-27", 4200]]);
  const yahoo = new Map([["2026-11-27", 4242], ["2026-11-30", 4284.42], ["2026-12-01", 4199.58]]);
  // Önce (bug): yalnız EVDS → son iki seans null.
  const before = computeFxFlow(swap, weekly, evds, { primaryThrough: "2026-11-27" });
  assert.equal(before[1]!.fxFlow, null, "27→30: EVDS'te 30.11 yok");
  assert.equal(before[2]!.fxFlow, null, "30→01: EVDS'te yok");
  // Sonra: splice → dolu + provisional.
  const { prices, through } = spliceGoldPrices(evds, yahoo);
  const after = computeFxFlow(swap, weekly, prices, { primaryThrough: through });
  assert.equal(after[0]!.provisional, undefined, "26→27 EVDS");
  assert.equal(after[1]!.provisional, true);
  assert.equal(after[2]!.provisional, true);
  // 27→30: Γ = altin(F=20.11) × (p30 − p27)/p(F) = 92 × (4242 − 4200)/4000 = 0.966
  assert.ok(Math.abs((after[1]!.goldPriceEffect ?? 0) - 92 * 42 / 4000) < 1e-6);
  assert.ok(Math.abs((after[1]!.fxFlow ?? 0) - (1 - 0.966 - 0.05)) < 1e-6, "Δnet 1 − Γ 0.966 − ΔKamu 0.05");
});
