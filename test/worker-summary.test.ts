// M-003 offline entegrasyon testi — /api/summary uçtan uca (ağ/secret gerekmez).
// globalThis.fetch (EVDS) ve KVNamespace mock'lanır; gerçek worker handler çağrılır.
// Kabul: çıpa 12-06 = 152.08; nowcast 17/18/19-06 = 164.2/159.4/157.1; NIR_19 ≈ 48.2.
// Çalıştır: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../src/index.ts";

// --- EVDS yanıt mock'u (items: nokta -> alt çizgi anahtarlar, değerler string) ---
const WEEKLY_ITEMS = [
  { Tarih: "27-02-2026", TP_AB_TOPLAM: "210300", TP_AB_C2: "73400", TP_AB_C1: "136800" },
  { Tarih: "12-06-2026", TP_AB_TOPLAM: "152080", TP_AB_C2: "80000", TP_AB_C1: "72080" },
];
// A11/A14 (Faz 5 swap net dış varlık için) eklendi — nowcast/NIR'i etkilemez (A02/A10/USD kullanır).
const DAILY_ITEMS = [
  { Tarih: "12-06-2026", TP_AB_A02: "6400000000", TP_AB_A10: "4600000000", TP_AB_A11: "100000000", TP_AB_A14: "2000000000", TP_DK_USD_A_YTL: "40" },
  { Tarih: "17-06-2026", TP_AB_A02: "6884800000", TP_AB_A10: "4650000000", TP_AB_A11: "100000000", TP_AB_A14: "2000000000", TP_DK_USD_A_YTL: "40" },
  { Tarih: "18-06-2026", TP_AB_A02: "6692800000", TP_AB_A10: "4660000000", TP_AB_A11: "100000000", TP_AB_A14: "2000000000", TP_DK_USD_A_YTL: "40" },
  { Tarih: "19-06-2026", TP_AB_A02: "6600800000", TP_AB_A10: "4672800000", TP_AB_A11: "100000000", TP_AB_A14: "2000000000", TP_DK_USD_A_YTL: "40" },
];
// Faz 3 — haftalık YP mevduat (dolarizasyon). Kabul: 12-06 -> 262.1 / 222.0.
const DOLAR_ITEMS = [
  { Tarih: "27-02-2026", TP_HPBITABLO4_1: "250000", TP_HPBITABLO4_2: "210000" },
  { Tarih: "12-06-2026", TP_HPBITABLO4_1: "262100", TP_HPBITABLO4_2: "222000" },
];
// Faz 5 — swap ayrıştırması. SWAPTEKTAR günlük (yerli banka), DOVVARNC.K18 aylık (yabancı MB).
const SWAP_ITEMS = [
  { Tarih: "12-06-2026", TP_SWAPTEKTAR_TOTALSTOKALIMYONLU: "3185", TP_SWAPTEKTAR_TOTALSTOKSATIMYONLU: "1526" },
  { Tarih: "17-06-2026", TP_SWAPTEKTAR_TOTALSTOKALIMYONLU: "3000", TP_SWAPTEKTAR_TOTALSTOKSATIMYONLU: "1500" },
  { Tarih: "18-06-2026", TP_SWAPTEKTAR_TOTALSTOKALIMYONLU: "2800", TP_SWAPTEKTAR_TOTALSTOKSATIMYONLU: "1400" },
  { Tarih: "19-06-2026", TP_SWAPTEKTAR_TOTALSTOKALIMYONLU: "2600", TP_SWAPTEKTAR_TOTALSTOKSATIMYONLU: "1300" },
];
const MB_ITEMS = [
  { Tarih: "2026-5", TP_DOVVARNC_K18: "-16360" },
  { Tarih: "2026-6", TP_DOVVARNC_K18: "-16310" }, // Haziran -> 16.31
];
// Faz 7 — yurt dışı yerleşik menkul kıymet (haftalık, datagroup bie_mknethar). Ham milyon USD → /1000.
//   Anahtarlar: hisse M1/M7 · DİBS M2/M8 · ÖST M6/M12 (stok/net).
//   Kabul: 12-06 hisse net 0.2931 / DİBS net −0.3348 / ÖST net 0.0365 ; stok 24 / 11 / 0.9.
const FOREIGN_SEC_ITEMS = [
  {
    Tarih: "05-06-2026",
    TP_MKNETHAR_M1: "23900", TP_MKNETHAR_M7: "150",
    TP_MKNETHAR_M2: "11100", TP_MKNETHAR_M8: "60",
    TP_MKNETHAR_M6: "890", TP_MKNETHAR_M12: "12",
    TP_MKNETHAR_M15: "6900", TP_MKNETHAR_M22: "40",
  },
  {
    Tarih: "12-06-2026",
    TP_MKNETHAR_M1: "24000", TP_MKNETHAR_M7: "293.1",
    TP_MKNETHAR_M2: "11000", TP_MKNETHAR_M8: "-334.8",
    TP_MKNETHAR_M6: "900", TP_MKNETHAR_M12: "36.5",
    TP_MKNETHAR_M15: "7000", TP_MKNETHAR_M22: "-120.4",
  },
];

// Faz 6 — harici altın fiyatı (Yahoo GC=F chart). Çıpa 12-06 fiyat 4000; 19-06 4040.
//   anchorAltin = C1(12-06)/1000 = 72.08 → etki_19 = 72.08×(4040/4000−1) = 0.7208.
const GOLD_ENTRIES: [string, number][] = [
  ["2026-06-12", 4000],
  ["2026-06-17", 4200],
  ["2026-06-18", 4100],
  ["2026-06-19", 4040],
];
// Faz 11 — EVDS altın fiyatı (TP.ALTINPIYASA.AGORT03 varsayılan kodu; nokta→alt çizgi). Yahoo ile aynı
//   fiyatlar → mevcut altın kabulleri değişmez; kaynak "evds:altinpiyasa" olur.
const GOLD_EVDS_ITEMS = GOLD_ENTRIES.map(([iso, p]) => {
  const [y, m, d] = iso.split("-");
  return { Tarih: `${d}-${m}-${y}`, TP_ALTINPIYASA_AGORT03: String(p) };
});
// Faz 11b: Yahoo artık SAATLİK bar okunur; İstanbul seansı penceresine (06–11 UTC) düşen tek bar
//   (08:00 UTC) → seans ortalaması = verilen fiyat.
function goldChartResponse(entries: [string, number][]): Response {
  const timestamp = entries.map(([iso]) => {
    const [y, m, d] = iso.split("-").map(Number);
    return Math.floor(Date.UTC(y!, m! - 1, d!, 8) / 1000);
  });
  const close = entries.map(([, p]) => p);
  return jsonResponse({ chart: { result: [{ timestamp, indicators: { quote: [{ close }] } }] } });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** series=... içeriğine göre haftalık / günlük / dolarizasyon item'ları döndürür. */
function mockFetch(): typeof fetch {
  return ((input: Request | string | URL) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (url.includes("TP.ALTINPIYASA")) return Promise.resolve(jsonResponse({ items: GOLD_EVDS_ITEMS }));
    if (url.includes("yahoo.com")) return Promise.resolve(goldChartResponse(GOLD_ENTRIES));
    if (url.includes("TP.SWAPTEKTAR")) return Promise.resolve(jsonResponse({ items: SWAP_ITEMS }));
    if (url.includes("TP.DOVVARNC")) return Promise.resolve(jsonResponse({ items: MB_ITEMS }));
    if (url.includes("TP.MKNETHAR")) return Promise.resolve(jsonResponse({ items: FOREIGN_SEC_ITEMS }));
    if (url.includes("TP.AB.A02")) return Promise.resolve(jsonResponse({ items: DAILY_ITEMS }));
    if (url.includes("TP.HPBITABLO4.1")) return Promise.resolve(jsonResponse({ items: DOLAR_ITEMS }));
    return Promise.resolve(jsonResponse({ items: WEEKLY_ITEMS }));
  }) as typeof fetch;
}

/** Altın fiyatı (Yahoo) çağrısı 500 döner -> gold soft-fail (goldPriceEffect null, kaynak unavailable). */
function mockFetchGoldFails(): typeof fetch {
  return ((input: Request | string | URL) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (url.includes("yahoo.com")) return Promise.resolve(new Response("err", { status: 500 }));
    if (url.includes("TP.SWAPTEKTAR")) return Promise.resolve(jsonResponse({ items: SWAP_ITEMS }));
    if (url.includes("TP.DOVVARNC")) return Promise.resolve(jsonResponse({ items: MB_ITEMS }));
    if (url.includes("TP.MKNETHAR")) return Promise.resolve(jsonResponse({ items: FOREIGN_SEC_ITEMS }));
    if (url.includes("TP.AB.A02")) return Promise.resolve(jsonResponse({ items: DAILY_ITEMS }));
    if (url.includes("TP.HPBITABLO4.1")) return Promise.resolve(jsonResponse({ items: DOLAR_ITEMS }));
    return Promise.resolve(jsonResponse({ items: WEEKLY_ITEMS }));
  }) as typeof fetch;
}

/** EVDS altın serisi BOŞ döner (kod yok/tanınmadı) → Yahoo GC=F fallback devreye girer (Faz 11). */
function mockFetchEvdsGoldEmpty(): typeof fetch {
  return ((input: Request | string | URL) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (url.includes("TP.ALTINPIYASA")) return Promise.resolve(jsonResponse({ items: [] }));
    if (url.includes("yahoo.com")) return Promise.resolve(goldChartResponse(GOLD_ENTRIES));
    if (url.includes("TP.SWAPTEKTAR")) return Promise.resolve(jsonResponse({ items: SWAP_ITEMS }));
    if (url.includes("TP.DOVVARNC")) return Promise.resolve(jsonResponse({ items: MB_ITEMS }));
    if (url.includes("TP.MKNETHAR")) return Promise.resolve(jsonResponse({ items: FOREIGN_SEC_ITEMS }));
    if (url.includes("TP.AB.A02")) return Promise.resolve(jsonResponse({ items: DAILY_ITEMS }));
    if (url.includes("TP.HPBITABLO4.1")) return Promise.resolve(jsonResponse({ items: DOLAR_ITEMS }));
    return Promise.resolve(jsonResponse({ items: WEEKLY_ITEMS }));
  }) as typeof fetch;
}

/**
 * Faz 11b — EVDS altın serisi yayım GECİKMESİNDE (17-06'dan sonrası yok; 18/19-06 rezerv verisi var).
 * Yahoo fiyatları EVDS'in ~%1 PRİMLİ hali (vadeli baz) → oran zinciri bazı sadeleştirir, etkiler tam-EVDS
 * senaryosuyla aynı çıkmalı. `yahooFails` → yedek de yok (gecikme günleri null kalmalı, TAŞINMAMALI).
 */
function mockFetchEvdsGoldLag(yahooFails = false): typeof fetch {
  const lagged = GOLD_EVDS_ITEMS.filter((r) => r.Tarih !== "18-06-2026" && r.Tarih !== "19-06-2026");
  const premium = GOLD_ENTRIES.map(([iso, p]): [string, number] => [iso, p * 1.01]);
  return ((input: Request | string | URL) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (url.includes("TP.ALTINPIYASA")) return Promise.resolve(jsonResponse({ items: lagged }));
    if (url.includes("yahoo.com")) {
      return Promise.resolve(yahooFails ? new Response("err", { status: 500 }) : goldChartResponse(premium));
    }
    if (url.includes("TP.SWAPTEKTAR")) return Promise.resolve(jsonResponse({ items: SWAP_ITEMS }));
    if (url.includes("TP.DOVVARNC")) return Promise.resolve(jsonResponse({ items: MB_ITEMS }));
    if (url.includes("TP.MKNETHAR")) return Promise.resolve(jsonResponse({ items: FOREIGN_SEC_ITEMS }));
    if (url.includes("TP.AB.A02")) return Promise.resolve(jsonResponse({ items: DAILY_ITEMS }));
    if (url.includes("TP.HPBITABLO4.1")) return Promise.resolve(jsonResponse({ items: DOLAR_ITEMS }));
    return Promise.resolve(jsonResponse({ items: WEEKLY_ITEMS }));
  }) as typeof fetch;
}

/** Dolarizasyon çağrısı HTML döndürür (auth/uç hatası) -> fetchSeries fırlatır.
 *  Soft-fail testinde haftalık/günlük başarılı, dolarizasyon başarısız senaryosu. */
function mockFetchDolarFails(): typeof fetch {
  return ((input: Request | string | URL) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (url.includes("TP.SWAPTEKTAR")) return Promise.resolve(jsonResponse({ items: SWAP_ITEMS }));
    if (url.includes("TP.DOVVARNC")) return Promise.resolve(jsonResponse({ items: MB_ITEMS }));
    if (url.includes("TP.MKNETHAR")) return Promise.resolve(jsonResponse({ items: FOREIGN_SEC_ITEMS }));
    if (url.includes("TP.AB.A02")) return Promise.resolve(jsonResponse({ items: DAILY_ITEMS }));
    if (url.includes("TP.HPBITABLO4.1")) {
      return Promise.resolve(new Response("<html>error</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }));
    }
    return Promise.resolve(jsonResponse({ items: WEEKLY_ITEMS }));
  }) as typeof fetch;
}

/** Swap (SWAPTEKTAR) çağrısı HTML döndürür -> fetchSeries fırlatır -> swap soft-fail ([]). */
function mockFetchSwapFails(): typeof fetch {
  return ((input: Request | string | URL) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (url.includes("TP.SWAPTEKTAR")) {
      return Promise.resolve(new Response("<html>error</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }));
    }
    if (url.includes("TP.DOVVARNC")) return Promise.resolve(jsonResponse({ items: MB_ITEMS }));
    if (url.includes("TP.MKNETHAR")) return Promise.resolve(jsonResponse({ items: FOREIGN_SEC_ITEMS }));
    if (url.includes("TP.AB.A02")) return Promise.resolve(jsonResponse({ items: DAILY_ITEMS }));
    if (url.includes("TP.HPBITABLO4.1")) return Promise.resolve(jsonResponse({ items: DOLAR_ITEMS }));
    return Promise.resolve(jsonResponse({ items: WEEKLY_ITEMS }));
  }) as typeof fetch;
}

/** Yurt dışı menkul kıymet (TP.MKNETHAR) çağrısı HTML döndürür -> fetchSeries fırlatır ->
 *  foreignSecurities soft-fail ([]); haftalık/günlük/dolarizasyon/swap etkilenmez. */
function mockFetchForeignSecFails(): typeof fetch {
  return ((input: Request | string | URL) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (url.includes("TP.MKNETHAR")) {
      return Promise.resolve(new Response("<html>error</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }));
    }
    if (url.includes("yahoo.com")) return Promise.resolve(goldChartResponse(GOLD_ENTRIES));
    if (url.includes("TP.SWAPTEKTAR")) return Promise.resolve(jsonResponse({ items: SWAP_ITEMS }));
    if (url.includes("TP.DOVVARNC")) return Promise.resolve(jsonResponse({ items: MB_ITEMS }));
    if (url.includes("TP.AB.A02")) return Promise.resolve(jsonResponse({ items: DAILY_ITEMS }));
    if (url.includes("TP.HPBITABLO4.1")) return Promise.resolve(jsonResponse({ items: DOLAR_ITEMS }));
    return Promise.resolve(jsonResponse({ items: WEEKLY_ITEMS }));
  }) as typeof fetch;
}

/** Tüm EVDS çağrıları 503 HTML döndürür (TCMB planlı bakım senaryosu). */
function mockFetchMaintenance(): typeof fetch {
  return (() =>
    Promise.resolve(
      new Response(
        "<html><body>Scheduled maintenance in progress between 00:00-02:00 (GMT +3)</body></html>",
        { status: 503, headers: { "content-type": "text/html" } },
      ),
    )) as typeof fetch;
}

/** Map tabanlı sahte KVNamespace (yalnız get/put kullanılır). */
function makeEnv(): { env: Env; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    get: (k: string) => Promise.resolve(store.get(k) ?? null),
    put: (k: string, v: string) => {
      store.set(k, v);
      return Promise.resolve();
    },
  } as unknown as KVNamespace;
  const env: Env = {
    TCMB_EVDS_KEY: "test-key-never-logged",
    REZERV_CACHE: kv,
    WEEKLY_TTL: "21600",
    DAILY_TTL: "3600",
    DEFAULT_WEEKLY_START: "01-10-2025",
  };
  return { env, store };
}

async function callSummary(env: Env) {
  const req = new Request("https://worker.test/api/summary?weeklyStart=01-10-2025");
  return worker.fetch(req, env);
}

test("/api/summary: shape + nowcast kabul + meta", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch();
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      weekly: { tarih: string; toplam: number }[];
      daily: { tarih: string; brutRezerv: number; nir: number | null; goldPriceEffect: number | null }[];
      dolarizasyon: { tarih: string; ypToplam: number; ypYurtici: number }[];
      swap: {
        tarih: string;
        netDahil: number;
        yabanciMb: number;
        yerliBanka: number;
        toplamSwap: number;
        netHaric: number;
      }[];
      foreignSecurities: {
        tarih: string;
        hisseFlow: number;
        hisseStock: number;
        dibsFlow: number;
        dibsStock: number;
        ostFlow: number;
        ostStock: number;
        eurobondFlow: number;
        eurobondStock: number;
      }[];
      weeklyFlow: {
        tarih: string;
        prevTarih: string;
        delta: number;
        goldPriceEffect: number | null;
        otherPart: number | null;
        nowcast?: boolean;
      }[];
      monthlyFlow: {
        ay: string;
        tarih: string;
        prevTarih: string;
        delta: number;
        goldPriceEffect: number | null;
        otherPart: number | null;
        nowcast?: boolean;
      }[];
      fxFlow: {
        tarih: string;
        prevTarih: string;
        deltaNetHaric: number;
        goldPriceEffect: number | null;
        kamuDelta: number | null;
        swapRevision: number;
        fxFlow: number | null;
      }[];
      meta: {
        anchorDate: string;
        anchorBrut: number;
        peak: { tarih: string; toplam: number };
        latestWeekly: string;
        latestDaily: string;
        unit: string;
        source: string;
        swapMbSource: string;
        swapMb: number;
        goldPriceSource: string;
        goldPriceThrough: string | null;
        cached: boolean;
      };
    };

    // weekly
    assert.equal(body.weekly.length, 2);
    assert.ok(Math.abs(body.weekly[1]!.toplam - 152.08) < 0.01);

    // dolarizasyon (Faz 3) — kabul: 12-06 -> 262.1 / 222.0
    assert.ok(Array.isArray(body.dolarizasyon), "dolarizasyon dizi");
    assert.equal(body.dolarizasyon.length, 2);
    const dolar12 = body.dolarizasyon.find((d) => d.tarih === "2026-06-12");
    assert.ok(dolar12, "12-06 dolarizasyon noktası var");
    assert.ok(Math.abs(dolar12!.ypToplam - 262.1) < 0.01, "ypToplam 262.1");
    assert.ok(Math.abs(dolar12!.ypYurtici - 222.0) < 0.01, "ypYurtici 222.0");

    // swap (Faz 5) — 4 nokta (12/17/18/19-06); kimlikler + 19-06 değerleri.
    assert.ok(Array.isArray(body.swap), "swap dizi");
    assert.equal(body.swap.length, 4, "4 swap noktası");
    for (const p of body.swap) {
      assert.ok(Math.abs(p.toplamSwap - (p.yabanciMb + p.yerliBanka)) < 1e-6, "toplam = ymb + yerli");
      assert.ok(Math.abs(p.netHaric - (p.netDahil - p.toplamSwap)) < 1e-6, "netHaric = netDahil − toplam");
    }
    const swap19 = body.swap.find((s) => s.tarih === "2026-06-19");
    assert.ok(swap19, "19-06 swap noktası var");
    // 19-06: yerli=(2600−1300)/1000=1.3 ; ymb=|−16310|/1000=16.31 (Haziran K18) ; toplam=17.61
    assert.ok(Math.abs(swap19!.yerliBanka - 1.3) < 1e-6, "yerli 1.3");
    assert.ok(Math.abs(swap19!.yabanciMb - 16.31) < 1e-9, "ymb 16.31");
    assert.ok(Math.abs(swap19!.toplamSwap - 17.61) < 1e-6, "toplam 17.61");
    assert.equal(body.meta.swapMbSource, "evds:K18");
    assert.ok(Math.abs(body.meta.swapMb - 16.31) < 1e-9, "meta.swapMb 16.31");

    // foreignSecurities (Faz 7) — 2 nokta (05/12-06); artan sıra + 12-06 değerleri (/1000, işaret).
    assert.ok(Array.isArray(body.foreignSecurities), "foreignSecurities dizi");
    assert.equal(body.foreignSecurities.length, 2, "2 foreignSecurities noktası");
    assert.equal(body.foreignSecurities[0]!.tarih, "2026-06-05", "artan sıra");
    const fs12 = body.foreignSecurities.find((f) => f.tarih === "2026-06-12");
    assert.ok(fs12, "12-06 foreignSecurities noktası var");
    assert.ok(Math.abs(fs12!.hisseFlow - 0.2931) < 1e-9, "hisse net 0.2931");
    assert.ok(Math.abs(fs12!.dibsFlow - -0.3348) < 1e-9, "DİBS net −0.3348 (satış negatif)");
    assert.ok(Math.abs(fs12!.ostFlow - 0.0365) < 1e-9, "ÖST net 0.0365");
    assert.equal(fs12!.hisseStock, 24, "hisse stok 24");
    assert.equal(fs12!.dibsStock, 11, "DİBS stok 11");
    assert.equal(fs12!.ostStock, 0.9, "ÖST stok 0.9");
    assert.ok(Math.abs(fs12!.eurobondFlow - -0.1204) < 1e-9, "eurobond net −0.1204");
    assert.equal(fs12!.eurobondStock, 7, "eurobond stok 7");

    // daily nowcast (kabul)
    const byDate = new Map(body.daily.map((d) => [d.tarih, d]));
    assert.ok(Math.abs(byDate.get("2026-06-17")!.brutRezerv - 164.2) < 0.1);
    assert.ok(Math.abs(byDate.get("2026-06-18")!.brutRezerv - 159.4) < 0.1);
    assert.ok(Math.abs(byDate.get("2026-06-19")!.brutRezerv - 157.1) < 0.1);
    assert.ok(Math.abs((byDate.get("2026-06-19")!.nir ?? 0) - 48.2) < 0.1);
    assert.ok(body.daily.every((d) => d.nir !== null), "NIR her noktada dolu");

    // altın-fiyat etkisi (Faz 6) — çıpa 12-06 fiyat 4000 → etki 0; 19-06 = 72.08×(4040/4000−1)=0.7208.
    assert.equal(body.meta.goldPriceSource, "evds:altinpiyasa", "altın kaynağı EVDS (Faz 11 tercih)");
    assert.equal(body.meta.goldPriceThrough, "2026-06-19", "EVDS altın güncel (Faz 11b)");
    const gpe = new Map(body.daily.map((d) => [d.tarih, d.goldPriceEffect]));
    assert.ok(Math.abs((gpe.get("2026-06-12") ?? -1) - 0) < 1e-6, "çıpada altın etkisi 0");
    assert.ok(Math.abs((gpe.get("2026-06-19") ?? 0) - 0.7208) < 1e-4, "19-06 altın etkisi 0.7208");

    // haftalık rezerv değişimi (Faz 8) — 1 tarihsel (27-02→12-06) + 1 nowcast (12-06→19-06).
    assert.ok(Array.isArray(body.weeklyFlow), "weeklyFlow dizi");
    assert.equal(body.weeklyFlow.length, 2, "1 tarihsel + 1 nowcast");
    const wfHist = body.weeklyFlow[0]!;
    assert.equal(wfHist.tarih, "2026-06-12");
    assert.equal(wfHist.prevTarih, "2026-02-27");
    assert.ok(Math.abs(wfHist.delta - (152.08 - 210.3)) < 0.01, "tarihsel delta ≈ −58.22");
    // Mock altın serisi yalnız Haziran fiyatları içerir → 27-02 fiyatı yok → tarihsel gold null.
    assert.equal(wfHist.goldPriceEffect, null, "tarihsel gold null (Şubat fiyatı yok)");
    assert.equal(wfHist.otherPart, null, "tarihsel other null");
    const wfNow = body.weeklyFlow[body.weeklyFlow.length - 1]!;
    assert.equal(wfNow.nowcast, true, "son sütun nowcast");
    assert.equal(wfNow.tarih, "2026-06-19");
    assert.equal(wfNow.prevTarih, "2026-06-12");
    assert.ok(Math.abs(wfNow.delta - (157.1 - 152.08)) < 0.02, "nowcast delta ≈ 5.02");
    assert.ok(Math.abs((wfNow.goldPriceEffect ?? 0) - 0.7208) < 1e-4, "nowcast gold 0.7208");
    assert.ok(Math.abs((wfNow.otherPart ?? 0) - (wfNow.delta - 0.7208)) < 1e-4, "nowcast other = delta − gold");

    // aylık rezerv değişimi (Faz 9) — mock weekly Şubat + Haziran → 1 nowcast bar (Şubat-sonu → 19-06).
    assert.ok(Array.isArray(body.monthlyFlow), "monthlyFlow dizi");
    assert.equal(body.monthlyFlow.length, 1, "yalnız devam eden ay (Haziran) nowcast barı");
    const mfNow = body.monthlyFlow[0]!;
    assert.equal(mfNow.ay, "2026-06");
    assert.equal(mfNow.tarih, "2026-06-19");
    assert.equal(mfNow.prevTarih, "2026-02-27", "önceki ay-sonu (Şubat 27)");
    assert.equal(mfNow.nowcast, true, "devam eden ay nowcast");
    assert.ok(Math.abs(mfNow.delta - (157.1 - 210.3)) < 0.02, "aylık nowcast delta ≈ −53.2");
    // Mock altın yalnız Haziran fiyatları → Şubat fiyatı yok → gold null.
    assert.equal(mfNow.goldPriceEffect, null, "gold null (Şubat fiyatı yok)");
    assert.equal(mfNow.otherPart, null, "other null");

    // günlük net döviz alımı (Faz 11) — 3 çift (12→17, 17→18, 18→19). USD=40; kamu=(A10−A11−A14)/4e7.
    //   12→17: ΔnetDahil 12.12, Δyerli −0.159 → ΔnetHaric 12.279; Γ = 72.08×(4200−4000)/4000 = 3.604;
    //          ΔKamu = 63.75−62.5 = 1.25 → fx = 12.279 − 3.604 − 1.25 = 7.425
    //   18→19: ΔnetHaric −2.2; Γ = 72.08×(−60)/4000 = −1.0812; ΔKamu 0.32 → fx = −1.4388
    assert.ok(Array.isArray(body.fxFlow), "fxFlow dizi");
    assert.equal(body.fxFlow.length, 3, "3 günlük akım noktası");
    const fx17 = body.fxFlow.find((f) => f.tarih === "2026-06-17")!;
    assert.equal(fx17.prevTarih, "2026-06-12");
    assert.ok(Math.abs(fx17.deltaNetHaric - 12.279) < 1e-6, "ΔnetHaric 12.279");
    assert.ok(Math.abs((fx17.goldPriceEffect ?? 0) - 3.604) < 1e-6, "Γ 3.604");
    assert.ok(Math.abs((fx17.kamuDelta ?? 0) - 1.25) < 1e-6, "ΔKamu 1.25");
    assert.equal(fx17.swapRevision, 0);
    assert.ok(Math.abs((fx17.fxFlow ?? 0) - 7.425) < 1e-6, "fx 7.425");
    const fx19 = body.fxFlow[body.fxFlow.length - 1]!;
    assert.equal(fx19.tarih, "2026-06-19");
    assert.ok(Math.abs((fx19.fxFlow ?? 0) - -1.4388) < 1e-6, "fx 19-06 −1.4388");
    for (const f of body.fxFlow) {
      assert.ok(
        Math.abs(f.deltaNetHaric - ((f.fxFlow ?? 0) + (f.goldPriceEffect ?? 0) + (f.kamuDelta ?? 0) + f.swapRevision)) < 1e-9,
        "kimlik kapanır",
      );
    }
    // swap noktalarında kamu (Faz 11) dolu.
    assert.ok(body.swap.every((p) => typeof (p as { kamu?: unknown }).kamu === "number"), "swap.kamu dolu");

    // meta
    assert.equal(body.meta.anchorDate, "2026-06-12");
    assert.ok(Math.abs(body.meta.anchorBrut - 152.08) < 0.01);
    assert.equal(body.meta.peak.tarih, "2026-02-27");
    assert.ok(Math.abs(body.meta.peak.toplam - 210.3) < 0.01);
    assert.equal(body.meta.latestWeekly, "2026-06-12");
    assert.equal(body.meta.latestDaily, "2026-06-19");
    assert.equal(body.meta.unit, "milyar USD");
    assert.equal(body.meta.source, "TCMB EVDS");
    assert.equal(body.meta.cached, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: ikinci istek KV cache'ten (cached=true), gövde sızıntısı yok", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch();
  try {
    const { env } = makeEnv();
    await callSummary(env); // 1) miss -> KV put
    const res2 = await callSummary(env); // 2) hit
    const body = (await res2.json()) as { meta: { cached: boolean } };
    assert.equal(body.meta.cached, true);
    // EVDS anahtarı yanıtta görünmemeli.
    assert.ok(!JSON.stringify(body).includes("test-key-never-logged"));
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: EVDS bakımda (503) + son-bilinen-iyi var -> 200 stale", async () => {
  const original = globalThis.fetch;
  const { env, store } = makeEnv();
  try {
    // 1) Başarılı istek son-bilinen-iyi havuzunu doldurur.
    globalThis.fetch = mockFetch();
    const ok = await callSummary(env);
    assert.equal(ok.status, 200);
    assert.ok([...store.keys()].some((k) => k.startsWith("summary:") && k.includes(":last:")), "last-good yazıldı");

    // 2) EVDS bakıma girer; date-specific cache'i farklı end ile baypas et → build çağrılır.
    globalThis.fetch = mockFetchMaintenance();
    const req = new Request(
      "https://worker.test/api/summary?weeklyStart=01-10-2025&end=28-06-2026",
    );
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200, "EVDS bakımda olsa da dashboard ayakta (stale)");
    const body = (await res.json()) as {
      weekly: unknown[];
      meta: { cached: boolean; stale?: boolean };
    };
    assert.equal(body.meta.stale, true, "stale damgası");
    assert.equal(body.meta.cached, true);
    assert.ok(body.weekly.length > 0, "stale veride haftalık dolu");
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: EVDS bakımda (503) + son-bilinen-iyi YOK -> 502 evds_unavailable", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchMaintenance();
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 502, "fallback yoksa tanımlı hata döner");
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "evds_unavailable", "503 -> evds_unavailable (auth değil)");
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: bilinmeyen uç -> 404 not_found", async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(new Request("https://worker.test/api/nope"), env);
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "not_found");
});

test("/api/summary: dolarizasyon başarısız -> soft-fail ([]) ama 200 + weekly/daily dolu", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchDolarFails();
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 200, "dolarizasyon hatası tüm summary'yi düşürmemeli");
    const body = (await res.json()) as {
      weekly: unknown[];
      daily: unknown[];
      dolarizasyon: unknown[];
    };
    assert.ok(Array.isArray(body.dolarizasyon) && body.dolarizasyon.length === 0, "dolarizasyon []");
    assert.ok(body.weekly.length > 0, "haftalık hâlâ dolu");
    assert.ok(body.daily.length > 0, "günlük hâlâ dolu");
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: swap başarısız -> soft-fail ([]) + meta.swapMbSource=fallback, 200 + diğerleri dolu", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchSwapFails();
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 200, "swap hatası tüm summary'yi düşürmemeli");
    const body = (await res.json()) as {
      weekly: unknown[];
      daily: unknown[];
      dolarizasyon: unknown[];
      swap: unknown[];
      meta: { swapMbSource: string; swapMb: number };
    };
    assert.ok(Array.isArray(body.swap) && body.swap.length === 0, "swap []");
    assert.equal(body.meta.swapMbSource, "fallback", "soft-fail -> fallback");
    assert.ok(Math.abs(body.meta.swapMb - 16.4) < 1e-9, "fallback 16.4");
    assert.ok(body.weekly.length > 0 && body.daily.length > 0, "haftalık/günlük dolu");
    assert.ok(body.dolarizasyon.length > 0, "dolarizasyon dolu");
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: foreignSecurities başarısız -> soft-fail ([]) + 200 + diğerleri dolu", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchForeignSecFails();
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 200, "foreignSecurities hatası tüm summary'yi düşürmemeli");
    const body = (await res.json()) as {
      weekly: unknown[];
      daily: unknown[];
      dolarizasyon: unknown[];
      swap: unknown[];
      foreignSecurities: unknown[];
    };
    assert.ok(
      Array.isArray(body.foreignSecurities) && body.foreignSecurities.length === 0,
      "foreignSecurities []",
    );
    assert.ok(body.weekly.length > 0 && body.daily.length > 0, "haftalık/günlük dolu");
    assert.ok(body.dolarizasyon.length > 0 && body.swap.length > 0, "dolarizasyon/swap dolu");
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: altın fiyatı başarısız -> soft-fail (goldPriceEffect null) + 200 + diğerleri dolu", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchGoldFails();
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 200, "altın hatası tüm summary'yi düşürmemeli");
    const body = (await res.json()) as {
      daily: { goldPriceEffect: number | null }[];
      weekly: unknown[];
      weeklyFlow: { delta: number; goldPriceEffect: number | null; otherPart: number | null }[];
      monthlyFlow: { delta: number; goldPriceEffect: number | null; otherPart: number | null }[];
      meta: { goldPriceSource: string };
    };
    assert.equal(body.meta.goldPriceSource, "unavailable", "soft-fail -> unavailable");
    assert.ok(body.daily.every((d) => d.goldPriceEffect === null), "goldPriceEffect tümü null");
    assert.ok(body.daily.length > 0 && body.weekly.length > 0, "haftalık/günlük hâlâ dolu");
    // Faz 8: altın soft-fail'de weeklyFlow yine üretilir; gold/other null ama delta dolu.
    assert.ok(body.weeklyFlow.length > 0, "weeklyFlow yine dolu");
    assert.ok(
      body.weeklyFlow.every((w) => w.goldPriceEffect === null && w.otherPart === null),
      "gold/other tümü null",
    );
    assert.ok(body.weeklyFlow.every((w) => typeof w.delta === "number"), "delta yine dolu");
    // Faz 9: monthlyFlow de altın soft-fail'de üretilir; gold/other null ama delta dolu.
    assert.ok(body.monthlyFlow.length > 0, "monthlyFlow yine dolu");
    assert.ok(
      body.monthlyFlow.every((m) => m.goldPriceEffect === null && m.otherPart === null),
      "monthly gold/other tümü null",
    );
    assert.ok(body.monthlyFlow.every((m) => typeof m.delta === "number"), "monthly delta yine dolu");
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: EVDS altın serisi boş -> Yahoo GC=F fallback (external:yahoo-gcf), etkiler aynı", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchEvdsGoldEmpty();
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      daily: { tarih: string; goldPriceEffect: number | null }[];
      fxFlow: { tarih: string; fxFlow: number | null }[];
      meta: { goldPriceSource: string };
    };
    assert.equal(body.meta.goldPriceSource, "external:yahoo-gcf", "EVDS boş → Yahoo fallback");
    const g19 = body.daily.find((d) => d.tarih === "2026-06-19")!.goldPriceEffect ?? 0;
    assert.ok(Math.abs(g19 - 0.7208) < 1e-4, "aynı fiyatlar → aynı etki");
    assert.ok(Math.abs((body.fxFlow[0]!.fxFlow ?? 0) - 7.425) < 1e-6, "fxFlow fallback fiyatıyla da hesaplanır");
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: EVDS altın yayım gecikmesi -> son seanslar Yahoo oran zinciriyle DOLU + provisional (Faz 11b)", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchEvdsGoldLag();
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      daily: { tarih: string; goldPriceEffect: number | null }[];
      fxFlow: { tarih: string; fxFlow: number | null; goldPriceEffect: number | null; provisional?: boolean }[];
      meta: { goldPriceSource: string; goldPriceThrough: string | null };
    };
    assert.equal(body.meta.goldPriceSource, "evds:altinpiyasa", "birincil kaynak hâlâ EVDS");
    assert.equal(body.meta.goldPriceThrough, "2026-06-17", "EVDS son günü");
    const fx = new Map(body.fxFlow.map((p) => [p.tarih, p]));
    assert.equal(fx.get("2026-06-17")!.provisional, undefined, "12→17 EVDS kapsamında");
    for (const d of ["2026-06-18", "2026-06-19"]) {
      assert.equal(fx.get(d)!.provisional, true, `${d} geçici`);
      assert.notEqual(fx.get(d)!.fxFlow, null, `${d} fxFlow artık dolu`);
    }
    // %1 baz oran zincirinde sadeleşir → tam-EVDS senaryosuyla aynı etki (19-06 = 0.7208).
    const g19 = body.daily.find((d) => d.tarih === "2026-06-19")!.goldPriceEffect ?? 0;
    assert.ok(Math.abs(g19 - 0.7208) < 1e-4, "kümülatif altın etkisi doğru (donmuş değil)");
  } finally {
    globalThis.fetch = original;
  }
});

test("/api/summary: EVDS altın gecikmesi + Yahoo da yok -> gecikme günleri null (son fiyat TAŞINMAZ)", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = mockFetchEvdsGoldLag(true);
  try {
    const { env } = makeEnv();
    const res = await callSummary(env);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      daily: { tarih: string; goldPriceEffect: number | null }[];
      fxFlow: { tarih: string; fxFlow: number | null; provisional?: boolean }[];
      weeklyFlow: { goldPriceEffect: number | null; nowcast?: boolean }[];
      meta: { goldPriceSource: string; goldPriceThrough: string | null };
    };
    assert.equal(body.meta.goldPriceThrough, "2026-06-17");
    const g = new Map(body.daily.map((d) => [d.tarih, d.goldPriceEffect]));
    assert.notEqual(g.get("2026-06-17"), null, "EVDS kapsamı dolu");
    assert.equal(g.get("2026-06-18"), null, "18-06 null (eskiden 17-06 değeri donuyordu)");
    assert.equal(g.get("2026-06-19"), null, "19-06 null");
    const fx = new Map(body.fxFlow.map((p) => [p.tarih, p]));
    assert.equal(fx.get("2026-06-18")!.fxFlow, null);
    assert.equal(fx.get("2026-06-19")!.fxFlow, null);
    assert.ok(body.fxFlow.every((p) => !p.provisional), "geçici değer üretilmedi");
    assert.equal(body.weeklyFlow.at(-1)!.goldPriceEffect, null, "devam eden hafta barı: ayrıştırma yok (sessiz yanlış değil)");
  } finally {
    globalThis.fetch = original;
  }
});
