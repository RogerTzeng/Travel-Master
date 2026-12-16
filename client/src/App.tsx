import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshStatusLine, SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type DealsData = ApiResponse<typeof api, "listDeals">;
type Deal = DealsData["deals"][number];
type Issue = DealsData["newsletter"]["issues"][number];

const CORAL = "#E4572E";

function todayLabel(): string {
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).format(new Date());
}

function dateTimeLabel(iso: string): string {
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

export function App() {
  const queryClient = useQueryClient();
  const data = useQuery({
    queryKey: ["deals"],
    queryFn: () => api.listDeals({ limit: 50 }),
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["deals"] });

  const refresh = useMutation({
    mutationFn: () => api.refreshDeals({}),
    onError: () => {},
    onSettled: invalidate,
  });
  const star = useMutation({
    mutationFn: (id: number) => api.toggleFavorite({ id }),
    onError: () => {},
    onSettled: invalidate,
  });
  const removeWatch = useMutation({
    mutationFn: (id: number) => api.removeWatch({ id }),
    onError: () => {},
    onSettled: invalidate,
  });

  const [watchName, setWatchName] = useState("");
  const [watchError, setWatchError] = useState("");
  const addWatch = useMutation({
    mutationFn: (name: string) => api.addWatch({ name }),
    onSuccess: () => {
      setWatchName("");
      setWatchError("");
    },
    onError: () => setWatchError("加入失敗，請再試一次。"),
    onSettled: invalidate,
  });
  const submitWatch = (event: FormEvent) => {
    event.preventDefault();
    const name = watchName.trim();
    if (!name) {
      setWatchError("先輸入想追蹤的目的地，例如「大阪」或「清邁」。");
      return;
    }
    addWatch.mutate(name);
  };

  // Newsletter settings + manual send.
  const [settingsMessage, setSettingsMessage] = useState("");
  const updateSettings = useMutation({
    mutationFn: async (next: { enabled: boolean; minDiscountPct: number }) =>
      await api.updateNewsletterSettings(next),
    onSuccess: () => setSettingsMessage("電子報設定已更新，明天早上就照新設定寄送。"),
    onError: () => setSettingsMessage("設定更新失敗，請再試一次。"),
    onSettled: invalidate,
  });
  const [sendMessage, setSendMessage] = useState("");
  const [sendFailed, setSendFailed] = useState(false);
  const sendNow = useMutation({
    mutationFn: () => api.sendNewsletterNow({}),
    onSuccess: (result) => {
      setSendFailed(false);
      setSendMessage(result.message);
    },
    onError: (error) => {
      setSendFailed(true);
      setSendMessage(error instanceof Error ? error.message : "寄送失敗，請再試一次。");
    },
    onSettled: invalidate,
  });

  const deals = data.data?.deals ?? [];
  const newsletter = data.data?.newsletter;
  const settings = newsletter?.settings;
  const hero = deals.find((d) => d.isBig) ?? deals[0];
  const rest = hero ? deals.filter((d) => d.id !== hero.id) : [];
  const running = data.data?.status.running ?? false;

  const previewDeals = deals
    .filter((d) => d.newsletterEligible && !d.newsletterSent)
    .sort((a, b) => (b.discountVsMedianPct ?? 0) - (a.discountVsMedianPct ?? 0));
  const medianReadyCount = deals.filter((d) => d.medianPriceTwd != null).length;
  const previewSubject = previewDeals[0]
    ? `✈️ 旅遊達人電子報｜${todayLabel()} 台灣出發大折扣：${previewDeals[0].destination}`
    : `✈️ 旅遊達人電子報｜${todayLabel()} 台灣出發大折扣`;

  return (
    <div className="min-h-screen bg-[var(--bg)] font-sans">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-5xl px-4 pb-10 text-[var(--text)] sm:px-6">
        {/* Masthead: this space is now a daily email newsletter. */}
        <header className="pt-6 pb-2">
          <p className="text-sm font-medium tracking-wide text-[var(--dim)]">
            每日電子報 · 台灣出發 · 早上 7:00 寄送
          </p>
          <h1 className="font-display mt-1 text-3xl font-black leading-tight sm:text-4xl">
            有大折扣，才寄到你信箱
          </h1>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-[var(--dim)]">
            每天早上先追蹤台灣出發的機票促銷，每筆候選航線還會到 Google Flights 查一次即時來回含稅價，
            兩個價格並列對照；查到的價格會累積成同航線的近期中位價（每天查價的中位數，至少累積 3 次才判斷）。
            只有當 Google Flights 即時價低於或等於近期中位價的 {foldLabel(settings?.minDiscountPct ?? 20)}，
            才算大折扣、整理成一封電子報寄到你的已驗證信箱，附上目的地在旅遊當月的好玩好看和跟著行程吃的當地美食。
            照片只放實際介紹的那個祭典或景點本身，對不上就不放圖。沒有新的大折扣，就不寄信打擾你。
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => refresh.mutate()}
              disabled={refresh.isPending || running}
              className="rounded-full bg-[var(--accent)] px-5 py-2.5 text-sm font-bold text-[var(--on-accent)] disabled:opacity-50"
            >
              {running ? "搜尋中…" : "檢查最新優惠"}
            </button>
            <RefreshStatusLine
              status={data.data?.status}
              mutation={refresh}
              locale="zh-TW"
              text={{
                refreshing: "正在搜尋最新優惠…",
                updated: "更新於 {time}",
                lastUpdated: "上次更新 {time}",
                failed: "上次搜尋沒完成，先顯示之前的優惠。",
                slow: "這次搜尋比較久，還在進行中…",
              }}
              className="text-sm text-[var(--dim)]"
            />
          </div>
        </header>

        {data.isPending && <p className="py-10 text-[var(--dim)]">載入電子報中…</p>}
        {data.error && (
          <p className="py-10 text-[var(--dim)]">載入失敗，檢查連線後再試一次。</p>
        )}

        {newsletter && settings && (
          <section aria-label="電子報訂閱設定" className="mt-6 rounded-2xl bg-[var(--surface)] p-5 shadow-sm ring-1 ring-[var(--border)] sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="font-display text-xl font-bold">電子報訂閱</h2>
                <dl className="mt-2 space-y-1 text-sm text-[var(--dim)]">
                  <div className="flex gap-2">
                    <dt className="shrink-0 font-medium text-[var(--text)]">寄件者</dt>
                    <dd>{settings.sender}</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="shrink-0 font-medium text-[var(--text)]">收件者</dt>
                    <dd>你的已驗證信箱（只寄給你本人）</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="shrink-0 font-medium text-[var(--text)]">時間</dt>
                    <dd>每天 {settings.sendTime}（早上 6:30 更新優惠後檢查）</dd>
                  </div>
                  <div className="flex gap-2">
                    <dt className="shrink-0 font-medium text-[var(--text)]">規則</dt>
                    <dd>
                      中位價觸發：Google Flights 即時價 ≤ 近期中位價 {foldLabel(settings.minDiscountPct)}
                      （中位價為每天查價累積的中位數，至少 3 次才判斷）；寄過的航線不重寄；沒有新的就不寄
                    </dd>
                  </div>
                </dl>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.enabled}
                aria-label="電子報訂閱開關"
                disabled={updateSettings.isPending}
                onClick={() =>
                  updateSettings.mutate({
                    enabled: !settings.enabled,
                    minDiscountPct: settings.minDiscountPct,
                  })
                }
                className="flex shrink-0 items-center gap-2 rounded-full border border-[var(--border)] px-3 py-2 text-sm font-bold disabled:opacity-50"
              >
                <span
                  aria-hidden
                  className="relative h-6 w-11 rounded-full transition-colors"
                  style={{ backgroundColor: settings.enabled ? CORAL : "var(--border)" }}
                >
                  <span
                    className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow"
                    style={{ left: settings.enabled ? "22px" : "2px" }}
                  />
                </span>
                {settings.enabled ? "訂閱中" : "已暫停"}
              </button>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">大折扣門檻：即時價低於或等於中位價的</span>
              {[10, 20, 30].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  aria-pressed={settings.minDiscountPct === pct}
                  aria-label={`門檻 ${foldLabel(pct)}，比中位價低 ${pct}%`}
                  disabled={updateSettings.isPending}
                  onClick={() =>
                    updateSettings.mutate({ enabled: settings.enabled, minDiscountPct: pct })
                  }
                  className="rounded-full px-3.5 py-1.5 text-sm font-bold disabled:opacity-50"
                  style={
                    settings.minDiscountPct === pct
                      ? { backgroundColor: CORAL, color: "#fff" }
                      : { border: "1px solid var(--border)", color: "var(--text)" }
                  }
                >
                  {foldLabel(pct)}
                  <span className="ml-1 text-xs font-medium opacity-80">省 {pct}%</span>
                </button>
              ))}
              <span className="text-sm text-[var(--dim)]">且該航線已累積至少 3 次查價，才算一筆</span>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-[var(--border)] pt-4 text-sm">
              <span>
                待寄的新大折扣{" "}
                <strong style={{ color: CORAL }}>{newsletter.unsentBigCount} 筆</strong>
              </span>
              <span className="text-[var(--dim)]">
                目前 {medianReadyCount} 筆航線已有中位價可判斷
                {deals.length > medianReadyCount
                  ? `，其餘 ${deals.length - medianReadyCount} 筆還在累積查價`
                  : ""}
              </span>
              <span className="text-[var(--dim)]">累計已寄出 {newsletter.totalSentCount} 筆航線</span>
              <span className="text-[var(--dim)]">
                {newsletter.lastSentAt
                  ? `上次寄送 ${dateTimeLabel(newsletter.lastSentAt)}`
                  : "還沒寄出過電子報"}
              </span>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => sendNow.mutate()}
                disabled={sendNow.isPending || !settings.enabled}
                className="rounded-full px-5 py-2.5 text-sm font-bold text-white disabled:opacity-50"
                style={{ backgroundColor: CORAL }}
              >
                {sendNow.isPending ? "處理中…" : "立即寄一期到我的信箱"}
              </button>
              {!settings.enabled && (
                <span className="text-sm text-[var(--dim)]">訂閱暫停中，打開開關才能寄送。</span>
              )}
              {sendMessage && (
                <span role="status" className="text-sm" style={sendFailed ? { color: CORAL } : undefined}>
                  {sendMessage}
                </span>
              )}
              {!sendMessage && settingsMessage && (
                <span role="status" className="text-sm text-[var(--dim)]">
                  {settingsMessage}
                </span>
              )}
            </div>
          </section>
        )}

        {/* Email preview: exactly what the next edition would contain. */}
        {data.data && (
          <section aria-label="本期電子報預覽" className="mt-10">
            <h2 className="font-display text-xl font-bold">下一期電子報預覽</h2>
            <p className="mt-1 text-sm text-[var(--dim)]">
              這就是下一封信的內容：只收還沒寄過、Google Flights 即時價低於或等於近期中位價{" "}
              {foldLabel(settings?.minDiscountPct ?? 20)} 的大折扣。每筆都附 Google Flights 即時查價與連結，
              照片都標了圖說與對應的介紹，
              旅遊期間整行完整列出；「跟著行程吃」附具體店家、營業時間與 Google Maps 連結，不只寫品項名。
            </p>
            {settings && !settings.enabled ? (
              <div className="mt-4 rounded-2xl bg-[var(--surface)] p-5 ring-1 ring-[var(--border)]">
                <p className="font-bold">電子報目前暫停中</p>
                <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                  重新打開上面的訂閱開關後，每天早上才會再檢查並寄送。
                </p>
              </div>
            ) : previewDeals.length === 0 ? (
              <div className="mt-4 rounded-2xl bg-[var(--surface)] p-5 ring-1 ring-[var(--border)]">
                <p className="font-bold">下一期暫時不會寄出</p>
                <p className="mt-1 max-w-lg text-sm leading-relaxed text-[var(--dim)]">
                  目前沒有「還沒寄過、Google Flights 即時價低於或等於近期中位價{" "}
                  {foldLabel(settings?.minDiscountPct ?? 20)}」的新優惠，所以明天早上不會寄信。
                  中位價要先累積至少 3 次每日查價才會開始判斷；等出現新的大折扣，這裡會先出現預覽。
                </p>
              </div>
            ) : (
              <div className="mt-4 overflow-hidden rounded-2xl bg-[var(--surface)] shadow-sm ring-1 ring-[var(--border)]">
                <div className="space-y-1 border-b border-[var(--border)] px-5 py-4 text-sm sm:px-7">
                  <p>
                    <span className="font-medium text-[var(--dim)]">寄件者：</span>
                    {settings?.sender}
                  </p>
                  <p>
                    <span className="font-medium text-[var(--dim)]">收件者：</span>你
                  </p>
                  <p className="font-bold">主旨：{previewSubject}</p>
                </div>
                <div className="px-5 py-5 sm:px-7 sm:py-6">
                  <p className="leading-relaxed">
                    早安，今天有 <strong style={{ color: CORAL }}>{previewDeals.length} 筆</strong>{" "}
                    新的大折扣值得看——都是台灣出發、Google Flights 即時價低於或等於同航線近期中位價{" "}
                    {foldLabel(settings?.minDiscountPct ?? 20)} 的航線（中位價是我們每天查價累積的中位數）：
                  </p>
                  <div className="mt-5 space-y-6">
                    {previewDeals.map((deal, index) => (
                      <article key={deal.id} className={index > 0 ? "border-t border-[var(--border)] pt-5" : undefined}>
                        <p className="text-xs font-bold tracking-wide" style={{ color: CORAL }}>
                          本期精選 {index + 1}
                        </p>
                        <DealImage deal={deal} className="mt-3 h-48 w-full object-cover sm:h-64" />
                        <h3 className="font-display mt-1 text-2xl font-black leading-tight">
                          {deal.origin} → {deal.destination}
                          <span className="ml-2 text-base font-bold text-[var(--dim)]">{deal.country}</span>
                        </h3>
                        <p className="mt-0.5 text-sm text-[var(--dim)]">
                          {[deal.airline, monthLabel(deal.travelMonth)].filter(Boolean).join(" · ")}
                        </p>
                        <div className="mt-2">
                          <Price deal={deal} />
                        </div>
                        <DealBody deal={deal} />
                      </article>
                    ))}
                  </div>
                  <p className="mt-6 border-t border-[var(--border)] pt-4 text-xs leading-relaxed text-[var(--dim)]">
                    價格與座位即時變動，訂票前請到來源頁面確認。這封電子報是依你的要求寄送的；
                    想調整門檻、頻率或停止寄送，在這裡改設定，或在 Muse 對話告訴我即可。
                  </p>
                </div>
              </div>
            )}
          </section>
        )}

        {data.data && deals.length === 0 && (
          <section className="py-12">
            <p className="font-display text-2xl font-bold">還沒有抓到優惠</p>
            <p className="mt-2 max-w-md text-[var(--dim)]">
              點上面的「檢查最新優惠」，我會去查各航空公司和機票整理站正在賣的台灣出發低價票，
              每筆再到 Google Flights 查即時來回含稅價對照，
              連同該月份目的地的好玩好看、與行程搭得上的當地美食一起整理進來；照片只用跟介紹吻合的那一張。
              每天也會自動查一次，有大折扣再寄成電子報。
            </p>
          </section>
        )}

        {hero && (
          <section className="mt-10">
            <h2 className="font-display text-xl font-bold">全部低價航線</h2>
            <p className="mt-1 text-sm text-[var(--dim)]">
              即時價低於或等於近期中位價 {foldLabel(settings?.minDiscountPct ?? 20)} 的會標「會收進電子報」；
              已經寄過的會標「已寄過」，不會重複寄。
              每筆的「Google Flights 查價」是更新當下實際查到的即時來回含稅價（附搜尋連結可點開確認），
              跟來源價不同是正常的；中位價是同航線每天查價累積的中位數，累積滿 3 次開始對照與觸發判斷。
              有照片的卡片，圖說會寫明拍的是哪個景點或祭典；美食都排進「跟著行程吃」，
              每樣都是查證過的具體店家，附營業時間與 Google Maps 連結，照景點動線吃不繞路。
            </p>
            <HeroDeal deal={hero} onStar={(id) => star.mutate(id)} starring={star.isPending} />
            {rest.length > 0 && (
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                {rest.map((deal) => (
                  <DealCard
                    key={deal.id}
                    deal={deal}
                    onStar={(id) => star.mutate(id)}
                    starring={star.isPending}
                  />
                ))}
              </div>
            )}
          </section>
        )}

        {/* Issue archive */}
        {newsletter && (
          <section className="mt-12 border-t border-[var(--border)] pt-6">
            <h2 className="font-display text-xl font-bold">寄送紀錄</h2>
            <p className="mt-1 text-sm text-[var(--dim)]">
              每一期有沒有寄出、寄了哪些目的地，都記在這裡。
            </p>
            {newsletter.issues.length === 0 ? (
              <p className="mt-3 text-sm text-[var(--dim)]">
                還沒有紀錄。每天早上 7:00 檢查後會開始累積；也可以按上面的「立即寄一期」先寄一封。
              </p>
            ) : (
              <ul className="mt-4 space-y-3">
                {newsletter.issues.map((issue) => (
                  <IssueRow key={issue.id} issue={issue} />
                ))}
              </ul>
            )}
          </section>
        )}

        {/* Watchlist */}
        <section className="mt-12 border-t border-[var(--border)] pt-6">
          <h2 className="font-display text-xl font-bold">我想追蹤的目的地</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            加進清單後，每天搜尋會優先查這些地方的票價；有大折扣時會優先收進電子報。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {data.data?.watchlist.map((w) => (
              <span
                key={w.id}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] py-1 pl-3 pr-1 text-sm"
              >
                {w.name}
                <button
                  type="button"
                  aria-label={`移除追蹤 ${w.name}`}
                  onClick={() => removeWatch.mutate(w.id)}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--dim)]"
                >
                  ×
                </button>
              </span>
            ))}
            {data.data && data.data.watchlist.length === 0 && (
              <span className="text-sm text-[var(--dim)]">還沒指定，先用熱門航點幫你盯著。</span>
            )}
          </div>
          <form onSubmit={submitWatch} className="mt-3 flex max-w-md gap-2">
            <input
              {...FIELDS.addWatch.name}
              aria-label="想追蹤的目的地"
              placeholder="例如：大阪、清邁、布拉格"
              value={watchName}
              onChange={(event) => setWatchName(event.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base"
            />
            <button
              type="submit"
              disabled={addWatch.isPending}
              className="shrink-0 rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-50"
            >
              加入追蹤
            </button>
          </form>
          {watchError && (
            <p role="status" className="mt-2 text-sm" style={{ color: CORAL }}>
              {watchError}
            </p>
          )}
        </section>
      </main>
    </div>
  );
}

const ISSUE_STATUS: Record<string, { label: string; color: string }> = {
  sent: { label: "已寄出", color: CORAL },
  pending_send: { label: "寄送中", color: "#B7791F" },
  skipped: { label: "未寄送", color: "var(--dim)" },
  failed: { label: "寄送失敗", color: CORAL },
  draft: { label: "草稿", color: "var(--dim)" },
};

function IssueRow({ issue }: { issue: Issue }) {
  const status = ISSUE_STATUS[issue.status] ?? { label: issue.status, color: "var(--dim)" };
  return (
    <li className="rounded-2xl bg-[var(--surface)] p-4 ring-1 ring-[var(--border)]">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="rounded-full px-2 py-0.5 text-xs font-bold text-white"
          style={{ backgroundColor: status.color }}
        >
          {status.label}
        </span>
        <span className="text-xs text-[var(--dim)]">
          {dateTimeLabel(issue.sentAt ?? issue.createdAt)}
          {issue.bigCount > 0 ? ` · ${issue.bigCount} 筆大折扣` : ""}
        </span>
      </div>
      <p className="mt-1.5 text-sm font-medium leading-relaxed">{issue.subject}</p>
      {issue.destinations.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {issue.destinations.map((d) => (
            <span key={d} className="rounded-full bg-[var(--bg)] px-2.5 py-1 text-xs font-medium">
              {d}
            </span>
          ))}
        </div>
      )}
    </li>
  );
}

function NewsletterBadge({ deal }: { deal: Deal }) {
  if (deal.newsletterSent) {
    return (
      <span className="mb-2 mr-1.5 inline-block rounded-full border border-[var(--border)] px-2.5 py-1 text-xs font-bold text-[var(--dim)]">
        已寄過電子報
      </span>
    );
  }
  if (deal.newsletterEligible) {
    return (
      <span
        className="mb-2 mr-1.5 inline-block rounded-full px-2.5 py-1 text-xs font-bold text-white"
        style={{ backgroundColor: "var(--accent)" }}
      >
        會收進電子報
      </span>
    );
  }
  return null;
}

/** 20 (% below median) -> 「8 折」; 10 -> 「9 折」; 30 -> 「7 折」. */
function foldLabel(minDiscountPct: number): string {
  const fold = (100 - minDiscountPct) / 10;
  return `${Number.isInteger(fold) ? fold : fold.toFixed(1)} 折`;
}

function monthLabel(travelMonth: string): string {
  const m = /^(\d{4})-(\d{1,2})/.exec(travelMonth);
  if (!m) return travelMonth;
  return `${m[1]} 年 ${Number(m[2])} 月`;
}

function Price({ deal, large }: { deal: Deal; large?: boolean }) {
  if (deal.priceTwd == null) {
    return deal.discountPct != null ? (
      <span className="font-bold" style={{ color: CORAL }}>
        下殺 {deal.discountPct}%
      </span>
    ) : null;
  }
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <span
        className={`font-display font-black ${large ? "text-4xl" : "text-2xl"}`}
        style={{ color: CORAL }}
      >
        NT${deal.priceTwd.toLocaleString("zh-TW")}
      </span>
      {deal.priceNote && <span className="text-sm text-[var(--dim)]">{deal.priceNote}</span>}
      {deal.typicalPriceTwd != null && (
        <span className="text-sm text-[var(--dim)] line-through">
          平常 NT${deal.typicalPriceTwd.toLocaleString("zh-TW")}
        </span>
      )}
      {deal.discountPct != null && (
        <span
          className="rounded-full px-2 py-0.5 text-xs font-bold text-white"
          style={{ backgroundColor: CORAL }}
        >
          省 {deal.discountPct}%
        </span>
      )}
    </span>
  );
}

function DealImage({
  deal,
  className,
}: {
  deal: Deal;
  className?: string;
}) {
  if (!deal.imageUrl) return null;
  return (
    <figure>
      <img
        src={deal.imageUrl}
        alt={deal.imageSubject ?? `${deal.destination} 實景照片`}
        className={className ?? "h-40 w-full object-cover"}
      />
      {(deal.imageCaption || deal.imageMatches) && (
        <figcaption className="border-t border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs leading-relaxed text-[var(--dim)]">
          {deal.imageCaption && <span className="font-medium text-[var(--text)]">{deal.imageCaption}</span>}
          {deal.imageMatches && (
            <span className="mt-0.5 block">對應本筆介紹：{deal.imageMatches}</span>
          )}
        </figcaption>
      )}
    </figure>
  );
}

function shortDate(ymd: string): string {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(ymd);
  return m ? `${Number(m[2])}/${Number(m[3])}` : ymd;
}

function GoogleFlightsLine({ deal }: { deal: Deal }) {
  const fold =
    deal.medianPriceTwd != null && deal.gfPriceTwd != null
      ? ((deal.gfPriceTwd / deal.medianPriceTwd) * 10).toFixed(1)
      : null;
  const median =
    deal.medianPriceTwd != null ? (
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        近期中位價 NT${deal.medianPriceTwd.toLocaleString("zh-TW")}（近 {deal.medianSampleCount}{" "}
        次 Google Flights 查價累積的中位數）
        {deal.discountVsMedianPct != null && fold != null ? (
          <>
            {" · 即時價約中位價 "}
            <strong style={deal.newsletterEligible ? { color: CORAL } : undefined}>
              {fold} 折
            </strong>
            {deal.discountVsMedianPct > 0
              ? `，比中位價低 ${deal.discountVsMedianPct}%`
              : deal.discountVsMedianPct < 0
                ? `，比中位價高 ${Math.abs(deal.discountVsMedianPct)}%`
                : "，與中位價相同"}
            {deal.newsletterEligible && (
              <strong style={{ color: CORAL }}> · 已達寄信門檻</strong>
            )}
          </>
        ) : (
          " · 這次未查到即時價，無法判斷是否達門檻"
        )}
      </p>
    ) : deal.medianSampleCount > 0 ? (
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        近期中位價累積中：已查價 {deal.medianSampleCount} 次，滿 3 次開始對照與觸發判斷。
      </p>
    ) : (
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        近期中位價累積中：這條航線還沒有查價紀錄，累積滿 3 次開始對照與觸發判斷。
      </p>
    );
  if (deal.gfPriceTwd == null) {
    return (
      <div className="mt-2">
        <p className="text-xs text-[var(--dim)]">
          Google Flights：這次更新未查到即時價（每天更新時會逐筆查，查到就顯示在這裡）
        </p>
        {median}
      </div>
    );
  }
  return (
    <div className="mt-3 rounded-lg bg-[var(--bg)] px-3 py-2">
      <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span className="font-bold">Google Flights 查價</span>
        <span className="font-display text-xl font-black" style={{ color: CORAL }}>
          NT${deal.gfPriceTwd.toLocaleString("zh-TW")}
        </span>
        <span className="text-xs text-[var(--dim)]">來回含稅</span>
        {deal.gfUrl && (
          <a
            href={deal.gfUrl}
            target="_blank"
            rel="noreferrer"
            className="text-xs font-medium text-[var(--accent)] underline underline-offset-2"
          >
            在 Google Flights 看 ↗
          </a>
        )}
      </p>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        {[
          deal.gfAirline,
          deal.gfDepartDate && deal.gfReturnDate
            ? `${shortDate(deal.gfDepartDate)} 出發 → ${shortDate(deal.gfReturnDate)} 回程`
            : null,
          deal.gfCheckedAt ? `${dateTimeLabel(deal.gfCheckedAt)} 查` : null,
          deal.gfNote,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {median}
    </div>
  );
}

function DealBody({ deal }: { deal: Deal }) {
  return (
    <>
      <GoogleFlightsLine deal={deal} />
      {deal.highlights.length > 0 && (
        <div className="mt-3">
          <p className="text-sm font-bold">{monthLabel(deal.travelMonth)}去正好</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed">
            {deal.highlights.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        </div>
      )}
      {deal.sights.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {deal.sights.map((s) => (
            <span
              key={s}
              className="rounded-full bg-[var(--bg)] px-2.5 py-1 text-xs font-medium text-[var(--text)]"
            >
              {s}
            </span>
          ))}
        </div>
      )}
      {deal.travelWindow && (
        <p className="mt-3 flex items-baseline gap-2 rounded-lg bg-[var(--bg)] px-3 py-2 text-sm">
          <span className="shrink-0 font-bold">旅遊期間</span>
          <span className="min-w-0 font-medium leading-relaxed">{deal.travelWindow}</span>
        </p>
      )}
      {deal.foods.length > 0 && (
        <div className="mt-4 rounded-xl bg-[var(--bg)] p-3.5">
          <p className="text-sm font-bold">
            跟著行程吃 <span className="ml-1 text-xs font-medium text-[var(--dim)]">具體店家、營業時間與地圖都附上，照景點動線排</span>
          </p>
          <ul className="mt-2 space-y-3">
            {deal.foods.map((food) => (
              <li key={`${food.name}-${food.mealTime}`} className="text-sm leading-relaxed">
                <p className="flex flex-wrap items-center gap-1.5">
                  <span className="font-bold">{food.name}</span>
                  <span
                    className="rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
                    style={{ backgroundColor: CORAL }}
                  >
                    {food.mealTime}
                  </span>
                  {food.isSeasonal && (
                    <span className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-[11px] font-bold">
                      當月季節限定
                    </span>
                  )}
                  {food.priceBand && (
                    <span className="text-xs text-[var(--dim)]">{food.priceBand}</span>
                  )}
                </p>
                {food.shopName && (
                  <p className="mt-1 font-bold">
                    店家：{food.shopName}
                    <span className="ml-1.5 font-medium text-[var(--dim)]">{food.area}</span>
                  </p>
                )}
                {!food.shopName && (
                  <p className="mt-0.5 text-[var(--dim)]">{food.area}</p>
                )}
                {food.nearSight && (
                  <p className="mt-0.5 text-[var(--dim)]">靠近 {food.nearSight}</p>
                )}
                {food.openingHours && (
                  <p className="mt-0.5 text-[var(--dim)]">營業時間：{food.openingHours}</p>
                )}
                <p className="mt-0.5">{food.pairing}</p>
                {food.mapsUrl && (
                  <a
                    href={food.mapsUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1 inline-block font-medium text-[var(--accent)] underline underline-offset-2"
                  >
                    📍 Google Maps 開店家
                  </a>
                )}
                {food.note && (
                  <p className="mt-0.5 text-xs" style={{ color: CORAL }}>
                    提醒：{food.note}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--dim)]">
        {deal.bookBy && <span>訂票截止：{deal.bookBy}</span>}
        <a
          href={deal.sourceUrl}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-[var(--accent)] underline underline-offset-2"
        >
          來源：{deal.sourceName ?? "優惠頁面"} ↗
        </a>
      </div>
    </>
  );
}

function StarButton({
  deal,
  onStar,
  disabled,
}: {
  deal: Deal;
  onStar: (id: number) => void;
  disabled: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={deal.favorite ? `取消收藏 ${deal.destination}` : `收藏 ${deal.destination}`}
      aria-pressed={deal.favorite}
      disabled={disabled}
      onClick={() => onStar(deal.id)}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-lg leading-none disabled:opacity-50"
      style={deal.favorite ? { color: CORAL, borderColor: CORAL } : { color: "var(--dim)" }}
    >
      {deal.favorite ? "★" : "☆"}
    </button>
  );
}

function HeroDeal({
  deal,
  onStar,
  starring,
}: {
  deal: Deal;
  onStar: (id: number) => void;
  starring: boolean;
}) {
  return (
    <section className="mt-4 overflow-hidden rounded-2xl bg-[var(--surface)] shadow-sm ring-1 ring-[var(--border)]">
      {deal.imageUrl ? (
        <DealImage deal={deal} className="h-52 w-full object-cover sm:h-72" />
      ) : (
        <div className="flex h-40 items-end bg-[var(--accent)] px-5 pb-4 sm:h-52 sm:px-7">
          <span className="font-display text-5xl font-black text-white/95 sm:text-7xl">
            {deal.destination}
          </span>
        </div>
      )}
      <div className="p-5 sm:p-7">
        <div className="flex items-start justify-between gap-3">
          <div>
            <NewsletterBadge deal={deal} />
            {deal.isBig && (
              <span
                className="mb-2 inline-block rounded-full px-2.5 py-1 text-xs font-bold text-white"
                style={{ backgroundColor: CORAL }}
              >
                大折扣
              </span>
            )}
            <h3 className="font-display text-3xl font-black leading-tight">
              {deal.origin} → {deal.destination}
              <span className="ml-2 text-lg font-bold text-[var(--dim)]">{deal.country}</span>
            </h3>
            <p className="mt-1 text-sm text-[var(--dim)]">
              {[deal.airline, monthLabel(deal.travelMonth)].filter(Boolean).join(" · ")}
            </p>
          </div>
          <StarButton deal={deal} onStar={onStar} disabled={starring} />
        </div>
        <div className="mt-3">
          <Price deal={deal} large />
        </div>
        <DealBody deal={deal} />
      </div>
    </section>
  );
}

function DealCard({
  deal,
  onStar,
  starring,
}: {
  deal: Deal;
  onStar: (id: number) => void;
  starring: boolean;
}) {
  return (
    <article className="overflow-hidden rounded-2xl bg-[var(--surface)] shadow-sm ring-1 ring-[var(--border)]">
      {deal.imageUrl && <DealImage deal={deal} className="h-36 w-full object-cover" />}
      <div className="p-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <NewsletterBadge deal={deal} />
            {deal.isBig && (
              <span
                className="mb-1.5 inline-block rounded-full px-2 py-0.5 text-xs font-bold text-white"
                style={{ backgroundColor: CORAL }}
              >
                大折扣
              </span>
            )}
            <h3 className="font-display text-xl font-black leading-snug">
              {deal.origin} → {deal.destination}
              <span className="ml-1.5 text-sm font-bold text-[var(--dim)]">{deal.country}</span>
            </h3>
            <p className="mt-0.5 text-sm text-[var(--dim)]">
              {[deal.airline, monthLabel(deal.travelMonth)].filter(Boolean).join(" · ")}
            </p>
          </div>
          <StarButton deal={deal} onStar={onStar} disabled={starring} />
        </div>
        <div className="mt-2">
          <Price deal={deal} />
        </div>
        <DealBody deal={deal} />
      </div>
    </article>
  );
}
