// M-002 reserve-engine — saf, yan etkisiz hesap fonksiyonları.
// Faz 1: `computeWeekly` (+ `weeklyMeta`). Faz 2: + `computeDailyNowcast` (nowcast + NIR).
// Faz 3: + `computeDolarizasyon` (haftalık YP mevduat → DolarPoint[]).
// Faz 11: + `computeFxFlow` (günlük net döviz alımı/satımı; swap hariç net tabanlı) + SwapPoint.kamu.
// Kaynak mantık: tcmb_reserves.py `fetch_weekly` / `fetch_daily_nowcast` normalize adımları.
// >>> Formülleri "iyileştirme"; tcmb_reserves.py'de doğrulandı, birebir port. <<<

import type {
  ApiErrorCode,
  DailyPoint,
  DolarPoint,
  ForeignSecPoint,
  FxFlowPoint,
  MonthlyFlowPoint,
  RawRow,
  SwapPoint,
  WeeklyComputedMeta,
  WeeklyFlowPoint,
  WeeklyPoint,
} from "./types.ts";

/** reserve-engine'in fırlattığı tipli hata. */
export class EngineError extends Error {
  readonly code: ApiErrorCode;
  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
}

// EVDS yanıt anahtarları (nokta -> alt çizgi).
const K_TOPLAM = "TP_AB_TOPLAM"; // TP.AB.TOPLAM  — toplam brüt rezerv
const K_DOVIZ = "TP_AB_C2"; //      TP.AB.C2      — döviz (altın hariç)
const K_ALTIN = "TP_AB_C1"; //      TP.AB.C1      — altın
// Günlük analitik bilanço (İŞ GÜNÜ).
const K_A02 = "TP_AB_A02"; //       TP.AB.A02        — Dış Varlıklar (bin TL)
const K_A10 = "TP_AB_A10"; //       TP.AB.A10        — Toplam Döviz Yükümlülükleri (bin TL)
const K_USD = "TP_DK_USD_A_YTL"; // TP.DK.USD.A.YTL  — USD alış kuru (TL)
// Haftalık YP mevduat (dolarizasyon) — milyon USD.
const K_YP_TOPLAM = "TP_HPBITABLO4_1"; //  TP.HPBITABLO4.1 — toplam YP mevduat
const K_YP_YURTICI = "TP_HPBITABLO4_2"; // TP.HPBITABLO4.2 — yurt içi yerleşik YP mevduat
// Swap ayrıştırması (Faz 5).
const K_A11 = "TP_AB_A11"; //  TP.AB.A11 — yurt dışı yerleşiklere yükümlülük (bin TL)
const K_A14 = "TP_AB_A14"; //  TP.AB.A14 — bankacılık sektörü YP mevduatı (bin TL)
const K_SWAP_ALIM = "TP_SWAPTEKTAR_TOTALSTOKALIMYONLU"; //  toplam swap stok, alım yönlü (milyon USD)
const K_SWAP_SATIM = "TP_SWAPTEKTAR_TOTALSTOKSATIMYONLU"; // toplam swap stok, satım yönlü (milyon USD)
const K_MB_K18 = "TP_DOVVARNC_K18"; // SDDS 2.2.1.3 (4ay–1yıl swap bacağı) = yabancı-MB swap (milyon USD)
// ── Yurt dışı yerleşik menkul kıymet istatistikleri (Faz 7) — yanıt anahtarları (nokta→alt çizgi).
//    Kaynak: EVDS datagroup `bie_mknethar` (`TP.MKNETHAR.M*`) — "Yurt Dışı Yerleşiklerin Menkul Kıymet
//    Portföyü". Enstrümanlar = "Yurt İçi Piyasa" alt-kalemleri (kullanıcı teyidiyle EVDS'ten alındı):
//      Hisse Senedi   stok M1 / net M7    (1.1.1 / 2.1.1)
//      DİBS (Kesin)   stok M2 / net M8    (1.1.2 / 2.1.2)
//      ÖST (GYD sekt) stok M6 / net M12   (1.1.3 / 2.1.3)
//    Bu anahtarlar summary.ts'teki FOREIGN_SEC_CODES kodlarının nokta→alt çizgi karşılığıdır
//    (key === code.replaceAll(".", "_")); İKİSİ BİRLİKTE değişmeli. Birim: milyon USD → /1000.
//    KUR DÖNÜŞÜMÜ YOK (bilinçli): TCMB bu serileri USD yayımlar ve dönüşümü kendisi yapar (hisse: günlük
//    TCMB gösterge USD alış kuru; borçlanma senedi: haftanın ortalama kuru). TP.DK.USD ile tekrar çevirme.
const K_FS_HISSE_FLOW = "TP_MKNETHAR_M7"; //    yurt dışı yerleşik hisse senedi net değişim (milyon USD)
const K_FS_HISSE_STOCK = "TP_MKNETHAR_M1"; //   hisse senedi stok (milyon USD)
const K_FS_DIBS_FLOW = "TP_MKNETHAR_M8"; //     DİBS (Kesin Alım) net değişim (milyon USD)
const K_FS_DIBS_STOCK = "TP_MKNETHAR_M2"; //    DİBS (Kesin Alım) stok (milyon USD)
const K_FS_OST_FLOW = "TP_MKNETHAR_M12"; //     ÖST (GYD sektör) net değişim (milyon USD)
const K_FS_OST_STOCK = "TP_MKNETHAR_M6"; //     ÖST (GYD sektör) stok (milyon USD)
// Eurobond = "Yurt Dışı Piyasa" toplamı (uluslararası ihraç; 1.2 stok / 2.2 net) — Faz 7b.
const K_FS_EUROBOND_FLOW = "TP_MKNETHAR_M22"; // Yurt Dışı Piyasa net değişim (milyon USD)
const K_FS_EUROBOND_STOCK = "TP_MKNETHAR_M15"; // Yurt Dışı Piyasa stok (milyon USD)

/** RawRow'dan sayısal değer (yalnız number; string/null/undefined -> null). */
function num(row: RawRow, key: string): number | null {
  const v = row[key];
  return typeof v === "number" ? v : null;
}

/** EVDS `dd-mm-yyyy` -> ISO `yyyy-mm-dd`. Eşleşmezse girdiyi aynen döner. */
function isoDate(ddmmyyyy: string): string {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(ddmmyyyy.trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : ddmmyyyy;
}

/**
 * Ham TP.AB.TOPLAM/C2/C1 satırlarından `WeeklyPoint[]` türetir (contract C-002).
 * - `toplam` null olan satırlar atılır (Python: `dropna(subset=["toplam"])`).
 * - Değerler /1000 (milyon USD -> milyar USD).
 * - Tarih ISO'ya çevrilir ve artan sıralanır.
 *
 * Hata: `empty_series` (geçerli satır yok).
 */
export function computeWeekly(rows: RawRow[]): WeeklyPoint[] {
  const points: WeeklyPoint[] = [];
  for (const row of rows) {
    const toplam = num(row, K_TOPLAM);
    if (toplam === null) continue; // dropna(subset=["toplam"])
    const doviz = num(row, K_DOVIZ);
    const altin = num(row, K_ALTIN);
    points.push({
      tarih: isoDate(row.tarih),
      toplam: toplam / 1000,
      // Üç haftalık seri birlikte yayımlanır; doviz/altin pratikte hep dolu.
      doviz: doviz === null ? 0 : doviz / 1000,
      altin: altin === null ? 0 : altin / 1000,
    });
  }
  if (points.length === 0) {
    throw new EngineError("empty_series", "Haftalık seri boş (geçerli 'toplam' yok).");
  }
  points.sort((a, b) => a.tarih.localeCompare(b.tarih));
  return points;
}

/**
 * `WeeklyPoint[]` -> peak (en yüksek toplam) + latest (son tarih) meta'sı.
 * Hata: `empty_series`.
 */
export function weeklyMeta(weekly: WeeklyPoint[]): WeeklyComputedMeta {
  const first = weekly[0];
  if (!first) {
    throw new EngineError("empty_series", "Meta için haftalık veri yok.");
  }
  let peak = first;
  for (const p of weekly) {
    if (p.toplam > peak.toplam) peak = p;
  }
  const latest = weekly[weekly.length - 1] ?? first;
  return {
    peak: { tarih: peak.tarih, toplam: peak.toplam },
    latest,
    count: weekly.length,
  };
}

/** Günlük satırdan türeyen ara değer (sıralama + çıpa eşleştirmesi için). */
interface DailyInner {
  tarih: string;
  disVarlikUsd: number;
  nir: number | null;
}

/**
 * Günlük brüt rezerv nowcast + NIR türetir (contract C-003).
 * Kaynak: tcmb_reserves.py `fetch_daily_nowcast` (hesap adımı; ağ kısmı Worker'da).
 *
 * Formüller (CLAUDE.md — doğrulanmış, birebir port):
 *   disVarlikUsd(t) = A02(t) / USD(t) / 1e6           (A02 bin TL -> milyar USD)
 *   NIR(t)          = (A02(t) - A10(t)) / USD(t) / 1e6
 *   brutRezerv(t)   = toplam(çıpa) + ( disVarlikUsd(t) - disVarlikUsd(çıpa) )
 *
 * Çıpa = `weekly`'nin SON noktası (aralıktaki son resmi haftalık Cuma). Çıpa günü
 * günlük seride de bulunmalı (Cuma iş günüdür → vardır).
 *
 * - Python `if a02 and usd`: A02/USD yoksa (veya 0) o gün atlanır.
 * - A10 yoksa **veya 0** ise NIR `null` (Python `if a10` 0'da da falsy); nokta yine de
 *   tutulur (brutRezerv geçerli). A10 pratikte hiç 0 olmaz; fidelite için birebir.
 *
 * Hatalar: `no_anchor` (haftalık boş), `anchor_not_in_daily` (çıpa günü günlükte yok).
 */
export function computeDailyNowcast(
  weekly: WeeklyPoint[],
  dailyRows: RawRow[],
): DailyPoint[] {
  // 1) Çıpa: son resmi haftalık nokta (computeWeekly artan sıralı döner).
  const anchor = weekly[weekly.length - 1];
  if (!anchor) {
    throw new EngineError("no_anchor", "Nowcast çıpası yok: haftalık seri boş.");
  }

  // 2) Günlük satırları normalize et (Python: if a02 and usd).
  const rows: DailyInner[] = [];
  for (const r of dailyRows) {
    const a02 = num(r, K_A02);
    const a10 = num(r, K_A10);
    const usd = num(r, K_USD);
    if (a02 === null || a02 === 0 || usd === null || usd === 0) continue;
    rows.push({
      tarih: isoDate(r.tarih),
      disVarlikUsd: a02 / usd / 1e6,
      // Python `(a02 - a10)/usd/1e6 if a10 else None` — a10 null VEYA 0 ise null.
      nir: a10 === null || a10 === 0 ? null : (a02 - a10) / usd / 1e6,
    });
  }
  rows.sort((a, b) => a.tarih.localeCompare(b.tarih));

  // 3) Çıpa günü günlük seride olmalı.
  const base = rows.find((d) => d.tarih === anchor.tarih);
  if (!base) {
    throw new EngineError(
      "anchor_not_in_daily",
      `Çıpa Cuma (${anchor.tarih}) günlük seride bulunamadı.`,
    );
  }
  const baseDv = base.disVarlikUsd;

  // 4) Nowcast: brut(t) = toplam(çıpa) + (disVarlik(t) − disVarlik(çıpa)).
  //    goldPriceEffect başlangıçta null; harici altın fiyatı varsa computeGoldPriceEffect doldurur.
  return rows.map((d) => ({
    tarih: d.tarih,
    brutRezerv: anchor.toplam + (d.disVarlikUsd - baseDv),
    nir: d.nir,
    goldPriceEffect: null,
  }));
}

/**
 * ISO tarih anahtarlı altın fiyatı haritasında, `iso`'ya eşit/önceki en yakın fiyat (USD/ons).
 * Seri İÇİNDEKİ boşluk (arife/yarım gün) en yakın önceki fiyatla geçilir; ama `iso` serinin SON
 * tarihinden sonraysa (yayım gecikmesi) null döner — son fiyatı ileri taşımak altın hareketini
 * sessizce "diğer"e iter (Faz 11b; 30.11–01.12.2026'da etki 27.11'de donmuştu).
 */
function priceOnOrBefore(sortedDates: string[], byDate: Map<string, number>, iso: string): number | null {
  const lastDate = sortedDates[sortedDates.length - 1];
  if (lastDate === undefined || iso > lastDate) return null;
  let chosen: number | null = null;
  for (const d of sortedDates) {
    if (d <= iso) chosen = byDate.get(d) ?? chosen;
    else break;
  }
  return chosen;
}

/**
 * Günlük KÜMÜLATİF altın-fiyat değerleme etkisini hesaplar (Faz 6 — saf, yan etkisiz).
 * Doğrulanmış yöntem (research-gold-price-effect.md): altın miktarı çıpadan (son resmi Cuma)
 * itibaren kısa pencerede SABİT kabul edilir → fiyat hareketi haftalık C1 (altın USD değeri)
 * üzerinden etkiye çevrilir. Oran-bazlı olduğundan altın fiyatı serisinin mutlak seviyesi/baz
 * farkı sadeleşir (futures ≈ spot kullanılabilir):
 *
 *   anchorAltin = weekly[son].altin (milyar USD, C1)
 *   etki_kum(t) = anchorAltin × ( altınFiyatı(t) / altınFiyatı(çıpa) − 1 )
 *
 * - `goldUsdByDate`: ISO tarih → altın fiyatı (USD/ons), harici kaynaktan (EVDS-dışı).
 * - Çıpa fiyatı ya da o güne ait fiyat yoksa (en yakın önceki de yoksa) o nokta `null` kalır.
 * - Fiyat serisinin son gününden SONRAKİ günler `null` (yayım gecikmesinde son fiyat taşınmaz).
 * - Çıpa altını yoksa/0 ise tüm etkiler `null` (anlamlı oran kurulamaz).
 * - Saf: yeni dizi döner; girdeki diğer alanlar korunur. Soft-fail dostu (boş harita → hepsi null).
 */
export function computeGoldPriceEffect(
  weekly: WeeklyPoint[],
  daily: DailyPoint[],
  goldUsdByDate: Map<string, number>,
): DailyPoint[] {
  const anchor = weekly[weekly.length - 1];
  const sorted = [...goldUsdByDate.keys()].sort();
  const anchorAltin = anchor?.altin ?? 0;
  const anchorPrice = anchor ? priceOnOrBefore(sorted, goldUsdByDate, anchor.tarih) : null;

  // Anlamlı oran kurulamıyorsa (çıpa fiyatı/altını yok) tümünü null bırak.
  if (!anchor || anchorAltin <= 0 || anchorPrice === null || anchorPrice === 0) {
    return daily.map((d) => ({ ...d, goldPriceEffect: null }));
  }

  return daily.map((d) => {
    const p = priceOnOrBefore(sorted, goldUsdByDate, d.tarih);
    const goldPriceEffect = p === null ? null : anchorAltin * (p / anchorPrice - 1);
    return { ...d, goldPriceEffect };
  });
}

/**
 * Haftalık brüt rezerv değişimini ayrıştırır (Faz 8 — saf, yan etkisiz).
 * `computeGoldPriceEffect`'in oran-bazlı yönteminin HAFTALIK analoğudur (yeni formül değil):
 * her ardışık Cuma çifti için Δbrüt, altın FİYAT değerleme etkisi ve kalan "diğer" olarak bölünür.
 *
 *   delta_n           = toplam_n − toplam_{n-1}
 *   goldPriceEffect_n = altin_{n-1} × ( fiyat(Cuma_n)/fiyat(Cuma_{n-1}) − 1 )   # önceki hafta altını çıpa
 *   otherPart_n       = delta_n − goldPriceEffect_n   # döviz akışı + parite (+ altın miktar hareketi)
 *
 * Son eleman = DEVAM EDEN hafta (nowcast): çıpadan (son resmi Cuma) bugüne kümülatif değişim;
 * gold parçası doğrudan `daily[son].goldPriceEffect` (Faz 6 çıktısı, çıpadan kümülatif) yeniden kullanılır.
 *
 * - `goldUsdByDate`: ISO tarih → altın fiyatı (USD/ons); [start,end] aralığı beklenir (tarihsel haftalar için).
 * - Bir haftanın fiyatlarından biri (ya da önceki hafta altını ≤0) yoksa o barın gold/other parçaları null,
 *   `delta` yine dolu → grafik tek-mod bara düşer. Boş harita → tüm gold parçaları null (soft-fail dostu).
 * - Saf: yeni dizi döner, girdi değişmez.
 */
export function computeWeeklyFlow(
  weekly: WeeklyPoint[],
  daily: DailyPoint[],
  goldUsdByDate: Map<string, number>,
): WeeklyFlowPoint[] {
  const sorted = [...goldUsdByDate.keys()].sort();
  const out: WeeklyFlowPoint[] = [];

  // Tarihsel: ardışık resmi Cuma çiftleri.
  for (let i = 1; i < weekly.length; i++) {
    const prev = weekly[i - 1];
    const cur = weekly[i];
    if (!prev || !cur) continue;
    const delta = cur.toplam - prev.toplam;
    const pPrev = priceOnOrBefore(sorted, goldUsdByDate, prev.tarih);
    const pCur = priceOnOrBefore(sorted, goldUsdByDate, cur.tarih);
    let goldPriceEffect: number | null = null;
    if (prev.altin > 0 && pPrev !== null && pPrev !== 0 && pCur !== null) {
      goldPriceEffect = prev.altin * (pCur / pPrev - 1);
    }
    const otherPart = goldPriceEffect === null ? null : delta - goldPriceEffect;
    out.push({ tarih: cur.tarih, prevTarih: prev.tarih, delta, goldPriceEffect, otherPart });
  }

  // Devam eden hafta (nowcast son sütun): çıpa → en güncel günlük nokta.
  const anchor = weekly[weekly.length - 1];
  const latestDaily = daily[daily.length - 1];
  if (anchor && latestDaily && latestDaily.tarih !== anchor.tarih) {
    const delta = latestDaily.brutRezerv - anchor.toplam;
    const goldPriceEffect = latestDaily.goldPriceEffect ?? null;
    const otherPart = goldPriceEffect === null ? null : delta - goldPriceEffect;
    out.push({
      tarih: latestDaily.tarih,
      prevTarih: anchor.tarih,
      delta,
      goldPriceEffect,
      otherPart,
      nowcast: true,
    });
  }

  return out;
}

/**
 * Aylık brüt rezerv değişimini ayrıştırır (Faz 9 — saf, yan etkisiz).
 * `computeWeeklyFlow`'un AYLIK analoğudur (yeni formül DEĞİL): haftalık seri `yyyy-mm`'e
 * gruplanır, her ay o aydaki SON Cuma ile temsil edilir, ardışık ay-sonu çiftleri için Δbrüt,
 * altın FİYAT değerleme etkisi ve kalan "diğer" olarak bölünür.
 *
 *   delta_n           = toplam_n − toplam_{n-1}                                  # ay-sonu Cuma değerleri
 *   goldPriceEffect_n = altin_{n-1} × ( fiyat(aySonu_n)/fiyat(aySonu_{n-1}) − 1 )  # önceki ay-sonu altını çıpa
 *   otherPart_n       = delta_n − goldPriceEffect_n
 *
 * Son eleman = DEVAM EDEN ay (nowcast): son tamamlanmış ay-sonundan en güncel günlük noktaya
 * kümülatif değişim. Haftalık nowcast barının aksine gold parçası `daily[son].goldPriceEffect`
 * yeniden KULLANILMAZ — çünkü onun çıpası son resmi Cuma'dır, oysa aylık nowcast'ın tabanı
 * ÖNCEKİ ay-sonudur; tarihsel barlarla birebir aynı oran-bazlı yöntemle (taban = önceki ay-sonu)
 * yeniden hesaplanır ki `otherPart = delta − gold` tutarlı kalsın.
 *
 * - `goldUsdByDate`: ISO tarih → altın fiyatı (USD/ons); [start,end] beklenir (tarihsel ay-sonları için).
 * - Bir ayın fiyatlarından biri (ya da önceki ay-sonu altını ≤0) yoksa o barın gold/other parçaları null,
 *   `delta` yine dolu → grafik tek-mod bara düşer. Boş harita → tüm gold parçaları null (soft-fail dostu).
 * - < 2 ay veri varsa boş dizi (ay-be-ay değişim kurulamaz). Saf: yeni dizi döner, girdi değişmez.
 */
export function computeMonthlyFlow(
  weekly: WeeklyPoint[],
  daily: DailyPoint[],
  goldUsdByDate: Map<string, number>,
): MonthlyFlowPoint[] {
  const sorted = [...goldUsdByDate.keys()].sort();

  // 1) Her ayı o aydaki SON Cuma ile temsil et (yyyy-mm → en büyük ISO tarihli WeeklyPoint).
  const repByMonth = new Map<string, WeeklyPoint>();
  for (const w of weekly) {
    const ay = monthKey(w.tarih);
    const cur = repByMonth.get(ay);
    if (!cur || w.tarih > cur.tarih) repByMonth.set(ay, w);
  }
  const reps = [...repByMonth.entries()]
    .map(([ay, point]) => ({ ay, point }))
    .sort((a, b) => a.ay.localeCompare(b.ay));

  // 2) Devam eden (son) ay: son resmi Cuma partial → ay-içi bugüne kadarki kümülatif için
  //    en güncel günlük nowcast noktasıyla değerlenir. anchor = son resmi Cuma.
  const anchor = weekly[weekly.length - 1];
  const latestDaily = daily[daily.length - 1];
  const useNowcast = !!anchor && !!latestDaily && latestDaily.tarih !== anchor.tarih;

  const out: MonthlyFlowPoint[] = [];
  for (let i = 1; i < reps.length; i++) {
    const prev = reps[i - 1]!;
    const cur = reps[i]!;
    const isLast = i === reps.length - 1;
    const nowcast = isLast && useNowcast;
    // Son ay + nowcast varsa cur değeri/tarihi güncel günlük noktadan gelir (ay-içi kümülatif).
    const curTarih = nowcast ? latestDaily!.tarih : cur.point.tarih;
    const curToplam = nowcast ? latestDaily!.brutRezerv : cur.point.toplam;
    const delta = curToplam - prev.point.toplam;
    const pPrev = priceOnOrBefore(sorted, goldUsdByDate, prev.point.tarih);
    const pCur = priceOnOrBefore(sorted, goldUsdByDate, curTarih);
    let goldPriceEffect: number | null = null;
    if (prev.point.altin > 0 && pPrev !== null && pPrev !== 0 && pCur !== null) {
      goldPriceEffect = prev.point.altin * (pCur / pPrev - 1);
    }
    const otherPart = goldPriceEffect === null ? null : delta - goldPriceEffect;
    out.push({
      ay: cur.ay,
      tarih: curTarih,
      prevTarih: prev.point.tarih,
      delta,
      goldPriceEffect,
      otherPart,
      ...(nowcast ? { nowcast: true } : {}),
    });
  }

  return out;
}

/**
 * Ham TP.HPBITABLO4.1/.2 satırlarından `DolarPoint[]` türetir (Faz 3 — dolarizasyon).
 * - `ypToplam` null olan satırlar atılır (computeWeekly `dropna` deseni).
 * - Değerler /1000 (milyon USD -> milyar USD).
 * - Tarih ISO'ya çevrilir ve artan sıralanır.
 *
 * HAFTALIK YP mevduat (analist günlük DTH'inden farklı; ham veri, ayrıştırma YOK).
 * Hata: `empty_series` (geçerli satır yok) — handleSummary'de soft-fail ile yakalanır.
 */
export function computeDolarizasyon(rows: RawRow[]): DolarPoint[] {
  const points: DolarPoint[] = [];
  for (const row of rows) {
    const ypToplam = num(row, K_YP_TOPLAM);
    if (ypToplam === null) continue; // toplam yoksa atla
    const ypYurtici = num(row, K_YP_YURTICI);
    points.push({
      tarih: isoDate(row.tarih),
      ypToplam: ypToplam / 1000,
      // İki haftalık seri birlikte yayımlanır; yurt içi pratikte hep dolu.
      ypYurtici: ypYurtici === null ? 0 : ypYurtici / 1000,
    });
  }
  if (points.length === 0) {
    throw new EngineError("empty_series", "Dolarizasyon serisi boş (geçerli YP mevduat yok).");
  }
  points.sort((a, b) => a.tarih.localeCompare(b.tarih));
  return points;
}

/**
 * Tarih dizgesinden karşılaştırılabilir ay anahtarı `yyyy-mm` üretir.
 * EVDS aylık seri `yyyy-m`/`yyyy-mm`, günlük `dd-mm-yyyy`, ISO `yyyy-mm-dd` formatlarını kabul eder.
 */
function monthKey(tarih: string): string {
  const t = tarih.trim();
  const ym = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(t); // yyyy-m / yyyy-mm / yyyy-mm-dd
  if (ym) return `${ym[1]}-${ym[2]!.padStart(2, "0")}`;
  const dmy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(t); // dd-mm-yyyy
  if (dmy) return `${dmy[3]}-${dmy[2]}`;
  return t;
}

/** computeSwapSplit sonucu — noktalar + Yabancı MB kaynağı/değeri (meta için). */
export interface SwapSplit {
  points: SwapPoint[];
  /** Yabancı MB K18 aylık serisinden mi (`evds:K18`) yoksa fallback sabitinden mi geldi. */
  mbSource: "evds:K18" | "fallback";
  /** En güncel noktada kullanılan Yabancı MB değeri (milyar USD). */
  mb: number;
}

/**
 * Günlük swap ayrıştırması + swap hariç net dış varlık (Faz 5 — saf, yan etkisiz).
 * Kaynak: research-swap-split-method.md (42 analist tablosu + canlı EVDS ile doğrulandı).
 *
 *   netDahil(t)   = (A02 − A11 − A14) / USD / 1e6                  (≡ NIR + A13)
 *   yerliBanka(t) = (SWAP_ALIM − SWAP_SATIM) / 1000               (günlük, +alım/−satım)
 *   yabanciMb     = |K18| / 1000  (aylık adım: o ayın değeri, yoksa en yakın önceki ay;
 *                                  hiç K18 yoksa `fallbackMb`)
 *   toplamSwap    = yabanciMb + yerliBanka ;  netHaric = netDahil − toplamSwap
 *
 * - `dailyRows`: computeDailyNowcast ile AYNI günlük satırlar (A02/A11/A14/USD içerir).
 * - A02/USD olmayan günler atlanır (nowcast deseni). Belirli güne ait SWAPTEKTAR satırı
 *   yoksa (alım ve satım birlikte null) o gün ATLANIR — değer uydurulmaz.
 * - Soft-fail dostu: hiç nokta yoksa boş sonuç döner (fırlatmaz); buildSummary'de try/catch sarmalı.
 */
export function computeSwapSplit(
  dailyRows: RawRow[],
  swapRows: RawRow[],
  mbRows: RawRow[],
  fallbackMb: number,
): SwapSplit {
  // 1) Yabancı MB aylık adım serisi: |K18|/1000, ay anahtarına göre artan sıralı.
  const mbByMonth: { month: string; mb: number }[] = [];
  for (const r of mbRows) {
    const v = num(r, K_MB_K18);
    if (v === null) continue;
    mbByMonth.push({ month: monthKey(r.tarih), mb: Math.abs(v) / 1000 });
  }
  mbByMonth.sort((a, b) => a.month.localeCompare(b.month));
  const hasMb = mbByMonth.length > 0;

  // Bir güne ait Yabancı MB: o ayın K18'i; yoksa en yakın önceki ay; o da yoksa en erken; hiç yoksa fallback.
  const mbFor = (iso: string): number => {
    if (!hasMb) return fallbackMb;
    const mk = monthKey(iso);
    let chosen = mbByMonth[0]!.mb; // mk tüm verilerden önceyse en erken ayı kullan
    for (const e of mbByMonth) {
      if (e.month <= mk) chosen = e.mb;
      else break;
    }
    return chosen;
  };

  // 2) SWAPTEKTAR günlük: ISO tarih -> (alım, satım) stok.
  const swapByDate = new Map<string, { alim: number | null; satim: number | null }>();
  for (const r of swapRows) {
    swapByDate.set(isoDate(r.tarih), {
      alim: num(r, K_SWAP_ALIM),
      satim: num(r, K_SWAP_SATIM),
    });
  }

  // 3) Günlük satırları dolaş; A02/USD ve swap verisi olan günler için SwapPoint üret.
  const points: SwapPoint[] = [];
  for (const r of dailyRows) {
    const a02 = num(r, K_A02);
    const usd = num(r, K_USD);
    if (a02 === null || a02 === 0 || usd === null || usd === 0) continue;
    const iso = isoDate(r.tarih);
    const sw = swapByDate.get(iso);
    if (!sw || (sw.alim === null && sw.satim === null)) continue; // swap verisi yok -> uydurma
    const a10 = num(r, K_A10);
    const a11 = num(r, K_A11);
    const a14 = num(r, K_A14);
    const netDahil = (a02 - (a11 ?? 0) - (a14 ?? 0)) / usd / 1e6;
    const yerliBanka = ((sw.alim ?? 0) - (sw.satim ?? 0)) / 1000;
    const yabanciMb = mbFor(iso);
    const toplamSwap = yabanciMb + yerliBanka;
    // Kamu/diğer YP mevduatı (A13 = A10 − A11 − A14; analitik bilanço P.1 = P.1a + P.1ba + P.1bb).
    // A10 yoksa null (NIR deseni; uydurma 0 yazılmaz).
    const kamu = a10 === null || a10 === 0 ? null : (a10 - (a11 ?? 0) - (a14 ?? 0)) / usd / 1e6;
    points.push({
      tarih: iso,
      netDahil,
      yabanciMb,
      yerliBanka,
      toplamSwap,
      netHaric: netDahil - toplamSwap,
      kamu,
    });
  }
  points.sort((a, b) => a.tarih.localeCompare(b.tarih));

  const last = points[points.length - 1];
  return {
    points,
    mbSource: hasMb ? "evds:K18" : "fallback",
    mb: last ? last.yabanciMb : fallbackMb,
  };
}

/**
 * Günlük NET DÖVİZ ALIMI / SATIMI tahmini (Faz 11 — saf, yan etkisiz, no-throw).
 * Analist tablolarının standart tanımı (altın FİYAT etkisi hariç net alım): swap hariç net dış
 * varlığın günlük değişiminden TCMB'nin piyasa işlemi OLMAYAN kalemler ayıklanır.
 *
 *   deltaNetHaric_n   = netHaric_n − netHaric_{n-1}
 *   goldPriceEffect_n = altin(F) × (fiyat_n − fiyat_{n-1}) / fiyat(F)      # Laspeyres; Q = altin(F)/fiyat(F)
 *                        (F = prevTarih'e eşit/önceki en yakın resmi Cuma → ima edilen ons o haftaya ait;
 *                         computeGoldPriceEffect'in oran-bazlı yönteminin günlük FARK biçimi — yeni formül değil)
 *   kamuDelta_n       = kamu_n − kamu_{n-1}                                # Hazine döviz hesabı (A13) hareketi
 *   swapRevision_n    = −(yabanciMb_n − yabanciMb_{n-1})                   # aylık K18 adımı: bilgi, işlem değil
 *   fxFlow_n          = deltaNetHaric_n − goldPriceEffect_n − kamuDelta_n − swapRevision_n
 *                     ≡ ΔnetDahil − ΔyerliBanka − Γ − ΔKamu
 *
 * Neden Δbrüt değil: brüt rezerv bankaların TCMB'deki döviz mevduatı (A14) ve dış yükümlülük (A11)
 * hareketleriyle de değişir (banka döviz yatırır → brüt artar, net değişmez); yerli banka swapı da
 * brüt/netDahil'i oynatır ama alım değildir. Bu yüzden akım tabanı swap hariç NET'tir.
 *
 * - Her iki günün altın fiyatı da harita'da BİREBİR (tarih eşleşmeli) olmalı; yoksa gold + fxFlow null
 *   (tatil/yayım gecikmesinde sıfır uydurulmaz — taşınan fiyat sahte akım üretir).
 * - `opts.primaryThrough` (Faz 11b): EVDS fiyatının son günü. Harita bu günden sonrası için yedek
 *   (Yahoo seans ortalaması, oran zinciri) içeriyorsa o çiftler `provisional: true` işaretlenir;
 *   `null` → birincil hiç yok, tüm hesaplanan çiftler geçici. Verilmezse işaret konmaz.
 * - kamu (A10) iki günden birinde yoksa kamuDelta + fxFlow null.
 * - Ardışık MEVCUT swap noktaları eşlenir (atlanan gün varsa akım o güne yığılır). < 2 nokta → [].
 * - fxFlow altın MİKTAR hareketini ve döviz paritesini içerir (caveat UI/mail'de korunur).
 */
export function computeFxFlow(
  swap: SwapPoint[],
  weekly: WeeklyPoint[],
  goldUsdByDate: Map<string, number>,
  opts?: { primaryThrough?: string | null },
): FxFlowPoint[] {
  // Faz 11b: birincil (EVDS) fiyatın son günü verilirse, altın etkisi bundan SONRAKİ bir güne uzanan
  // çift (ya da birincil hiç yoksa her çift) yedek fiyat kullanır → `provisional: true`.
  const through = opts?.primaryThrough;
  const isProvisional = (cur: string): boolean =>
    through === undefined ? false : through === null ? true : cur > through;
  const sortedWeekly = [...weekly].sort((a, b) => a.tarih.localeCompare(b.tarih));
  const sortedSwap = [...swap].sort((a, b) => a.tarih.localeCompare(b.tarih));
  const sortedGold = [...goldUsdByDate.keys()].sort();

  // `iso`'ya eşit/önceki en yakın resmi Cuma (ima edilen ons tabanı); yoksa en erken hafta.
  const anchorFor = (iso: string): WeeklyPoint | undefined => {
    let chosen: WeeklyPoint | undefined;
    for (const w of sortedWeekly) {
      if (w.tarih <= iso) chosen = w;
      else break;
    }
    return chosen ?? sortedWeekly[0];
  };

  const out: FxFlowPoint[] = [];
  for (let i = 1; i < sortedSwap.length; i++) {
    const prev = sortedSwap[i - 1]!;
    const cur = sortedSwap[i]!;
    const deltaNetHaric = cur.netHaric - prev.netHaric;
    const swapRevision = prev.yabanciMb - cur.yabanciMb; // −ΔyabanciMb (prev−cur → −0 üretmez)
    const kamuDelta = prev.kamu === null || cur.kamu === null ? null : cur.kamu - prev.kamu;

    let goldPriceEffect: number | null = null;
    const pPrev = goldUsdByDate.get(prev.tarih);
    const pCur = goldUsdByDate.get(cur.tarih);
    const anchor = anchorFor(prev.tarih);
    if (pPrev !== undefined && pCur !== undefined && anchor && anchor.altin > 0) {
      const pAnchor = priceOnOrBefore(sortedGold, goldUsdByDate, anchor.tarih);
      if (pAnchor !== null && pAnchor > 0) {
        goldPriceEffect = anchor.altin * (pCur - pPrev) / pAnchor;
      }
    }

    const fxFlow =
      goldPriceEffect === null || kamuDelta === null
        ? null
        : deltaNetHaric - goldPriceEffect - kamuDelta - swapRevision;

    out.push({
      tarih: cur.tarih,
      prevTarih: prev.tarih,
      deltaNetHaric,
      goldPriceEffect,
      kamuDelta,
      swapRevision,
      fxFlow,
      ...(goldPriceEffect !== null && isProvisional(cur.tarih) ? { provisional: true as const } : {}),
    });
  }
  return out;
}

/**
 * Ham yurt dışı yerleşik menkul kıymet satırlarından `ForeignSecPoint[]` türetir (Faz 7).
 * `computeDolarizasyon` desenini izler: `num` → /1000 (milyon USD → milyar USD) → `isoDate` → sırala.
 *
 * Her enstrüman için akım (net alım) + stok. Kısmi haftalara toleranslı: bir alan yoksa 0 kabul edilir
 * (akım günlük/erken yayımda eksik olabilir; stok Cuma yayımlanır). Altı alan da null olan satır ATLANIR.
 *
 * HAFTALIK ham veri, ayrıştırma/uydurma YOK. Hata: `empty_series` (hiç geçerli satır yok) —
 * buildSummary'de try/catch ile soft-fail'e (foreignSecurities=[]) dönüşür.
 */
export function computeForeignSecurities(rows: RawRow[]): ForeignSecPoint[] {
  const points: ForeignSecPoint[] = [];
  for (const row of rows) {
    const hf = num(row, K_FS_HISSE_FLOW);
    const hs = num(row, K_FS_HISSE_STOCK);
    const df = num(row, K_FS_DIBS_FLOW);
    const ds = num(row, K_FS_DIBS_STOCK);
    const of = num(row, K_FS_OST_FLOW);
    const os = num(row, K_FS_OST_STOCK);
    const ef = num(row, K_FS_EUROBOND_FLOW);
    const es = num(row, K_FS_EUROBOND_STOCK);
    // Tüm ölçüler yoksa gerçek veri yok → satırı atla (uydurma 0 noktası üretme).
    if (
      hf === null && hs === null && df === null && ds === null &&
      of === null && os === null && ef === null && es === null
    ) {
      continue;
    }
    points.push({
      tarih: isoDate(row.tarih),
      hisseFlow: (hf ?? 0) / 1000,
      hisseStock: (hs ?? 0) / 1000,
      dibsFlow: (df ?? 0) / 1000,
      dibsStock: (ds ?? 0) / 1000,
      ostFlow: (of ?? 0) / 1000,
      ostStock: (os ?? 0) / 1000,
      eurobondFlow: (ef ?? 0) / 1000,
      eurobondStock: (es ?? 0) / 1000,
    });
  }
  if (points.length === 0) {
    throw new EngineError("empty_series", "Yurtdışı menkul kıymet serisi boş (geçerli satır yok).");
  }
  points.sort((a, b) => a.tarih.localeCompare(b.tarih));
  return points;
}
