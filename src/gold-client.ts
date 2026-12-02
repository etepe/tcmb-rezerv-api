// M-001b gold-client (Faz 6 / Faz 11) — günlük altın fiyatı (USD/ons) kaynakları.
// Faz 11: TERCİH = TCMB EVDS BİST Kıymetli Madenler USD/ons ağırlıklı ortalama serisi
//   (`GOLD_EVDS_CODE`, varsayılan TP.ALTINPIYASA.AGORT03 — iş günü, İstanbul seansı). Çekim
//   evds-client `fetchSeries` ile yapılır (kural korunur: EVDS'e yalnız evds-client dokunur);
//   burada yalnız SAF satır→harita dönüşümü var (`goldUsdByDateFromRows`).
//   Sebep: Yahoo GC=F NY kapanışıdır (İstanbul seansından ~6 sa sonra; ABD tatillerinde boş) →
//   günlük altın-fiyat etkisinin İŞARETİ bile yanlış çıkabiliyordu (ör. 10→11.09.2026: +1,1 yerine
//   −1,25 mlr); "diğer/döviz akışı" barları bu hatayı ters işaretle yutuyordu.
// FALLBACK: Yahoo Finance v8 chart (GC=F · altın vadeli), SAATLİK barların İstanbul seansı (06–11 UTC)
//   ortalaması (Faz 11b; eskiden NY günlük kapanışı). İki kullanım: (a) EVDS altın serisi tümden
//   çekilemez/boşsa tüm aralık; (b) EVDS yayım GECİKMESİNDE serinin sonundan sonraki günler —
//   `spliceGoldPrices` ile oran zinciri (EVDS son gün × yedek getirisi). Her iki durumda da bu
//   değerler "geçici"dir (FxFlowPoint.provisional) ve EVDS yayımlayınca cache yenilemesinde düzelir.
//   >>> İSTİSNA: "evds-client dışında hiçbir modül EVDS'e dokunmaz" kuralı EVDS içindir; Yahoo
//       tek harici bağımlılık olarak burada izole kalır. Soft-fail: çağıran try/catch ile sarmalar
//       → hiçbiri çekilemezse goldPriceEffect null, çekirdek nowcast düşmez. <<<
// Etki ORAN-bazlı olduğundan vadeli↔spot / ağırlıklı-ortalama↔kapanış baz farkı sadeleşir
// (research-gold-price-effect.md).

import type { RawRow } from "./types.ts";

/** EVDS altın fiyatı serisi (varsayılan). Env `GOLD_EVDS_CODE` ile geçersiz kılınabilir. */
export const DEFAULT_GOLD_EVDS_CODE = "TP.ALTINPIYASA.AGORT03";

/**
 * evds-client'ın döndürdüğü ham satırları ISO tarih → USD/ons haritasına çevirir (SAF).
 * `code` noktaları alt çizgiye çevrilerek anahtar bulunur (`TP.X.Y` → `TP_X_Y`). Değer null/0/
 * sonlu-olmayan satırlar atlanır. Boş harita dönebilir (çağıran fallback'e karar verir).
 */
export function goldUsdByDateFromRows(rows: RawRow[], code: string): Map<string, number> {
  const key = code.replace(/\./g, "_");
  const byDate = new Map<string, number>();
  for (const r of rows) {
    const v = r[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) continue;
    const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(r.tarih.trim());
    const iso = m ? `${m[3]}-${m[2]}-${m[1]}` : r.tarih.trim();
    byDate.set(iso, v);
  }
  return byDate;
}

/** gold-client'ın fırlattığı hata (çağıran soft-fail ile yakalar). */
export class GoldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoldError";
  }
}

const GC_BASE = "https://query1.finance.yahoo.com/v8/finance/chart/GC=F";
const GOLD_TIMEOUT_MS = 15_000;
const DAY_SECONDS = 86_400;
/** Yahoo saatlik (60m) veriyi yalnız son ~730 gün için verir; daha eskisi istenirse uç hata döner. */
const HOURLY_LOOKBACK_DAYS = 729;
/**
 * İstanbul seansı penceresi (UTC, [başlangıç, bitiş) — bar BAŞLANGIÇ saati). 06–11 UTC = 09–14 TRT.
 * Faz 11b backtest (2025-10..2026-11, 260 seans, canlı EVDS-tabanlı altın etkisine karşı):
 *   Yahoo günlük kapanış (eski fallback) MAE 1,33 / medyan 1,02 mlr, 62 işaret hatası;
 *   06–11 UTC saatlik ortalama        MAE 0,62 / medyan 0,40 mlr, 25 işaret hatası (en iyi pencere).
 * Yani bu fallback EVDS'in YERİNİ TUTMAZ — yalnız "geçici" tahmin içindir (UI/mail işaretler).
 */
const SESSION_UTC_START_HOUR = 6;
const SESSION_UTC_END_HOUR = 11;

/** ISO `yyyy-mm-dd` → UTC gün başı unix saniye. Eşleşmezse NaN. */
function isoToUnix(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return NaN;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000);
}

/** unix saniye → ISO `yyyy-mm-dd` (UTC). */
function unixToIso(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 10);
}

/**
 * Yahoo saatlik barlarından İSTANBUL SEANSI ortalama fiyat haritası (SAF): hafta içi günlerde bar
 * başlangıcı [06:00, 11:00) UTC olan kapanışların aritmetik ortalaması. null/sonlu-olmayan kapanış atlanır.
 * Mantık: EVDS serisi BİST seans-içi AĞIRLIKLI ortalamadır; NY kapanışı (günlük bar) ~6 sa sonradır ve
 * günlük etkide işaret hatası üretir. Oran-bazlı kullanımda vadeli↔spot baz farkı sadeleşir.
 */
export function sessionMeanByDate(timestamps: number[], closes: (number | null)[]): Map<string, number> {
  const acc = new Map<string, { sum: number; n: number }>();
  for (let i = 0; i < timestamps.length; i++) {
    const c = closes[i];
    const t = timestamps[i];
    if (typeof c !== "number" || !Number.isFinite(c) || c <= 0 || typeof t !== "number") continue;
    const d = new Date(t * 1000);
    const wd = d.getUTCDay();
    const h = d.getUTCHours();
    if (wd === 0 || wd === 6 || h < SESSION_UTC_START_HOUR || h >= SESSION_UTC_END_HOUR) continue;
    const iso = unixToIso(t);
    const a = acc.get(iso) ?? { sum: 0, n: 0 };
    a.sum += c;
    a.n += 1;
    acc.set(iso, a);
  }
  const out = new Map<string, number>();
  for (const [iso, a] of acc) out.set(iso, a.sum / a.n);
  return out;
}

/**
 * Birincil (EVDS) altın fiyatı serisinin SONUNA, yayım gecikmesi olan günler için yedek seriyi
 * ORAN ZİNCİRİYLE ekler (SAF). L = birincilin son tarihi; K = hem birincilde hem yedekte fiyatı olan
 * en yakın gün (K ≤ L; normalde K = L). L'den sonraki her yedek gün d için:
 *
 *   fiyat(d) = birincil(K) × yedek(d) / yedek(K)
 *
 * Böylece birincil kapsamındaki tüm oranlar (çıpa, Cuma'lar, fxFlow çiftleri) EVDS'te kalır; yalnız
 * K→d getirisi yedekten gelir (kaynak karışmaz, vadeli↔spot baz sadeleşir). K < L durumu ABD
 * tatilinde olur (ör. 27.11.2026 Şükran Günü ertesi: COMEX İstanbul seansında kapalı → yedek(L) yok).
 * Seri İÇİNDEKİ boşluklar (arife/yarım gün) DOLDURULMAZ — yalnız sondaki yayım gecikmesi. Ortak gün
 * yoksa ekleme yapılmaz. Birincil boşsa yedek olduğu gibi döner (`through` null → tümü yedek kaynaklı).
 *
 * @returns prices: birleşik harita · through: birincilin son tarihi (yoksa null) · link: zincir halkası
 *          (K; yoksa null) · filled: eklenen günler.
 */
export function spliceGoldPrices(
  primary: Map<string, number>,
  fallback: Map<string, number>,
): { prices: Map<string, number>; through: string | null; link: string | null; filled: string[] } {
  if (primary.size === 0) {
    return { prices: new Map(fallback), through: null, link: null, filled: [] };
  }
  const primaryDates = [...primary.keys()].sort();
  const through = primaryDates[primaryDates.length - 1]!;
  const prices = new Map(primary);
  let link: string | null = null;
  for (let i = primaryDates.length - 1; i >= 0; i--) {
    const d = primaryDates[i]!;
    const f = fallback.get(d);
    if (f !== undefined && f > 0) {
      link = d;
      break;
    }
  }
  const filled: string[] = [];
  if (link !== null) {
    const pK = primary.get(link)!;
    const fK = fallback.get(link)!;
    for (const d of [...fallback.keys()].sort()) {
      if (d <= through) continue;
      prices.set(d, (pK * fallback.get(d)!) / fK);
      filled.push(d);
    }
  }
  return { prices, through, link, filled };
}

/**
 * [startIso, endIso] aralığı için İstanbul seansına hizalı günlük altın fiyatını (USD/ons) çeker:
 * Yahoo GC=F SAATLİK barlar → `sessionMeanByDate`. Yalnız FALLBACK/geçici tahmin içindir.
 * Saatlik veri ~730 günle sınırlı → başlangıç buna kırpılır (daha eskisi için fiyat dönmez).
 * Hata (ağ/HTTP/parse/boş): `GoldError` fırlatır → çağıran soft-fail. 429'da bir kez yeniden dener.
 */
export async function fetchGoldUsdByDate(
  startIso: string,
  endIso: string,
): Promise<Map<string, number>> {
  const p1 = isoToUnix(startIso);
  const p2 = isoToUnix(endIso);
  if (Number.isNaN(p1) || Number.isNaN(p2)) {
    throw new GoldError(`Geçersiz tarih aralığı: ${startIso}..${endIso}`);
  }
  // Çıpa fiyatı için bir miktar geri pay (tatil/haftasonu) + bitişe +1 gün (endeksi kapsa).
  const minP1 = Math.floor(Date.now() / 1000) - HOURLY_LOOKBACK_DAYS * DAY_SECONDS;
  const period1 = Math.max(p1 - 7 * DAY_SECONDS, minP1);
  const period2 = p2 + DAY_SECONDS;
  if (period1 >= period2) throw new GoldError(`Saatlik altın verisi bu aralık için yok: ${startIso}..${endIso}`);
  const url = `${GC_BASE}?period1=${period1}&period2=${period2}&interval=60m`;

  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, {
        // Yahoo tarayıcı-dışı UA'ya ara ara 429 döner; uyumlu UA + tek yeniden deneme.
        headers: { "User-Agent": "Mozilla/5.0 (compatible; tqrlab-reserves/1.0)", Accept: "application/json" },
        signal: AbortSignal.timeout(GOLD_TIMEOUT_MS),
      });
    } catch (e) {
      throw new GoldError(`Altın fiyatına ulaşılamadı: ${(e as Error).message}`);
    }
    if (res.status !== 429) break;
  }
  if (!res || !res.ok) throw new GoldError(`Altın fiyatı HTTP ${res?.status ?? "?"}`);

  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    throw new GoldError(`Altın fiyatı JSON parse edilemedi: ${(e as Error).message}`);
  }

  const result = (body as { chart?: { result?: unknown[] } })?.chart?.result?.[0] as
    | { timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }
    | undefined;
  const ts = result?.timestamp;
  const close = result?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(ts) || !Array.isArray(close) || ts.length === 0) {
    throw new GoldError("Altın fiyatı yanıtı boş/biçimsiz.");
  }

  const byDate = sessionMeanByDate(ts, close);
  if (byDate.size === 0) throw new GoldError("Altın fiyatı: İstanbul seansında geçerli bar yok.");
  return byDate;
}
